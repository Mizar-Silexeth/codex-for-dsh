import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  BROWSERS,
  BROWSER_NAMES,
  DEFAULT_HOST_PATH,
  EXTENSION_ID_PLACEHOLDER,
  InstallerError,
  MANIFEST_FILENAME,
  MANIFEST_MODE,
  NATIVE_HOST_NAME,
  installManifest,
  inspectManifest,
  manifestPathFor,
  parseExtensionIdsFile,
  parseReleaseManifest,
  releaseHostFor,
  renderManifest,
  sha256File,
  uninstallManifest,
  verifyHostAdmission,
  writeAtomic,
} from '../lib.mjs'

const TEMPLATE = await fs.readFile(new URL('../manifest.template.json', import.meta.url), 'utf8')
const CLI = new URL('../native-messaging.mjs', import.meta.url)
const ID_A = 'a'.repeat(32)

// The native-messaging installer is macOS-ONLY by product design: lib.mjs
// assertMacOS() throws InstallerError('UNSUPPORTED_PLATFORM', 'This installer
// supports macOS only; ...') and release/lib.mjs marks the same gate BLOCKED.
// Nineteen tests here drive installManifest/uninstallManifest/the CLI and so
// cannot pass on a Linux runner (run 49092859726: 19 fail, all
// UNSUPPORTED_PLATFORM). The remaining pure-function tests (path matrix,
// renderManifest, parseExtensionIdsFile, release-manifest pinning) are
// platform-agnostic and MUST keep running everywhere, so this gate is applied
// per test body, never to the whole file.
const installerPlatformSkipReason = process.platform === 'darwin'
  ? null
  : `native-messaging installer is macOS-only (assertMacOS); platform is ${process.platform}`
function macInstallTest(name, optionsOrFn, maybeFn) {
  const [options, fn] = typeof optionsOrFn === 'function' ? [{}, optionsOrFn] : [optionsOrFn, maybeFn]
  return test(name, options, async t => {
    if (installerPlatformSkipReason) {
      t.diagnostic(`SKIP ${name}: ${installerPlatformSkipReason}`)
      t.skip(installerPlatformSkipReason)
      return
    }
    return fn(t)
  })
}
const ID_B = 'b'.repeat(32)

async function tempHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-browser-installer-test-'))
  t.after(async () => {
    await fs.rm(home, { recursive: true, force: true })
  })
  return home
}

