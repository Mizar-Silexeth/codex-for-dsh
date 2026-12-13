import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  APP_BUNDLE_NAME,
  APP_NAME,
  DIST_DIR,
  EXTENSION_SOURCE,
  IDENTITY_FILE,
  NATIVE_CLIENT_NAME,
  NATIVE_HOST_NAME,
  PRODUCTION_APP_PATH,
  PRODUCTION_CLIENT_PATH,
  RELEASE_DIR,
  RELEASE_SCHEMA_VERSION,
  ROOT,
  WORK_DIR,
  ReleaseError,
  extensionIdFromDer,
  loadIdentityConfig,
  publicKeyPemToDer,
  readJson,
  redactCommandForAudit,
  runCommand,
  sha256Buffer,
  sha256File,
  writeJsonAtomic,
} from './lib.mjs'
import {
  BROWSER_NAMES,
  MANIFEST_FILENAME,
  MANIFEST_MODE,
  parseReleaseManifest,
  renderManifest,
  verifyHostAdmission,
} from '../installer/lib.mjs'

function ensureInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ReleaseError('PATH_ESCAPE', `Refusing path outside ${parent}: ${child}`)
  }
}

async function walkFiles(directory) {
  const files = []
  const entries = await fs.readdir(directory, { withFileTypes: true })
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const full = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) throw new ReleaseError('SYMLINK_REFUSED', `Refusing to audit symbolic link: ${full}`)
    if (entry.isDirectory()) files.push(...await walkFiles(full))
    else if (entry.isFile()) files.push(full)
  }
  return files
}

async function hashTree(directory) {
  const result = {}
  for (const file of await walkFiles(directory)) {
    result[path.relative(directory, file).split(path.sep).join('/')] = await sha256File(file)
  }
  return result
}

async function compareTrees(left, right) {
  const leftHashes = await hashTree(left)
  const rightHashes = await hashTree(right)
  return JSON.stringify(leftHashes) === JSON.stringify(rightHashes)
}

async function acquireReleaseLock() {
  await fs.mkdir(WORK_DIR, { recursive: true, mode: 0o700 })
  const lockPath = path.join(WORK_DIR, 'release.lock')
  const token = randomUUID()
  let handle
  try {
    handle = await fs.open(lockPath, 'wx', 0o600)
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() })}\n`)
    await handle.sync()
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new ReleaseError('RELEASE_BUSY', `Another release is in progress: ${lockPath}`)
    }
    throw error
  } finally {
    if (handle) await handle.close()
  }
  return {
    lockPath,
    async release() {
      let current
      try {
        current = JSON.parse(await fs.readFile(lockPath, 'utf8'))
      } catch (error) {
        return `Cannot read release lock; left in place: ${lockPath} (${error.message})`
      }
      if (current.token !== token) return `Release lock was replaced; left in place: ${lockPath}`
      await fs.unlink(lockPath)
      return null
    },
  }
}

function createAuditRunner(workDir, commands) {
  return async (command, args, options = {}) => {
    const result = await runCommand(command, args, { cwd: ROOT, ...options })
    commands.push(redactCommandForAudit(command, args))
    const safeName = `${String(commands.length).padStart(3, '0')}-${path.basename(command)}`
    const logPath = path.join(workDir, 'logs', `${safeName}.log`)
    await fs.mkdir(path.dirname(logPath), { recursive: true, mode: 0o700 })
    await fs.writeFile(logPath, [
      `$ ${[command, ...args].join(' ')}`,
      '',
      '--- stdout ---',
      result.stdout,
      '',
      '--- stderr ---',
      result.stderr,
      '',
    ].join('\n'), { mode: 0o600 })
    return result
  }
}

function infoPlist(version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>${NATIVE_CLIENT_NAME}</string>
  <key>CFBundleIdentifier</key><string>dev.dsh.browserbridge</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>${APP_NAME}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
</dict>
</plist>
`
}