async function makeHost(home, name = 'dsh-browser-host') {
  const hostPath = path.join(home, name)
  await fs.writeFile(hostPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  await fs.chmod(hostPath, 0o755)
  return hostPath
}

function installOptions(home, hostPath, overrides = {}) {
  return {
    browser: 'chrome',
    extensionId: ID_A,
    hostPath,
    homeDir: home,
    template: TEMPLATE,
    allowUnsignedTestHost: true,
    ...overrides,
  }
}

function cliEnv(home, overrides = {}) {
  const env = { ...process.env, HOME: home }
  delete env.DSH_EXTENSION_ID
  delete env.DSH_EXTENSION_IDS_FILE
  delete env.DSH_BROWSER_HOST_PATH
  return { ...env, ...overrides }
}

function runCli(args, home, overrides = {}) {
  return spawnSync(process.execPath, [fileURLToPath(CLI), ...args], {
    encoding: 'utf8',
    env: cliEnv(home, overrides),
  })
}

test('identity and browser path matrix match the P1 contract', async () => {
  const contract = await fs.readFile(new URL('../../packages/contracts/src/core.ts', import.meta.url), 'utf8')
  assert.match(contract, /NATIVE_HOST_NAME = 'dev\.dsh\.browserbridge'/)
  assert.equal(NATIVE_HOST_NAME, 'dev.dsh.browserbridge')
  assert.deepEqual(BROWSER_NAMES, ['chrome', 'edge', 'brave', 'chromium', 'vivaldi', 'opera'])
  assert.equal(BROWSERS.chrome.relativeDir, 'Google/Chrome')
  assert.equal(BROWSERS.edge.relativeDir, 'Microsoft Edge')
  assert.equal(BROWSERS.brave.relativeDir, 'BraveSoftware/Brave-Browser')
  assert.equal(BROWSERS.chromium.relativeDir, 'Chromium')
  assert.equal(BROWSERS.vivaldi.relativeDir, 'Vivaldi')
  assert.equal(BROWSERS.opera.relativeDir, 'com.operasoftware.Opera')
  assert.equal(
    manifestPathFor('chrome', '/tmp/example-home'),
    '/tmp/example-home/Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.dsh.browserbridge.json',
  )
})

test('render injects the build-time extension ID placeholder and validates inputs', () => {
  const rendered = renderManifest(TEMPLATE, ID_A)
  assert.equal(rendered.manifest.allowed_origins[0], `chrome-extension://${ID_A}/`)
  assert.equal(rendered.manifest.name, NATIVE_HOST_NAME)
  assert.equal(rendered.manifest.type, 'stdio')
  assert.equal(rendered.manifest.path, DEFAULT_HOST_PATH)
  assert.ok(!rendered.text.includes(EXTENSION_ID_PLACEHOLDER))
  assert.throws(() => renderManifest(TEMPLATE, 'not-an-id'), { code: 'INVALID_EXTENSION_ID' })
  assert.throws(() => renderManifest(TEMPLATE, ID_A, 'relative/path'), { code: 'INVALID_HOST_PATH' })
  assert.throws(
    () => renderManifest(TEMPLATE.replace('chrome-extension://<DSH_EXTENSION_ID>/', `chrome-extension://${ID_B}/`), ID_A),
    { code: 'INVALID_TEMPLATE' },
  )
})

test('extension ID files reject unknown browsers and malformed IDs', () => {
  assert.deepEqual(parseExtensionIdsFile(JSON.stringify({ chrome: ID_A, edge: ID_B })), {
    chrome: ID_A,
    edge: ID_B,
  })
  assert.throws(() => parseExtensionIdsFile('[]'), { code: 'INVALID_EXTENSION_IDS_FILE' })
  assert.throws(() => parseExtensionIdsFile(JSON.stringify({ safari: ID_A })), { code: 'INVALID_BROWSER' })
  assert.throws(() => parseExtensionIdsFile(JSON.stringify({ chrome: 'bad' })), { code: 'INVALID_EXTENSION_ID' })
})

test('release manifests pin exact host paths, SHA-256, Team ID, and schema', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const sha256 = await sha256File(hostPath)
  const parsed = parseReleaseManifest(JSON.stringify({
    schemaVersion: 1,
    teamId: 'TEAM123456',
    hosts: { chrome: { path: hostPath, sha256 } },
  }))
  assert.deepEqual(releaseHostFor(parsed, 'chrome'), { path: hostPath, sha256 })
  assert.throws(() => parseReleaseManifest(JSON.stringify({
    schemaVersion: 1,
    teamId: 'team1234567',
    hosts: { chrome: { path: hostPath, sha256 } },
  })), { code: 'INVALID_RELEASE_MANIFEST' })
  assert.throws(() => parseReleaseManifest(JSON.stringify({
    schemaVersion: 1,
    teamId: 'TEAM123456',
    hosts: { chrome: { path: hostPath, sha256: 'bad' } },
  })), { code: 'INVALID_RELEASE_MANIFEST' })
  assert.throws(() => releaseHostFor(parsed, 'edge'), { code: 'RELEASE_HOST_MISSING' })
})

macInstallTest('production install fails closed without a release manifest and writes nothing', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const manifestPath = manifestPathFor('chrome', home)
  await assert.rejects(
    installManifest(installOptions(home, hostPath, { allowUnsignedTestHost: false })),
    { code: 'RELEASE_MANIFEST_REQUIRED' },
  )
  await assert.rejects(fs.stat(manifestPath), { code: 'ENOENT' })
  await assert.rejects(fs.stat(path.dirname(manifestPath)), { code: 'ENOENT' })
})

macInstallTest('production install rejects a host path not pinned by the release manifest', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const pinnedPath = path.join(home, 'different-host')
  const releaseManifest = parseReleaseManifest(JSON.stringify({
    schemaVersion: 1,
    teamId: 'TEAM123456',
    hosts: { chrome: { path: pinnedPath, sha256: 'a'.repeat(64) } },
  }))
  await assert.rejects(
    installManifest(installOptions(home, hostPath, { allowUnsignedTestHost: false, releaseManifest })),
    { code: 'HOST_PATH_NOT_ALLOWED' },
  )
  await assert.rejects(fs.stat(manifestPathFor('chrome', home)), { code: 'ENOENT' })
})

macInstallTest('production install rejects SHA-256 mismatch before invoking signature tools', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const releaseManifest = parseReleaseManifest(JSON.stringify({
    schemaVersion: 1,
    teamId: 'TEAM123456',
    hosts: { chrome: { path: hostPath, sha256: 'b'.repeat(64) } },
  }))
  let commandCalled = false
  const runCommand = async () => {
    commandCalled = true
    throw new Error('signature tools must not run after hash mismatch')
  }
  await assert.rejects(
    installManifest(installOptions(home, hostPath, {
      allowUnsignedTestHost: false,
      releaseManifest,
      admissionVerifier: options => verifyHostAdmission({ ...options, runCommand }),
    })),
    error => {
      assert.equal(error.code, 'HOST_ADMISSION_FAILED')
      assert.deepEqual(error.details.admission.errors, ['HASH_MISMATCH'])
      return true
    },
  )
  assert.equal(commandCalled, false)
  await assert.rejects(fs.stat(manifestPathFor('chrome', home)), { code: 'ENOENT' })
})

macInstallTest('production admission requires matching Team ID and notarization', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const sha256 = await sha256File(hostPath)
  const releaseManifest = parseReleaseManifest(JSON.stringify({
    schemaVersion: 1,
    teamId: 'TEAM123456',
    hosts: { chrome: { path: hostPath, sha256 } },
  }))
  const runner = ({ teamId = 'TEAM123456', notarized = true } = {}) => async (file, args) => {
    if (file === '/usr/bin/codesign' && args[0] === '--verify') return { stdout: '', stderr: '' }
    if (file === '/usr/bin/codesign' && args[0] === '-dv') return { stdout: '', stderr: `TeamIdentifier=${teamId}\n` }
    if (file === '/usr/bin/spctl') {
      return { stdout: notarized ? 'accepted\nsource=Notarized Developer ID\n' : 'accepted\nsource=Apple System\n', stderr: '' }
    }
    throw new Error(`Unexpected command: ${file} ${args.join(' ')}`)
  }

  const invalidSignature = await verifyHostAdmission({
    browser: 'chrome',
    hostPath,
    releaseManifest,
    runCommand: async () => {
      throw new Error('codesign verify failed')
    },
  })
  assert.equal(invalidSignature.admitted, false)
  assert.deepEqual(invalidSignature.errors, ['CODE_SIGNATURE_INVALID'])

  const teamMismatch = await verifyHostAdmission({
    browser: 'chrome',
    hostPath,
    releaseManifest,
    runCommand: runner({ teamId: 'OTHER12345' }),
  })
  assert.equal(teamMismatch.admitted, false)
  assert.deepEqual(teamMismatch.errors, ['TEAM_ID_MISMATCH'])

  const notNotarized = await verifyHostAdmission({
    browser: 'chrome',
    hostPath,
    releaseManifest,
    runCommand: runner({ notarized: false }),
  })
  assert.equal(notNotarized.admitted, false)
  assert.deepEqual(notNotarized.errors, ['NOTARIZATION_REQUIRED'])

  const admitted = await verifyHostAdmission({
    browser: 'chrome',
    hostPath,
    releaseManifest,
    runCommand: runner(),
  })
  assert.equal(admitted.admitted, true)
  assert.equal(admitted.codeSignatureValid, true)
  assert.equal(admitted.notarized, true)
})