async function copyExtensionRuntime(destination) {
  await fs.cp(EXTENSION_SOURCE, destination, {
    recursive: true,
    filter: source => {
      const relative = path.relative(EXTENSION_SOURCE, source)
      return relative === '' || relative === 'manifest.json' || relative === 'src' || relative.startsWith(`src${path.sep}`)
    },
  })
}

async function stageExtension(workDir, identity, version) {
  const staged = path.join(workDir, 'extension')
  await copyExtensionRuntime(staged)
  const manifestPath = path.join(staged, 'manifest.json')
  const manifest = await readJson(manifestPath)
  if (!manifest || manifest.manifest_version !== 3) throw new ReleaseError('INVALID_EXTENSION_MANIFEST', 'Staged extension manifest must be MV3')
  if (manifest.version !== version) {
    throw new ReleaseError('SOURCE_VERSION_MISMATCH', `Extension manifest version ${manifest.version} does not match release version ${version}`)
  }
  if (manifest.key && manifest.key !== identity.publicKeyDerBase64) {
    throw new ReleaseError('EXTENSION_IDENTITY_CONFLICT', 'Source extension manifest already contains a different public key')
  }
  manifest.key = identity.publicKeyDerBase64
  await writeJsonAtomic(manifestPath, manifest, 0o644)
  const der = publicKeyPemToDer(identity.publicKeyPem)
  if (extensionIdFromDer(der) !== identity.extensionId) {
    throw new ReleaseError('EXTENSION_IDENTITY_MISMATCH', 'Staged extension public key does not match the configured extension ID')
  }
  return staged
}

function notaryCredentialArgs(options) {
  if (options.keychainProfile) return ['--keychain-profile', options.keychainProfile]
  if (!options.apiKeyFile || !options.apiKeyId) {
    throw new ReleaseError('NOTARY_CREDENTIALS_MISSING', 'A Keychain profile or App Store Connect API key is required')
  }
  const args = ['--key', options.apiKeyFile, '--key-id', options.apiKeyId]
  if (options.issuer) args.push('--issuer', options.issuer)
  return args
}

function parseNotaryResult(stdout) {
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch (error) {
    throw new ReleaseError('NOTARY_RESPONSE_INVALID', `notarytool returned invalid JSON: ${error.message}`, { stdout })
  }
  if (parsed.status !== 'Accepted') {
    throw new ReleaseError('NOTARIZATION_REJECTED', `notarytool status was ${parsed.status ?? 'unknown'}`, parsed)
  }
  return parsed
}

function parseTeamIdentifier(output) {
  return output.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim()
}

async function verifySignedApp({ appPath, clientPath, teamId, run = runCommand }) {
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath])
  const signature = await run('/usr/bin/codesign', ['-dv', '--verbose=4', clientPath])
  const signatureOutput = `${signature.stdout}\n${signature.stderr}`
  const actualTeamId = parseTeamIdentifier(signatureOutput)
  if (!actualTeamId || actualTeamId !== teamId) {
    throw new ReleaseError('TEAM_ID_MISMATCH', `Expected Team ID ${teamId}, found ${actualTeamId ?? 'missing'}`, { signatureOutput })
  }
  if (!/Authority=Developer ID Application:/i.test(signatureOutput)) {
    throw new ReleaseError('DEVELOPER_ID_REQUIRED', 'Signed client is not a Developer ID Application signature', { signatureOutput })
  }
  await run('/usr/bin/xcrun', ['stapler', 'validate', appPath])
  const assessment = await run('/usr/bin/spctl', ['--assess', '--type', 'execute', '--verbose=4', clientPath])
  const assessmentOutput = `${assessment.stdout}\n${assessment.stderr}`
  if (!/source\s*=\s*Notarized Developer ID/i.test(assessmentOutput)) {
    throw new ReleaseError('NOTARIZATION_REQUIRED', `spctl did not report Notarized Developer ID: ${assessmentOutput.trim()}`)
  }
  return { teamId: actualTeamId, signatureOutput, assessmentOutput }
}

async function writeNativeMessagingArtifacts(distDir, identity, clientPath, clientSha256, teamId) {
  const template = await fs.readFile(path.join(ROOT, 'installer', 'manifest.template.json'), 'utf8')
  const nativeDir = path.join(distDir, 'native-manifests')
  const extensionIds = {}
  const manifestHashes = {}
  for (const browser of BROWSER_NAMES) {
    const rendered = renderManifest(template, identity.extensionId, clientPath)
    const browserDir = path.join(nativeDir, browser)
    await fs.mkdir(browserDir, { recursive: true, mode: 0o700 })
    const manifestPath = path.join(browserDir, MANIFEST_FILENAME)
    await fs.writeFile(manifestPath, rendered.text, { mode: MANIFEST_MODE })
    await fs.chmod(manifestPath, MANIFEST_MODE)
    extensionIds[browser] = identity.extensionId
    manifestHashes[browser] = { path: `native-manifests/${browser}/${MANIFEST_FILENAME}`, sha256: await sha256File(manifestPath) }
  }
  await writeJsonAtomic(path.join(distDir, 'extension-ids.json'), extensionIds, 0o644)
  const releaseManifest = parseReleaseManifest(JSON.stringify({
    schemaVersion: 1,
    teamId,
    hosts: Object.fromEntries(BROWSER_NAMES.map(browser => [browser, { path: clientPath, sha256: clientSha256 }])),
  }))
  const releaseManifestPath = path.join(distDir, 'release-manifest.json')
  await writeJsonAtomic(releaseManifestPath, releaseManifest, 0o644)
  return { releaseManifest, releaseManifestPath, extensionIds, manifestHashes }
}