macInstallTest('local-only trust accepts only a valid ad-hoc signature and records a permanent warning', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const runner = ({ signature = 'adhoc', teamId = 'not set', verifyFails = false } = {}) => async (file, args) => {
    if (file === '/usr/bin/codesign' && args[0] === '--verify') {
      if (verifyFails) throw new Error('invalid signature')
      return { stdout: '', stderr: '' }
    }
    if (file === '/usr/bin/codesign' && args[0] === '-dv') {
      return { stdout: '', stderr: `Signature=${signature}\nTeamIdentifier=${teamId}\n` }
    }
    throw new Error(`Unexpected command: ${file} ${args.join(' ')}`)
  }

  const admitted = await verifyHostAdmission({
    browser: 'chrome',
    hostPath,
    localOnlyTrust: true,
    runCommand: runner(),
  })
  assert.equal(admitted.admitted, true)
  assert.equal(admitted.method, 'local-only-ad-hoc')
  assert.equal(admitted.adHoc, true)
  assert.equal(admitted.codeSignatureValid, true)
  assert.match(admitted.warnings.join('\n'), /never use this mode for production/u)

  const unsigned = await verifyHostAdmission({
    browser: 'chrome',
    hostPath,
    localOnlyTrust: true,
    runCommand: runner({ verifyFails: true }),
  })
  assert.equal(unsigned.admitted, false)
  assert.deepEqual(unsigned.errors, ['CODE_SIGNATURE_INVALID'])

  const developerId = await verifyHostAdmission({
    browser: 'chrome',
    hostPath,
    localOnlyTrust: true,
    runCommand: runner({ signature: 'Developer ID Application', teamId: 'TEAM123456' }),
  })
  assert.equal(developerId.admitted, false)
  assert.deepEqual(developerId.errors, ['AD_HOC_SIGNATURE_REQUIRED'])

  const teamBound = await verifyHostAdmission({
    browser: 'chrome',
    hostPath,
    localOnlyTrust: true,
    runCommand: runner({ teamId: 'TEAM123456' }),
  })
  assert.equal(teamBound.admitted, false)
  assert.deepEqual(teamBound.errors, ['AD_HOC_TEAM_ID_FORBIDDEN'])
})

macInstallTest('local-only trust is explicit and cannot be combined with production or unsigned bypass', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const releaseManifest = parseReleaseManifest(JSON.stringify({
    schemaVersion: 1,
    teamId: 'TEAM123456',
    hosts: { chrome: { path: hostPath, sha256: 'a'.repeat(64) } },
  }))

  await assert.rejects(
    installManifest(installOptions(home, hostPath, {
      allowUnsignedTestHost: false,
      localOnlyTrust: true,
      releaseManifest,
    })),
    { code: 'INVALID_ADMISSION_MODE' },
  )
  await assert.rejects(
    installManifest(installOptions(home, hostPath, {
      allowUnsignedTestHost: true,
      localOnlyTrust: true,
    })),
    { code: 'INVALID_ADMISSION_MODE' },
  )
  await assert.rejects(fs.stat(manifestPathFor('chrome', home)), { code: 'ENOENT' })

  const rejected = runCli([
    'install', '--browser', 'chrome', '--extension-id', ID_A, '--host-path', hostPath,
    '--local-only-trust', '--allow-unsigned-test-host', '--json',
  ], home)
  assert.equal(rejected.status, 2, rejected.stderr)
  await assert.rejects(fs.stat(manifestPathFor('chrome', home)), { code: 'ENOENT' })
})

macInstallTest('production install succeeds only after full admission and records evidence', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const sha256 = await sha256File(hostPath)
  const releaseManifest = parseReleaseManifest(JSON.stringify({
    schemaVersion: 1,
    teamId: 'TEAM123456',
    hosts: { chrome: { path: hostPath, sha256 } },
  }))
  const runCommand = async (file, args) => {
    if (file === '/usr/bin/codesign' && args[0] === '--verify') return { stdout: '', stderr: '' }
    if (file === '/usr/bin/codesign' && args[0] === '-dv') return { stdout: '', stderr: 'TeamIdentifier=TEAM123456\n' }
    if (file === '/usr/bin/spctl') return { stdout: 'accepted\nsource=Notarized Developer ID\n', stderr: '' }
    throw new Error(`Unexpected command: ${file}`)
  }
  const installed = await installManifest(installOptions(home, hostPath, {
    allowUnsignedTestHost: false,
    releaseManifest,
    admissionVerifier: options => verifyHostAdmission({ ...options, runCommand }),
  }))
  assert.equal(installed.status, 'installed')
  assert.equal(installed.admission.method, 'release-manifest')
  assert.equal(installed.admission.notarized, true)
})

macInstallTest('uninstall refuses foreign, wrong-ID, and wrong-path manifests without deleting them', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const manifestPath = manifestPathFor('chrome', home)
  await installManifest(installOptions(home, hostPath))
  const foreign = {
    name: 'foreign-product',
    description: 'Foreign product',
    path: hostPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${ID_A}/`],
  }
  await fs.writeFile(manifestPath, `${JSON.stringify(foreign, null, 2)}\n`, { mode: 0o600 })
  const foreignBytes = await fs.readFile(manifestPath)
  const entriesBefore = await fs.readdir(path.dirname(manifestPath))

  const dryRun = await uninstallManifest({
    browser: 'chrome',
    extensionId: ID_A,
    hostPath,
    homeDir: home,
    dryRun: true,
  })
  assert.equal(dryRun.status, 'foreign')
  assert.deepEqual(await fs.readFile(manifestPath), foreignBytes)
  assert.deepEqual(await fs.readdir(path.dirname(manifestPath)), entriesBefore)

  await assert.rejects(
    uninstallManifest({ browser: 'chrome', extensionId: ID_A, hostPath, homeDir: home }),
    { code: 'FOREIGN_MANIFEST' },
  )
  assert.deepEqual(await fs.readFile(manifestPath), foreignBytes)
  assert.deepEqual(await fs.readdir(path.dirname(manifestPath)), entriesBefore)

  await installManifest(installOptions(home, hostPath))
  await assert.rejects(
    uninstallManifest({ browser: 'chrome', extensionId: ID_B, hostPath, homeDir: home }),
    { code: 'FOREIGN_MANIFEST' },
  )
  await fs.stat(manifestPath)
  await assert.rejects(
    uninstallManifest({ browser: 'chrome', extensionId: ID_A, hostPath: path.join(home, 'other-host'), homeDir: home }),
    { code: 'FOREIGN_MANIFEST' },
  )
  await fs.stat(manifestPath)
})

test('root workspace and root verification scripts include installer', async () => {
  const rootPackage = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.ok(rootPackage.workspaces.includes('installer'))
  assert.match(rootPackage.scripts.test, /dsh-browser-installer run test/)
  assert.match(rootPackage.scripts.check, /dsh-browser-installer run check/)
})

macInstallTest('dry-run install and check are read-only', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const manifestPath = manifestPathFor('chrome', home)

  const dryRun = await installManifest(installOptions(home, hostPath, { dryRun: true }))
  assert.equal(dryRun.status, 'would-install')
  assert.equal(dryRun.admission.host.executable, true)
  await assert.rejects(fs.stat(manifestPath), { code: 'ENOENT' })
  await assert.rejects(fs.stat(path.dirname(manifestPath)), { code: 'ENOENT' })

  const checked = await installManifest(installOptions(home, hostPath, { check: true }))
  assert.equal(checked.status, 'mismatch')
  assert.equal(checked.inspected.exists, false)
  await assert.rejects(fs.stat(manifestPath), { code: 'ENOENT' })
})

macInstallTest('real install writes only the user manifest with mode 0600 and is idempotent', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const manifestPath = manifestPathFor('chrome', home)

  const installed = await installManifest(installOptions(home, hostPath))
  assert.equal(installed.status, 'installed')
  assert.equal(installed.backupPath, undefined)
  const stat = await fs.stat(manifestPath)
  assert.equal(stat.mode & 0o777, MANIFEST_MODE)
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
  assert.equal(manifest.path, hostPath)
  assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${ID_A}/`])

  const inspected = await inspectManifest({
    browser: 'chrome',
    homeDir: home,
    expectedExtensionId: ID_A,
    expectedHostPath: hostPath,
  })
  assert.equal(inspected.healthy, true)
  assert.equal(inspected.backupCount, 0)

  const before = await fs.readdir(path.dirname(manifestPath))
  const unchanged = await installManifest(installOptions(home, hostPath))
  assert.equal(unchanged.status, 'unchanged')
  const after = await fs.readdir(path.dirname(manifestPath))
  assert.deepEqual(after, before)
})