async function sourceAudit() {
  const roots = [
    'package.json',
    'installer',
    'packages/extension/manifest.json',
    'packages/extension/src',
    'packages/native-host/Cargo.toml',
    'packages/native-host/Cargo.lock',
    'packages/native-host/src',
    'release/lib.mjs',
    'release/pipeline.mjs',
    'release/release.mjs',
    'release/extension-identity.json',
  ]
  const files = {}
  for (const relative of roots) {
    const absolute = path.join(ROOT, relative)
    let stat
    try {
      stat = await fs.lstat(absolute)
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    if (stat.isSymbolicLink()) throw new ReleaseError('SYMLINK_REFUSED', `Refusing to audit symbolic link: ${absolute}`)
    if (stat.isDirectory()) {
      for (const [name, hash] of Object.entries(await hashTree(absolute))) {
        files[`${relative}/${name}`] = hash
      }
    } else if (stat.isFile()) {
      files[relative] = await sha256File(absolute)
    }
  }
  return files
}

async function writeChecksums(distDir) {
  const files = (await walkFiles(distDir)).filter(file => path.basename(file) !== 'SHA256SUMS')
  const lines = []
  for (const file of files.sort()) {
    lines.push(`${await sha256File(file)}  ${path.relative(distDir, file).split(path.sep).join('/')}`)
  }
  await fs.writeFile(path.join(distDir, 'SHA256SUMS'), `${lines.join('\n')}\n`, { mode: 0o644 })
}

export async function executeRelease(options) {
  const identity = await loadIdentityConfig()
  if (!identity) throw new ReleaseError('EXTENSION_IDENTITY_MISSING', `Missing ${IDENTITY_FILE}; run identity init first`)
  const privateKey = await verifyIdentityPrivateKey(identity, { keychainPath: options.keychainPath })
  if (!privateKey.ok) throw new ReleaseError(privateKey.code, 'Extension private key is not available or does not match')
  if (!options.teamId) throw new ReleaseError('APPLE_TEAM_ID_MISSING', 'Pass --team-id or configure release/config.json')
  if (!options.signingIdentity) throw new ReleaseError('SIGNING_IDENTITY_MISSING', 'Pass --signing-identity or configure release/config.json')

  const lock = await acquireReleaseLock()
  const commands = []
  let workDir
  try {
    await fs.mkdir(WORK_DIR, { recursive: true, mode: 0o700 })
    workDir = await fs.mkdtemp(path.join(WORK_DIR, `release-${process.pid}-`))
    const run = createAuditRunner(workDir, commands)
    const version = options.version
    const nativeTarget = path.join(workDir, 'native-target')
    await run(options.toolchain.cargo, ['build', '--release', '--locked', '--bin', NATIVE_CLIENT_NAME, '--bin', NATIVE_HOST_NAME], {
      cwd: path.join(ROOT, 'packages', 'native-host'),
      env: { ...process.env, CARGO_TARGET_DIR: nativeTarget },
      timeoutMs: 600_000,
    })
    const builtClient = path.join(nativeTarget, 'release', NATIVE_CLIENT_NAME)
    const builtHost = path.join(nativeTarget, 'release', NATIVE_HOST_NAME)
    for (const binary of [builtClient, builtHost]) {
      const stat = await fs.lstat(binary)
      if (!stat.isFile()) throw new ReleaseError('NATIVE_BUILD_INVALID', `Cargo did not produce a regular file: ${binary}`)
      await fs.chmod(binary, 0o755)
    }

    const appPath = path.join(workDir, APP_BUNDLE_NAME)
    const macOsPath = path.join(appPath, 'Contents', 'MacOS')
    await fs.mkdir(macOsPath, { recursive: true, mode: 0o755 })
    await fs.copyFile(builtClient, path.join(macOsPath, NATIVE_CLIENT_NAME))
    await fs.copyFile(builtHost, path.join(macOsPath, NATIVE_HOST_NAME))
    await fs.chmod(path.join(macOsPath, NATIVE_CLIENT_NAME), 0o755)
    await fs.chmod(path.join(macOsPath, NATIVE_HOST_NAME), 0o755)
    await fs.writeFile(path.join(appPath, 'Contents', 'Info.plist'), infoPlist(version), { mode: 0o644 })

    await run('/usr/bin/codesign', ['--force', '--options', 'runtime', '--timestamp', '--sign', options.signingIdentity, '--identifier', 'dev.dsh.browserbridge.native-client', path.join(macOsPath, NATIVE_CLIENT_NAME)])
    await run('/usr/bin/codesign', ['--force', '--options', 'runtime', '--timestamp', '--sign', options.signingIdentity, '--identifier', 'dev.dsh.browserbridge.native-host', path.join(macOsPath, NATIVE_HOST_NAME)])
    await run('/usr/bin/codesign', ['--force', '--options', 'runtime', '--timestamp', '--sign', options.signingIdentity, '--identifier', 'dev.dsh.browserbridge', appPath])
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath])

    const notaryZip = path.join(workDir, `${APP_BUNDLE_NAME}.notarize.zip`)
    await run('/usr/bin/ditto', ['-c', '-k', '--keepParent', appPath, notaryZip])
    const notaryArgs = ['notarytool', 'submit', notaryZip, '--wait', '--output-format', 'json', ...notaryCredentialArgs(options)]
    const notaryResult = parseNotaryResult((await run('/usr/bin/xcrun', notaryArgs, { timeoutMs: 600_000 })).stdout)
    await run('/usr/bin/xcrun', ['stapler', 'staple', appPath])
    const appClientPath = path.join(appPath, 'Contents', 'MacOS', NATIVE_CLIENT_NAME)
    const signed = await verifySignedApp({ appPath, clientPath: appClientPath, teamId: options.teamId, run })

    const stagedExtension = await stageExtension(workDir, identity, version)
    const stagedDist = path.join(workDir, 'dist')
    await fs.mkdir(stagedDist, { recursive: true, mode: 0o700 })
    const extensionZip = path.join(stagedDist, `dsh-browser-extension-${version}.zip`)
    await run('/usr/bin/zip', ['-r', '-X', extensionZip, '.'], { cwd: stagedExtension })
    const distApp = path.join(stagedDist, APP_BUNDLE_NAME)
    await fs.cp(appPath, distApp, { recursive: true })
    const finalAppZip = path.join(stagedDist, `${APP_BUNDLE_NAME}.zip`)
    await run('/usr/bin/ditto', ['-c', '-k', '--keepParent', distApp, finalAppZip])

    const clientPath = path.join(distApp, 'Contents', 'MacOS', NATIVE_CLIENT_NAME)
    const hostPath = path.join(distApp, 'Contents', 'MacOS', NATIVE_HOST_NAME)
    const clientSha256 = await sha256File(clientPath)
    const hostSha256 = await sha256File(hostPath)
    const native = await writeNativeMessagingArtifacts(stagedDist, identity, PRODUCTION_CLIENT_PATH, clientSha256, options.teamId)

    const verifiedExtension = path.join(workDir, 'verify-extension')
    await run('/usr/bin/ditto', ['-x', '-k', extensionZip, verifiedExtension])
    const packagedManifest = await readJson(path.join(verifiedExtension, 'manifest.json'))
    if (packagedManifest?.key !== identity.publicKeyDerBase64 || packagedManifest?.version !== version) {
      throw new ReleaseError('EXTENSION_PACKAGE_INVALID', 'Packaged extension manifest does not match the release identity/version')
    }

    const appTreeSha256 = sha256Buffer(Buffer.from(JSON.stringify(await hashTree(distApp))))
    const audit = {
      schemaVersion: RELEASE_SCHEMA_VERSION,
      releaseVersion: version,
      createdAt: new Date().toISOString(),
      platform: { platform: process.platform, arch: process.arch, node: process.version },
      sourceFiles: await sourceAudit(),
      extension: {
        extensionId: identity.extensionId,
        publicKeySha256: identity.publicKeySha256,
        keychain: identity.keychain,
        zip: { path: path.relative(stagedDist, extensionZip), sha256: await sha256File(extensionZip) },
      },
      nativeHost: {
        app: { path: APP_BUNDLE_NAME, treeSha256: appTreeSha256 },
        client: { path: path.relative(stagedDist, clientPath), sha256: clientSha256 },
        daemon: { path: path.relative(stagedDist, hostPath), sha256: hostSha256 },
        appZip: { path: path.relative(stagedDist, finalAppZip), sha256: await sha256File(finalAppZip) },
        teamId: options.teamId,
        signingIdentity: options.signingIdentity,
        notarization: { id: notaryResult.id, status: notaryResult.status, method: options.keychainProfile ? 'keychain-profile' : 'app-store-connect-api-key' },
      },
      releaseManifest: { path: 'release-manifest.json', sha256: await sha256File(native.releaseManifestPath) },
      nativeManifests: native.manifestHashes,
      workDir,
      commands,
    }
    await writeJsonAtomic(path.join(stagedDist, 'release-audit.json'), audit, 0o644)
    await writeChecksums(stagedDist)
    const verification = await verifyReleaseDir(stagedDist, { identity, teamId: options.teamId })

    let backupPath
    let destinationExisted = false
    try {
      await fs.lstat(DIST_DIR)
      destinationExisted = true
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if (destinationExisted) {
      backupPath = path.join(RELEASE_DIR, `dist.bak-${Date.now()}-${randomUUID()}`)
      await fs.rename(DIST_DIR, backupPath)
    }
    try {
      await fs.rename(stagedDist, DIST_DIR)
    } catch (error) {
      if (destinationExisted && backupPath) await fs.rename(backupPath, DIST_DIR)
      throw error
    }
    return { status: 'PASS', releaseDir: DIST_DIR, workDir, backupPath, audit, verification }
  } finally {
    const releaseError = await lock.release()
    if (releaseError) {
      const warning = new ReleaseError('RELEASE_LOCK_RELEASE_WARNING', releaseError)
      if (process.env.DSH_RELEASE_DEBUG) console.error(warning.message)
    }
  }
}