macInstallTest('replacement backs up the exact old manifest before atomic install', async t => {
  const home = await tempHome(t)
  const firstHost = await makeHost(home, 'host-one')
  const secondHost = await makeHost(home, 'host-two')
  const manifestPath = manifestPathFor('chrome', home)

  await installManifest(installOptions(home, firstHost))
  const oldBytes = await fs.readFile(manifestPath)
  const replaced = await installManifest(installOptions(home, secondHost))
  assert.equal(replaced.status, 'installed')
  assert.ok(replaced.backupPath)
  assert.deepEqual(await fs.readFile(replaced.backupPath), oldBytes)
  assert.equal(JSON.parse(await fs.readFile(manifestPath, 'utf8')).path, secondHost)
  const leftovers = await fs.readdir(path.dirname(manifestPath))
  assert.ok(!leftovers.some(name => name.includes('.tmp-')))
})

macInstallTest('post-rename failure restores the previous manifest and keeps the backup', async t => {
  const home = await tempHome(t)
  const firstHost = await makeHost(home, 'host-one')
  const secondHost = await makeHost(home, 'host-two')
  const manifestPath = manifestPathFor('chrome', home)
  await installManifest(installOptions(home, firstHost))
  const oldBytes = await fs.readFile(manifestPath)

  let failOnce = true
  const atomicWrite = async (filePath, contents, mode, options) => {
    await writeAtomic(filePath, contents, mode, options)
    if (failOnce) {
      failOnce = false
      throw new InstallerError('SIMULATED_POST_RENAME_FAILURE', 'simulated failure after rename')
    }
  }

  await assert.rejects(
    installManifest(installOptions(home, secondHost, { atomicWrite })),
    error => {
      assert.equal(error.code, 'INSTALL_ROLLED_BACK')
      assert.ok(error.details.backupPath)
      return true
    },
  )
  assert.deepEqual(await fs.readFile(manifestPath), oldBytes)
  const entries = await fs.readdir(path.dirname(manifestPath))
  assert.ok(entries.some(name => name.startsWith(`.${MANIFEST_FILENAME}.bak-`)))
  assert.ok(!entries.some(name => name.includes('.tmp-')))
})

macInstallTest('backup failure prevents replacement', async t => {
  const home = await tempHome(t)
  const firstHost = await makeHost(home, 'host-one')
  const secondHost = await makeHost(home, 'host-two')
  const manifestPath = manifestPathFor('chrome', home)
  await installManifest(installOptions(home, firstHost))
  const oldBytes = await fs.readFile(manifestPath)

  const fsImpl = {
    ...fs,
    async open(filePath, ...args) {
      if (String(filePath).includes(`.${MANIFEST_FILENAME}.bak-`)) {
        throw Object.assign(new Error('simulated backup failure'), { code: 'EACCES' })
      }
      return fs.open(filePath, ...args)
    },
  }

  await assert.rejects(
    installManifest(installOptions(home, secondHost, { fsImpl })),
    { code: 'ATOMIC_WRITE_FAILED' },
  )
  assert.deepEqual(await fs.readFile(manifestPath), oldBytes)
})

macInstallTest('uninstall backs up, removes only its manifest, and supports dry-run/check', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const manifestPath = manifestPathFor('chrome', home)
  await installManifest(installOptions(home, hostPath))
  const unrelatedPath = path.join(path.dirname(manifestPath), 'other-product.json')
  await fs.writeFile(unrelatedPath, '{"leave":"me"}\n')

  const dryRun = await uninstallManifest({ browser: 'chrome', extensionId: ID_A, hostPath, homeDir: home, dryRun: true })
  assert.equal(dryRun.status, 'would-uninstall')
  assert.equal(JSON.parse(await fs.readFile(manifestPath, 'utf8')).name, NATIVE_HOST_NAME)
  const checkBefore = await uninstallManifest({ browser: 'chrome', extensionId: ID_A, hostPath, homeDir: home, check: true })
  assert.equal(checkBefore.status, 'mismatch')

  const removed = await uninstallManifest({ browser: 'chrome', extensionId: ID_A, hostPath, homeDir: home })
  assert.equal(removed.status, 'uninstalled')
  assert.ok(removed.backupPath)
  await assert.rejects(fs.stat(manifestPath), { code: 'ENOENT' })
  assert.equal(await fs.readFile(unrelatedPath, 'utf8'), '{"leave":"me"}\n')
  assert.equal(JSON.parse(await fs.readFile(removed.backupPath, 'utf8')).name, NATIVE_HOST_NAME)
  const checkAfter = await uninstallManifest({ browser: 'chrome', extensionId: ID_A, hostPath, homeDir: home, check: true })
  assert.equal(checkAfter.status, 'ok')
})

macInstallTest('symlinked manifest paths are refused without touching the target', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const manifestPath = manifestPathFor('chrome', home)
  await fs.mkdir(path.dirname(manifestPath), { recursive: true, mode: 0o700 })
  const outside = path.join(home, 'outside.json')
  await fs.writeFile(outside, '{"outside":true}\n')
  await fs.symlink(outside, manifestPath)

  await assert.rejects(
    installManifest(installOptions(home, hostPath, { dryRun: true })),
    { code: 'SYMLINK_REFUSED' },
  )
  assert.equal(await fs.readFile(outside, 'utf8'), '{"outside":true}\n')
})

macInstallTest('an existing installer lock fails closed instead of racing', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const manifestPath = manifestPathFor('chrome', home)
  await fs.mkdir(path.dirname(manifestPath), { recursive: true, mode: 0o700 })
  const lockPath = path.join(path.dirname(manifestPath), `.${MANIFEST_FILENAME}.lock`)
  await fs.writeFile(lockPath, '{"pid":999999,"token":"other"}\n', { mode: 0o600 })

  await assert.rejects(installManifest(installOptions(home, hostPath)), { code: 'INSTALLER_BUSY' })
  await assert.rejects(fs.stat(manifestPath), { code: 'ENOENT' })
  assert.equal(JSON.parse(await fs.readFile(lockPath, 'utf8')).token, 'other')
})

macInstallTest('CLI dry-run, check, install, status, and uninstall preserve read-only boundaries', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const manifestPath = manifestPathFor('chrome', home)
  const base = ['--browser', 'chrome', '--host-path', hostPath, '--allow-unsigned-test-host', '--json']

  const dryRun = runCli(['install', ...base, '--extension-id', ID_A, '--dry-run'], home)
  assert.equal(dryRun.status, 0, dryRun.stderr)
  assert.equal(JSON.parse(dryRun.stdout).results[0].status, 'would-install')
  await assert.rejects(fs.stat(manifestPath), { code: 'ENOENT' })

  const missingCheck = runCli(['install', ...base, '--extension-id', ID_A, '--check'], home)
  assert.equal(missingCheck.status, 1, missingCheck.stderr)
  assert.equal(JSON.parse(missingCheck.stdout).results[0].status, 'mismatch')
  await assert.rejects(fs.stat(manifestPath), { code: 'ENOENT' })

  const installed = runCli(['install', ...base, '--extension-id', ID_A], home)
  assert.equal(installed.status, 0, installed.stderr)
  assert.equal(JSON.parse(installed.stdout).results[0].status, 'installed')

  const checked = runCli(['install', ...base, '--extension-id', ID_A, '--check'], home)
  assert.equal(checked.status, 0, checked.stderr)
  assert.equal(JSON.parse(checked.stdout).results[0].status, 'ok')

  const status = runCli(['status', ...base, '--extension-id', ID_A, '--check'], home)
  assert.equal(status.status, 0, status.stderr)
  assert.equal(JSON.parse(status.stdout).results[0].healthy, true)

  const dryUninstall = runCli(['uninstall', '--browser', 'chrome', '--extension-id', ID_A, '--host-path', hostPath, '--dry-run', '--json'], home)
  assert.equal(dryUninstall.status, 0, dryUninstall.stderr)
  assert.equal(JSON.parse(dryUninstall.stdout).results[0].status, 'would-uninstall')
  await fs.stat(manifestPath)

  const uninstalled = runCli(['uninstall', '--browser', 'chrome', '--extension-id', ID_A, '--host-path', hostPath, '--json'], home)
  assert.equal(uninstalled.status, 0, uninstalled.stderr)
  assert.equal(JSON.parse(uninstalled.stdout).results[0].status, 'uninstalled')
  await assert.rejects(fs.stat(manifestPath), { code: 'ENOENT' })
})