export async function verifyReleaseDir(releaseDir = DIST_DIR, options = {}) {
  const distDir = path.resolve(releaseDir)
  ensureInside(RELEASE_DIR, distDir)
  const auditPath = path.join(distDir, 'release-audit.json')
  const audit = await readJson(auditPath)
  if (!audit) throw new ReleaseError('RELEASE_AUDIT_MISSING', `Missing ${auditPath}`)
  if (audit.schemaVersion !== RELEASE_SCHEMA_VERSION) throw new ReleaseError('RELEASE_AUDIT_INVALID', 'Unsupported release audit schemaVersion')
  const identity = options.identity ?? await loadIdentityConfig()
  if (!identity) throw new ReleaseError('EXTENSION_IDENTITY_MISSING', 'Cannot verify release without extension identity')
  if (audit.extension.extensionId !== identity.extensionId || audit.extension.publicKeySha256 !== identity.publicKeySha256) {
    throw new ReleaseError('EXTENSION_IDENTITY_MISMATCH', 'Release audit does not match the configured extension identity')
  }

  const appPath = path.join(distDir, APP_BUNDLE_NAME)
  const clientPath = path.join(appPath, 'Contents', 'MacOS', NATIVE_CLIENT_NAME)
  const hostPath = path.join(appPath, 'Contents', 'MacOS', NATIVE_HOST_NAME)
  const appTreeSha256 = sha256Buffer(Buffer.from(JSON.stringify(await hashTree(appPath))))
  if (appTreeSha256 !== audit.nativeHost.app.treeSha256) {
    throw new ReleaseError('APP_TREE_HASH_MISMATCH', 'App bundle tree hash does not match the release audit')
  }
  for (const [filePath, expected] of [
    [clientPath, audit.nativeHost.client.sha256],
    [hostPath, audit.nativeHost.daemon.sha256],
    [path.join(distDir, audit.nativeHost.appZip.path), audit.nativeHost.appZip.sha256],
    [path.join(distDir, audit.extension.zip.path), audit.extension.zip.sha256],
    [path.join(distDir, audit.releaseManifest.path), audit.releaseManifest.sha256],
  ]) {
    const actual = await sha256File(filePath)
    if (actual !== expected) throw new ReleaseError('ARTIFACT_HASH_MISMATCH', `SHA-256 mismatch for ${filePath}`, { expected, actual })
  }

  const signed = await verifySignedApp({ appPath, clientPath, teamId: audit.nativeHost.teamId })
  const releaseManifest = parseReleaseManifest(await fs.readFile(path.join(distDir, 'release-manifest.json'), 'utf8'))
  if (releaseManifest.teamId !== audit.nativeHost.teamId) throw new ReleaseError('RELEASE_MANIFEST_TEAM_MISMATCH', 'Release manifest Team ID does not match audit')
  for (const browser of BROWSER_NAMES) {
    const host = releaseManifest.hosts[browser]
    if (host.path !== PRODUCTION_CLIENT_PATH || host.sha256 !== audit.nativeHost.client.sha256) {
      throw new ReleaseError('RELEASE_MANIFEST_HOST_INVALID', `Release manifest host entry is invalid for ${browser}`)
    }
    const manifestPath = path.join(distDir, 'native-manifests', browser, MANIFEST_FILENAME)
    const manifestText = await fs.readFile(manifestPath, 'utf8')
    const rendered = renderManifest(await fs.readFile(path.join(ROOT, 'installer', 'manifest.template.json'), 'utf8'), identity.extensionId, PRODUCTION_CLIENT_PATH)
    if (manifestText !== rendered.text) throw new ReleaseError('NATIVE_MANIFEST_MISMATCH', `Native messaging manifest is invalid for ${browser}`)
    const stat = await fs.lstat(manifestPath)
    if ((stat.mode & 0o777) !== MANIFEST_MODE) throw new ReleaseError('NATIVE_MANIFEST_MODE_INVALID', `Native messaging manifest mode is not 0600 for ${browser}`)
    const admission = await verifyHostAdmission({
      browser,
      hostPath: clientPath,
      releaseManifest: parseReleaseManifest(JSON.stringify({
        schemaVersion: 1,
        teamId: audit.nativeHost.teamId,
        hosts: { [browser]: { path: clientPath, sha256: audit.nativeHost.client.sha256 } },
      })),
    })
    if (!admission.admitted) throw new ReleaseError('HOST_ADMISSION_FAILED', `Staged host admission failed for ${browser}: ${admission.errors?.join(', ')}`, admission)
  }

  const verifyDir = path.join(WORK_DIR, `verify-${process.pid}-${randomUUID()}`)
  await fs.mkdir(verifyDir, { recursive: true, mode: 0o700 })
  try {
    await runCommand('/usr/bin/ditto', ['-x', '-k', path.join(distDir, audit.extension.zip.path), verifyDir])
    const packagedManifest = await readJson(path.join(verifyDir, 'manifest.json'))
    if (packagedManifest?.key !== identity.publicKeyDerBase64 || packagedManifest?.version !== audit.releaseVersion) {
      throw new ReleaseError('EXTENSION_PACKAGE_INVALID', 'Extension ZIP manifest does not match audit/identity')
    }
  } finally {
    ensureInside(WORK_DIR, verifyDir)
    await fs.rm(verifyDir, { recursive: true, force: true })
  }

  const checksumsPath = path.join(distDir, 'SHA256SUMS')
  const checksumLines = (await fs.readFile(checksumsPath, 'utf8')).trim().split('\n').filter(Boolean)
  for (const line of checksumLines) {
    const match = line.match(/^([a-f0-9]{64})  (.+)$/)
    if (!match) throw new ReleaseError('CHECKSUMS_INVALID', `Invalid SHA256SUMS line: ${line}`)
    const actual = await sha256File(path.join(distDir, match[2]))
    if (actual !== match[1]) throw new ReleaseError('CHECKSUM_MISMATCH', `Checksum mismatch for ${match[2]}`)
  }

  return {
    status: 'PASS',
    releaseVersion: audit.releaseVersion,
    extensionId: identity.extensionId,
    teamId: audit.nativeHost.teamId,
    notarization: audit.nativeHost.notarization,
    signed: { teamId: signed.teamId, notarized: true },
    artifacts: {
      clientSha256: audit.nativeHost.client.sha256,
      daemonSha256: audit.nativeHost.daemon.sha256,
      extensionZipSha256: audit.extension.zip.sha256,
      appZipSha256: audit.nativeHost.appZip.sha256,
      releaseManifestSha256: audit.releaseManifest.sha256,
    },
  }
}

export async function installRelease({ releaseDir = DIST_DIR, browser = 'all', dryRun = false, check = false, confirmInstall = false, extensionIdsFile, teamId, keychainPath } = {}) {
  const distDir = path.resolve(releaseDir)
  const verification = await verifyReleaseDir(distDir, { teamId, keychainPath })
  const identity = await loadIdentityConfig()
  const audit = await readJson(path.join(distDir, 'release-audit.json'))
  const sourceApp = path.join(distDir, APP_BUNDLE_NAME)
  const extensionIds = extensionIdsFile
    ? JSON.parse(await fs.readFile(path.resolve(extensionIdsFile), 'utf8'))
    : await readJson(path.join(distDir, 'extension-ids.json'))
  if (browser !== 'all' && !BROWSER_NAMES.includes(browser)) {
    throw new ReleaseError('INVALID_BROWSER', `Unknown browser: ${browser}`)
  }
  if (browser !== 'all' && !extensionIds?.[browser]) {
    throw new ReleaseError('MISSING_EXTENSION_ID', `No extension ID was provided for ${browser}`)
  }
  const installerArgs = [
    path.join(ROOT, 'installer', 'native-messaging.mjs'),
    'install',
    '--browser', browser,
    '--release-manifest', path.join(distDir, 'release-manifest.json'),
    '--json',
  ]
  if (browser === 'all') installerArgs.push('--extension-ids-file', extensionIdsFile ? path.resolve(extensionIdsFile) : path.join(distDir, 'extension-ids.json'))
  else installerArgs.push('--extension-id', extensionIds[browser])
  if (dryRun) installerArgs.push('--dry-run')
  if (check) installerArgs.push('--check')

  if (dryRun) {
    return {
      status: 'PASS',
      verification,
      plannedAppCopy: { from: sourceApp, to: PRODUCTION_APP_PATH },
      plannedNativeMessaging: { command: process.execPath, args: installerArgs },
    }
  }
  if (check) {
    const installer = await runCommand(process.execPath, installerArgs, { allowFailure: true })
    return {
      status: installer.exitCode === 0 ? 'PASS' : 'BLOCKED',
      verification,
      installer: { exitCode: installer.exitCode, stdout: installer.stdout, stderr: installer.stderr },
    }
  }
  if (!confirmInstall) throw new ReleaseError('INSTALL_CONFIRMATION_REQUIRED', 'Pass --confirm-install to copy the app and write native messaging manifests')

  let backupPath
  let temporaryApp
  let destinationExisted = false
  try {
    try {
      await fs.lstat(PRODUCTION_APP_PATH)
      destinationExisted = true
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if (destinationExisted) {
      backupPath = path.join('/Applications', `.${APP_BUNDLE_NAME}.bak-${Date.now()}-${randomUUID()}`)
      await fs.cp(PRODUCTION_APP_PATH, backupPath, { recursive: true })
      if (!await compareTrees(PRODUCTION_APP_PATH, backupPath)) {
        throw new ReleaseError('APP_BACKUP_VERIFICATION_FAILED', `Backup verification failed: ${backupPath}`)
      }
    }
    temporaryApp = path.join('/Applications', `.${APP_BUNDLE_NAME}.install-${process.pid}-${randomUUID()}`)
    await fs.cp(sourceApp, temporaryApp, { recursive: true })
    if (!await compareTrees(sourceApp, temporaryApp)) {
      throw new ReleaseError('APP_STAGING_VERIFICATION_FAILED', 'Staged app does not match the verified release app')
    }
    if (destinationExisted) await fs.rm(PRODUCTION_APP_PATH, { recursive: true })
    try {
      await fs.rename(temporaryApp, PRODUCTION_APP_PATH)
      temporaryApp = undefined
    } catch (error) {
      if (destinationExisted && backupPath) {
        await fs.cp(backupPath, PRODUCTION_APP_PATH, { recursive: true })
      }
      throw error
    }
  } catch (error) {
    if (temporaryApp) await fs.rm(temporaryApp, { recursive: true, force: true }).catch(() => {})
    throw error
  }

  const installer = await runCommand(process.execPath, installerArgs, { allowFailure: true })
  if (installer.exitCode !== 0) {
    let rollbackError
    try {
      await fs.rm(PRODUCTION_APP_PATH, { recursive: true })
      if (destinationExisted && backupPath) await fs.cp(backupPath, PRODUCTION_APP_PATH, { recursive: true })
    } catch (error) {
      rollbackError = error
    }
    throw new ReleaseError('NATIVE_MESSAGING_INSTALL_FAILED', `App install rolled back${rollbackError ? ' incompletely' : ''}, but native messaging installer exited ${installer.exitCode}`, {
      backupPath,
      rollbackError: rollbackError?.message,
      stdout: installer.stdout,
      stderr: installer.stderr,
    })
  }
  return { status: 'PASS', verification, backupPath, appPath: PRODUCTION_APP_PATH, extensionId: identity.extensionId, auditReleaseVersion: audit.releaseVersion }
}