macInstallTest('CLI rejects production install without admission and refuses foreign uninstall', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const manifestPath = manifestPathFor('chrome', home)

  const rejected = runCli(['install', '--browser', 'chrome', '--extension-id', ID_A, '--host-path', hostPath, '--json'], home)
  assert.equal(rejected.status, 2, rejected.stderr)
  await assert.rejects(fs.stat(manifestPath), { code: 'ENOENT' })

  const releasePath = path.join(home, 'release.json')
  await fs.writeFile(releasePath, `${JSON.stringify({
    schemaVersion: 1,
    teamId: 'TEAM123456',
    hosts: { chrome: { path: path.join(home, 'pinned-host'), sha256: 'a'.repeat(64) } },
  })}\n`)
  const wrongPath = runCli([
    'install', '--browser', 'chrome', '--extension-id', ID_A, '--host-path', hostPath,
    '--release-manifest', releasePath, '--json',
  ], home)
  assert.equal(wrongPath.status, 1, wrongPath.stderr)
  assert.equal(JSON.parse(wrongPath.stdout).results[0].error.code, 'HOST_PATH_NOT_ALLOWED')
  await assert.rejects(fs.stat(manifestPath), { code: 'ENOENT' })

  const installed = runCli([
    'install', '--browser', 'chrome', '--extension-id', ID_A, '--host-path', hostPath,
    '--allow-unsigned-test-host', '--json',
  ], home)
  assert.equal(installed.status, 0, installed.stderr)

  const foreign = {
    name: 'foreign-product',
    description: 'Foreign product',
    path: hostPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${ID_A}/`],
  }
  await fs.writeFile(manifestPath, `${JSON.stringify(foreign, null, 2)}\n`, { mode: 0o600 })
  const foreignBytes = await fs.readFile(manifestPath)
  const uninstalled = runCli([
    'uninstall', '--browser', 'chrome', '--extension-id', ID_A, '--host-path', hostPath, '--json',
  ], home)
  assert.equal(uninstalled.status, 1, uninstalled.stderr)
  assert.equal(JSON.parse(uninstalled.stdout).results[0].error.code, 'FOREIGN_MANIFEST')
  assert.deepEqual(await fs.readFile(manifestPath), foreignBytes)
})

macInstallTest('CLI installs all six browsers with independent build-time IDs', async t => {
  const home = await tempHome(t)
  const hostPath = await makeHost(home)
  const ids = Object.fromEntries(BROWSER_NAMES.map((browser, index) => [browser, String.fromCharCode(97 + index).repeat(32)]))
  const idsPath = path.join(home, 'extension-ids.json')
  await fs.writeFile(idsPath, `${JSON.stringify(ids, null, 2)}\n`)

  const installed = runCli([
    'install',
    '--browser',
    'all',
    '--extension-ids-file',
    idsPath,
    '--host-path',
    hostPath,
    '--allow-unsigned-test-host',
    '--json',
  ], home)
  assert.equal(installed.status, 0, installed.stderr)
  const report = JSON.parse(installed.stdout)
  assert.deepEqual(report.results.map(result => result.browser), BROWSER_NAMES)
  for (const browser of BROWSER_NAMES) {
    const manifest = JSON.parse(await fs.readFile(manifestPathFor(browser, home), 'utf8'))
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${ids[browser]}/`])
  }

  const checked = runCli(['status', '--browser', 'all', '--extension-ids-file', idsPath, '--host-path', hostPath, '--allow-unsigned-test-host', '--check', '--json'], home)
  assert.equal(checked.status, 0, checked.stderr)
  assert.ok(JSON.parse(checked.stdout).results.every(result => result.healthy))
})
