import { execFile, spawn } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const ROOT = fileURLToPath(new URL('../', import.meta.url))
export const RELEASE_DIR = path.join(ROOT, 'release')
export const DIST_DIR = path.join(RELEASE_DIR, 'dist')
export const WORK_DIR = path.join(RELEASE_DIR, '.work')
export const IDENTITY_FILE = path.join(RELEASE_DIR, 'extension-identity.json')
export const CONFIG_FILE = path.join(RELEASE_DIR, 'config.json')
export const APP_NAME = 'DSH Browser Bridge'
export const APP_BUNDLE_NAME = `${APP_NAME}.app`
export const PRODUCTION_APP_PATH = path.join('/Applications', APP_BUNDLE_NAME)
export const PRODUCTION_CLIENT_PATH = path.join(PRODUCTION_APP_PATH, 'Contents', 'MacOS', 'dsh-browser-native-client')
export const NATIVE_CLIENT_NAME = 'dsh-browser-native-client'
export const NATIVE_HOST_NAME = 'dsh-browser-host'
export const EXTENSION_SOURCE = path.join(ROOT, 'packages', 'extension')
export const IDENTITY_SERVICE = 'dev.dsh.browserbridge.extension-key'
export const IDENTITY_ACCOUNT = 'release-identity'
export const RELEASE_SCHEMA_VERSION = 1

export class ReleaseError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'ReleaseError'
    this.code = code
    this.details = details
  }
}

export function isReleaseError(error) {
  return error instanceof ReleaseError
}

export async function runCommand(command, args, options = {}) {
  const {
    cwd = ROOT,
    env = process.env,
    timeoutMs = 180_000,
    maxBuffer = 32 * 1024 * 1024,
    allowFailure = false,
    input,
  } = options
  if (input !== undefined) {
    return await runCommandWithInput(command, args, { cwd, env, timeoutMs, maxBuffer, allowFailure, input })
  }
  try {
    const result = await execFileAsync(command, args, {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer,
      encoding: 'utf8',
    })
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', exitCode: 0 }
  } catch (error) {
    if (allowFailure) {
      return {
        stdout: typeof error.stdout === 'string' ? error.stdout : '',
        stderr: typeof error.stderr === 'string' ? error.stderr : '',
        exitCode: typeof error.code === 'number' ? error.code : 1,
        error,
      }
    }
    throw new ReleaseError('COMMAND_FAILED', `${command} failed: ${error.message}`, {
      command,
      args,
      exitCode: error.code,
      signal: error.signal,
      stdout: typeof error.stdout === 'string' ? error.stdout : '',
      stderr: typeof error.stderr === 'string' ? error.stderr : '',
    })
  }
}

function runCommandWithInput(command, args, { cwd, env, timeoutMs, maxBuffer, allowFailure, input }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (error, exitCode, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error && !allowFailure) {
        reject(new ReleaseError('COMMAND_FAILED', `${command} failed: ${error.message}`, {
          command,
          args,
          exitCode,
          signal,
          stdout,
          stderr,
        }))
        return
      }
      resolve({ stdout, stderr, exitCode: exitCode ?? 1, signal, error })
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(new Error(`timed out after ${timeoutMs}ms`), null, 'SIGKILL')
    }, timeoutMs)
    child.stdout.on('data', chunk => {
      stdout += chunk.toString()
      if (stdout.length > maxBuffer) {
        child.kill('SIGKILL')
        finish(new Error(`stdout exceeded ${maxBuffer} bytes`), null, 'SIGKILL')
      }
    })
    child.stderr.on('data', chunk => {
      stderr += chunk.toString()
      if (stderr.length > maxBuffer) {
        child.kill('SIGKILL')
        finish(new Error(`stderr exceeded ${maxBuffer} bytes`), null, 'SIGKILL')
      }
    })
    child.on('error', error => finish(error, null, null))
    child.on('close', (exitCode, signal) => finish(exitCode === 0 ? null : new Error(`exit ${exitCode ?? signal}`), exitCode, signal))
    child.stdin.on('error', error => {
      if (error?.code !== 'EPIPE') finish(error, null, null)
    })
    child.stdin.end(input)
  })
}

export async function findExecutable(name, extraDirectories = []) {
  const pathValue = process.env.PATH ?? ''
  const directories = [...extraDirectories, ...pathValue.split(path.delimiter).filter(Boolean)]
  for (const directory of directories) {
    const candidate = path.join(directory, name)
    try {
      const stat = await fs.stat(candidate)
      if (stat.isFile() && (stat.mode & 0o111)) return candidate
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return null
}

export async function resolveAppleTool(name) {
  if (name === 'notarytool' || name === 'stapler') {
    const result = await runCommand('/usr/bin/xcrun', ['--find', name], { allowFailure: true, timeoutMs: 15_000 })
    if (result.exitCode === 0 && result.stdout.trim()) return result.stdout.trim()
    return null
  }
  return await findExecutable(name)
}

export async function sha256File(filePath) {
  const handle = await fs.open(filePath, 'r')
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  try {
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
    return hash.digest('hex')
  } finally {
    await handle.close()
  }
}

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export async function readJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    if (error instanceof SyntaxError) {
      throw new ReleaseError('INVALID_JSON', `${filePath} is not valid JSON`, { cause: error })
    }
    throw error
  }
}

export async function writeJsonAtomic(filePath, value, mode = 0o600) {
  const directory = path.dirname(filePath)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = path.join(directory, `.${path.basename(filePath)}.tmp-${process.pid}-${randomUUID()}`)
  const handle = await fs.open(temporary, 'wx', mode)
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(temporary, filePath)
}

export function extensionIdFromSha256Digest(digest) {
  if (!Buffer.isBuffer(digest) || digest.length !== 32) {
    throw new ReleaseError('INVALID_PUBLIC_KEY_HASH', 'Extension ID requires a 32-byte SHA-256 digest')
  }
  return digest.subarray(0, 16).toString('hex').split('').map(character => String.fromCharCode(97 + Number.parseInt(character, 16))).join('')
}

export function extensionIdFromDer(der) {
  if (!Buffer.isBuffer(der) || der.length === 0) {
    throw new ReleaseError('INVALID_PUBLIC_KEY', 'Public key DER must be a non-empty Buffer')
  }
  return extensionIdFromSha256Digest(createHash('sha256').update(der).digest())
}

export function publicKeyPemToDer(pem) {
  try {
    return createPublicKey(pem).export({ type: 'spki', format: 'der' })
  } catch (error) {
    throw new ReleaseError('INVALID_PUBLIC_KEY', `Cannot parse public key PEM: ${error.message}`, { cause: error })
  }
}

export function validateIdentityConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new ReleaseError('INVALID_EXTENSION_IDENTITY', 'Extension identity must be a JSON object')
  }
  if (config.schemaVersion !== 1) throw new ReleaseError('INVALID_EXTENSION_IDENTITY', 'Extension identity schemaVersion must be 1')
  if (typeof config.publicKeyPem !== 'string' || !config.publicKeyPem.includes('BEGIN PUBLIC KEY')) {
    throw new ReleaseError('INVALID_EXTENSION_IDENTITY', 'Extension identity publicKeyPem is missing')
  }
  const der = publicKeyPemToDer(config.publicKeyPem)
  const derBase64 = der.toString('base64')
  if (config.publicKeyDerBase64 !== derBase64) {
    throw new ReleaseError('INVALID_EXTENSION_IDENTITY', 'Extension identity publicKeyDerBase64 does not match publicKeyPem')
  }
  const expectedId = extensionIdFromDer(der)
  if (config.extensionId !== expectedId) {
    throw new ReleaseError('INVALID_EXTENSION_IDENTITY', `Extension ID mismatch: expected ${expectedId}, found ${config.extensionId}`)
  }
  if (typeof config.publicKeySha256 !== 'string' || config.publicKeySha256 !== sha256Buffer(der)) {
    throw new ReleaseError('INVALID_EXTENSION_IDENTITY', 'Extension identity publicKeySha256 does not match the public key')
  }
  if (config.keychain?.service !== IDENTITY_SERVICE || config.keychain?.account !== IDENTITY_ACCOUNT) {
    throw new ReleaseError('INVALID_EXTENSION_IDENTITY', 'Extension identity keychain coordinates are invalid')
  }
  return Object.freeze({
    schemaVersion: 1,
    algorithm: config.algorithm,
    publicKeyPem: config.publicKeyPem,
    publicKeyDerBase64: derBase64,
    publicKeySha256: config.publicKeySha256,
    extensionId: expectedId,
    keychain: Object.freeze({ service: IDENTITY_SERVICE, account: IDENTITY_ACCOUNT }),
    createdAt: config.createdAt,
  })
}

export async function loadIdentityConfig() {
  const config = await readJson(IDENTITY_FILE)
  return config ? validateIdentityConfig(config) : null
}

function securityArgs({ service, account, keychainPath, readSecret = false }) {
  const args = ['find-generic-password']
  if (readSecret) args.push('-w')
  args.push('-s', service, '-a', account)
  if (keychainPath) args.push(keychainPath)
  return args
}

export async function keychainItemExists({ service = IDENTITY_SERVICE, account = IDENTITY_ACCOUNT, keychainPath } = {}) {
  const result = await runCommand('/usr/bin/security', securityArgs({ service, account, keychainPath }), {
    allowFailure: true,
    timeoutMs: 15_000,
  })
  return result.exitCode === 0
}

export async function verifyIdentityPrivateKey(identity, { keychainPath } = {}) {
  if (!identity) return { ok: false, code: 'EXTENSION_IDENTITY_MISSING' }
  const result = await runCommand('/usr/bin/security', securityArgs({
    service: identity.keychain.service,
    account: identity.keychain.account,
    keychainPath,
    readSecret: true,
  }), { allowFailure: true, timeoutMs: 15_000 })
  if (result.exitCode !== 0) {
    return { ok: false, code: 'EXTENSION_PRIVATE_KEY_MISSING', detail: result.stderr.trim() || `security exited ${result.exitCode}` }
  }
  try {
    const privatePem = Buffer.from(result.stdout.trim(), 'base64').toString('utf8')
    const privateKey = createPrivateKey(privatePem)
    const publicDer = createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
    const expectedDer = Buffer.from(identity.publicKeyDerBase64, 'base64')
    return {
      ok: publicDer.equals(expectedDer),
      code: publicDer.equals(expectedDer) ? undefined : 'EXTENSION_PRIVATE_KEY_MISMATCH',
    }
  } catch (error) {
    return { ok: false, code: 'EXTENSION_PRIVATE_KEY_INVALID', detail: error.message }
  }
}

function quoteSecurityArgument(value) {
  return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

export async function storeIdentityPrivateKey(privatePem, { keychainPath } = {}) {
  const encoded = Buffer.from(privatePem, 'utf8').toString('base64')
  const parts = [
    'add-generic-password',
    '-a', quoteSecurityArgument(IDENTITY_ACCOUNT),
    '-s', quoteSecurityArgument(IDENTITY_SERVICE),
    '-l', quoteSecurityArgument('DSH Browser Bridge release identity'),
    '-D', quoteSecurityArgument('release identity private key'),
    '-w', quoteSecurityArgument(encoded),
  ]
  if (keychainPath) parts.push(quoteSecurityArgument(keychainPath))
  const result = await runCommand('/usr/bin/security', ['-i'], {
    input: `${parts.join(' ')}\n`,
    allowFailure: true,
    timeoutMs: 30_000,
  })
  if (result.exitCode !== 0) {
    throw new ReleaseError('KEYCHAIN_WRITE_FAILED', `Cannot store extension private key in Keychain: ${result.stderr.trim() || result.stdout.trim() || result.exitCode}`, {
      exitCode: result.exitCode,
    })
  }
}

export async function generateExtensionIdentity({ keychainPath } = {}) {
  const existing = await loadIdentityConfig()
  if (existing) {
    throw new ReleaseError('EXTENSION_IDENTITY_EXISTS', `Extension identity already exists at ${IDENTITY_FILE}`, {
      extensionId: existing.extensionId,
    })
  }
  if (await keychainItemExists({ keychainPath })) {
    throw new ReleaseError('EXTENSION_PRIVATE_KEY_ALREADY_EXISTS', 'A Browser Bridge extension private-key item already exists in Keychain; refusing to overwrite it')
  }
  await fs.mkdir(WORK_DIR, { recursive: true, mode: 0o700 })
  const temporary = await fs.mkdtemp(path.join(WORK_DIR, `identity-${process.pid}-`))
  const privatePath = path.join(temporary, 'private.pem')
  const publicPath = path.join(temporary, 'public.pem')
  try {
    await runCommand('/usr/bin/openssl', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', privatePath], { timeoutMs: 60_000 })
    await runCommand('/usr/bin/openssl', ['pkey', '-in', privatePath, '-pubout', '-out', publicPath], { timeoutMs: 30_000 })
    const privatePem = await fs.readFile(privatePath, 'utf8')
    const publicPem = await fs.readFile(publicPath, 'utf8')
    const der = publicKeyPemToDer(publicPem)
    const identity = validateIdentityConfig({
      schemaVersion: 1,
      algorithm: 'RSA-2048',
      publicKeyPem: publicPem,
      publicKeyDerBase64: der.toString('base64'),
      publicKeySha256: sha256Buffer(der),
      extensionId: extensionIdFromDer(der),
      keychain: { service: IDENTITY_SERVICE, account: IDENTITY_ACCOUNT },
      createdAt: new Date().toISOString(),
    })
    await storeIdentityPrivateKey(privatePem, { keychainPath })
    const verified = await verifyIdentityPrivateKey(identity, { keychainPath })
    if (!verified.ok) {
      throw new ReleaseError('KEYCHAIN_VERIFICATION_FAILED', `Stored extension private key failed verification: ${verified.code}`, verified)
    }
    await writeJsonAtomic(IDENTITY_FILE, identity)
    return identity
  } finally {
    const resolved = path.resolve(temporary)
    if (!resolved.startsWith(`${path.resolve(WORK_DIR)}${path.sep}`)) {
      throw new ReleaseError('UNSAFE_CLEANUP_PATH', `Refusing to remove unexpected temporary path: ${resolved}`)
    }
    await fs.rm(resolved, { recursive: true, force: true })
  }
}

export function parseFindIdentityOutput(output) {
  const identities = []
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*\d+\)\s+([A-F0-9]+)\s+"([^"]+)"\s*$/)
    if (!match) continue
    const name = match[2]
    const teamId = name.match(/\(([A-Z0-9]{10})\)\s*$/)?.[1]
    identities.push({ hash: match[1], name, teamId, developerId: name.startsWith('Developer ID Application:') })
  }
  return identities
}

export async function inspectDeveloperIdIdentities() {
  const result = await runCommand('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], {
    allowFailure: true,
    timeoutMs: 15_000,
  })
  if (result.exitCode !== 0) {
    throw new ReleaseError('KEYCHAIN_IDENTITY_INSPECTION_FAILED', `security find-identity failed: ${result.stderr.trim() || result.exitCode}`)
  }
  return parseFindIdentityOutput(`${result.stdout}\n${result.stderr}`)
}

export function selectDeveloperIdIdentity(identities, { teamId, signingIdentity } = {}) {
  let candidates = identities.filter(identity => identity.developerId)
  if (signingIdentity) candidates = candidates.filter(identity => identity.name === signingIdentity)
  if (teamId) candidates = candidates.filter(identity => identity.teamId === teamId)
  if (candidates.length === 0) {
    return { identity: null, code: signingIdentity || teamId ? 'DEVELOPER_ID_IDENTITY_NOT_FOUND' : 'DEVELOPER_ID_IDENTITY_MISSING' }
  }
  if (candidates.length > 1) return { identity: null, code: 'DEVELOPER_ID_IDENTITY_AMBIGUOUS', candidates }
  return { identity: candidates[0], code: undefined }
}

function notaryHistoryArgs({ keychainProfile, apiKeyFile, apiKeyId, issuer }) {
  const args = ['notarytool', 'history', '--no-progress', '--output-format', 'json']
  if (keychainProfile) args.push('--keychain-profile', keychainProfile)
  else {
    args.push('--key', apiKeyFile, '--key-id', apiKeyId)
    if (issuer) args.push('--issuer', issuer)
  }
  return args
}

export async function inspectNotaryCredentials(options = {}, env = process.env, { probe = true } = {}) {
  const keychainProfile = options.keychainProfile ?? env.DSH_NOTARY_KEYCHAIN_PROFILE ?? env.NOTARYTOOL_KEYCHAIN_PROFILE
  const apiKeyFile = options.apiKeyFile ?? env.DSH_APPLE_API_KEY_FILE ?? env.APPLE_API_KEY_FILE ?? env.APPLE_API_KEY
  const apiKeyId = options.apiKeyId ?? env.DSH_APPLE_API_KEY_ID ?? env.APPLE_API_KEY_ID
  const issuer = options.issuer ?? env.DSH_APPLE_API_ISSUER ?? env.APPLE_API_ISSUER
  if (keychainProfile) {
    if (!probe) {
      return { available: true, method: 'keychain-profile', reference: keychainProfile, detail: 'Keychain profile configured; not probed in dry-run' }
    }
    const result = await runCommand('/usr/bin/xcrun', notaryHistoryArgs({ keychainProfile }), { allowFailure: true, timeoutMs: 45_000 })
    return {
      available: result.exitCode === 0,
      method: 'keychain-profile',
      reference: keychainProfile,
      detail: result.exitCode === 0 ? 'notarytool history accepted the Keychain profile' : result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`,
    }
  }
  if (apiKeyFile && apiKeyId) {
    let stat
    try {
      stat = await fs.lstat(apiKeyFile)
    } catch (error) {
      return { available: false, method: 'app-store-connect-api-key', code: 'NOTARY_API_KEY_FILE_MISSING', detail: error.message }
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { available: false, method: 'app-store-connect-api-key', code: 'NOTARY_API_KEY_FILE_INVALID', detail: 'API key path must be a regular file' }
    }
    if (!probe) {
      return { available: true, method: 'app-store-connect-api-key', reference: apiKeyFile, detail: 'App Store Connect API key configured; not probed in dry-run' }
    }
    const result = await runCommand('/usr/bin/xcrun', notaryHistoryArgs({ apiKeyFile, apiKeyId, issuer }), { allowFailure: true, timeoutMs: 45_000 })
    return {
      available: result.exitCode === 0,
      method: 'app-store-connect-api-key',
      reference: apiKeyFile,
      detail: result.exitCode === 0 ? 'notarytool history accepted the App Store Connect API key' : result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`,
    }
  }
  return {
    available: false,
    method: null,
    code: 'NOTARY_CREDENTIALS_MISSING',
    detail: 'No Keychain profile or App Store Connect API key was configured',
  }
}

export async function readReleaseConfig() {
  return await readJson(CONFIG_FILE) ?? {}
}

export function mergeReleaseOptions(config, cli, env = process.env) {
  return {
    teamId: cli.teamId ?? config.teamId ?? env.DSH_APPLE_TEAM_ID ?? env.APPLE_TEAM_ID,
    signingIdentity: cli.signingIdentity ?? config.signingIdentity ?? env.DSH_SIGNING_IDENTITY,
    keychainProfile: cli.keychainProfile ?? config.notaryKeychainProfile ?? env.DSH_NOTARY_KEYCHAIN_PROFILE ?? env.NOTARYTOOL_KEYCHAIN_PROFILE,
    apiKeyFile: cli.apiKeyFile ?? config.apiKeyFile ?? env.DSH_APPLE_API_KEY_FILE ?? env.APPLE_API_KEY_FILE ?? env.APPLE_API_KEY,
    apiKeyId: cli.apiKeyId ?? config.apiKeyId ?? env.DSH_APPLE_API_KEY_ID ?? env.APPLE_API_KEY_ID,
    issuer: cli.issuer ?? config.issuer ?? env.DSH_APPLE_API_ISSUER ?? env.APPLE_API_ISSUER,
    keychainPath: cli.keychain ?? config.keychainPath,
  }
}

export async function inspectToolchain() {
  const [cargo, notarytool, stapler] = await Promise.all([
    findExecutable('cargo', [path.join(os.homedir(), '.cargo', 'bin')]),
    resolveAppleTool('notarytool'),
    resolveAppleTool('stapler'),
  ])
  const fixed = {
    node: process.execPath,
    codesign: await findExecutable('codesign'),
    security: await findExecutable('security'),
    xcrun: await findExecutable('xcrun'),
    ditto: await findExecutable('ditto'),
    zip: await findExecutable('zip'),
    openssl: await findExecutable('openssl'),
  }
  return { ...fixed, cargo, notarytool, stapler }
}

export async function sourceVersionReport() {
  const rootPackage = await readJson(path.join(ROOT, 'package.json'))
  const extensionManifest = await readJson(path.join(EXTENSION_SOURCE, 'manifest.json'))
  const cargoToml = await fs.readFile(path.join(ROOT, 'packages', 'native-host', 'Cargo.toml'), 'utf8')
  const cargoVersion = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1]
  return {
    root: rootPackage?.version,
    extension: extensionManifest?.version,
    nativeHost: cargoVersion,
    aligned: Boolean(rootPackage?.version && rootPackage.version === extensionManifest?.version && rootPackage.version === cargoVersion),
  }
}

export async function installerPathReport() {
  const installerLib = await fs.readFile(path.join(ROOT, 'installer', 'lib.mjs'), 'utf8')
  const match = installerLib.match(/export const DEFAULT_HOST_PATH = '([^']+)'/)
  return {
    defaultHostPath: match?.[1],
    nativeClient: match?.[1]?.endsWith(`/Contents/MacOS/${NATIVE_CLIENT_NAME}`) ?? false,
  }
}

export function buildReleasePlan({ version, extensionId, productionClientPath = PRODUCTION_CLIENT_PATH, toolchain }) {
  return [
    { step: 1, name: 'build-native-host', command: [toolchain.cargo, 'build', '--release', '--locked', '--bin', NATIVE_CLIENT_NAME, '--bin', NATIVE_HOST_NAME], cwd: path.join(ROOT, 'packages', 'native-host') },
    { step: 2, name: 'stage-app-bundle', detail: `${APP_BUNDLE_NAME}/Contents/MacOS/{${NATIVE_CLIENT_NAME},${NATIVE_HOST_NAME}}` },
    { step: 3, name: 'sign-app-bundle', detail: 'inside-out: native client → daemon → app bundle; hardened runtime + timestamp + Developer ID' },
    { step: 4, name: 'verify-signature', command: ['/usr/bin/codesign', '--verify', '--deep', '--strict', '--verbose=2', path.join('<work>', APP_BUNDLE_NAME)] },
    { step: 5, name: 'notarize-app-zip', command: ['/usr/bin/xcrun', 'notarytool', 'submit', '<app.zip>', '--wait', '--output-format', 'json', '<credential flags>'] },
    { step: 6, name: 'staple-and-validate', command: ['/usr/bin/xcrun', 'stapler', 'staple', path.join('<work>', APP_BUNDLE_NAME)] },
    { step: 7, name: 'verify-notarization', command: ['/usr/bin/spctl', '--assess', '--type', 'execute', '--verbose=4', productionClientPath] },
    { step: 8, name: 'stage-extension-identity', detail: `inject public key into staged manifest; extension ID ${extensionId ?? '<uninitialized>'}` },
    { step: 9, name: 'package-extension', detail: `dsh-browser-extension-${version ?? '<version>'}.zip` },
    { step: 10, name: 'generate-native-manifests', detail: `allowed_origins=chrome-extension://${extensionId ?? '<extension-id>'}/; path=${productionClientPath}` },
    { step: 11, name: 'generate-release-manifest', detail: 'schemaVersion=1; teamId; exact native-client path and SHA-256 for every browser' },
    { step: 12, name: 'verify-release-artifacts', detail: 'codesign + Team ID + stapler + spctl + hashes + extension identity + native manifests' },
  ]
}

export async function preflight({ mode = 'check', options = {}, env = process.env, verifyPrivateKey = true } = {}) {
  const checks = []
  const blockers = []
  const add = (name, status, detail, code) => {
    checks.push({ name, status, detail, ...(code ? { code } : {}) })
    if (status === 'BLOCKED' && code) blockers.push({ code, message: detail })
  }
  if (process.platform !== 'darwin') add('platform', 'BLOCKED', `macOS is required; found ${process.platform}`, 'UNSUPPORTED_PLATFORM')
  else add('platform', 'PASS', `${process.platform} ${process.arch}`)

  const toolchain = await inspectToolchain()
  for (const [name, resolved] of Object.entries(toolchain)) {
    add(`tool:${name}`, resolved ? 'PASS' : 'BLOCKED', resolved ?? `${name} was not found`, resolved ? undefined : `TOOL_MISSING_${name.toUpperCase()}`)
  }

  const versions = await sourceVersionReport()
  add('source-versions', versions.aligned ? 'PASS' : 'BLOCKED', JSON.stringify(versions), versions.aligned ? undefined : 'SOURCE_VERSION_MISMATCH')

  const installer = await installerPathReport()
  add('native-messaging-client-path', installer.nativeClient ? 'PASS' : 'BLOCKED', installer.defaultHostPath ?? 'DEFAULT_HOST_PATH not found', installer.nativeClient ? undefined : 'NATIVE_MESSAGING_PATH_INVALID')

  const identity = await loadIdentityConfig().catch(error => {
    add('extension-identity', 'BLOCKED', error.message, error.code)
    return null
  })
  if (identity) {
    add('extension-identity', 'PASS', `extension ID ${identity.extensionId}; public key ${identity.publicKeySha256}`)
    if (verifyPrivateKey) {
      const privateKey = await verifyIdentityPrivateKey(identity, { keychainPath: options.keychainPath })
      add('extension-private-key', privateKey.ok ? 'PASS' : 'BLOCKED', privateKey.ok ? 'Keychain private key matches the public identity' : privateKey.detail ?? privateKey.code, privateKey.ok ? undefined : privateKey.code)
    }
  } else if (!checks.some(check => check.name === 'extension-identity')) {
    add('extension-identity', 'BLOCKED', `Missing ${IDENTITY_FILE}; run: node release/release.mjs identity init`, 'EXTENSION_IDENTITY_MISSING')
  }

  const identities = await inspectDeveloperIdIdentities().catch(error => {
    add('developer-id-identities', 'BLOCKED', error.message, error.code)
    return []
  })
  const selected = selectDeveloperIdIdentity(identities, options)
  if (selected.identity) {
    add('developer-id-identity', 'PASS', `${selected.identity.name} (${selected.identity.hash})`)
  } else {
    add('developer-id-identity', 'BLOCKED', selected.code === 'DEVELOPER_ID_IDENTITY_AMBIGUOUS'
      ? 'Multiple Developer ID Application identities match; pass --team-id or --signing-identity'
      : 'No usable Developer ID Application identity with a private key was found', selected.code)
  }

  const notary = await inspectNotaryCredentials(options, env, { probe: mode !== 'dry-run' })
  add('notary-credentials', notary.available ? 'PASS' : 'BLOCKED', notary.detail, notary.available ? undefined : notary.code ?? 'NOTARY_CREDENTIALS_INVALID')

  const version = versions.root
  const plan = buildReleasePlan({ version, extensionId: identity?.extensionId, toolchain })
  return {
    schemaVersion: 1,
    mode,
    status: blockers.length === 0 ? 'PASS' : 'BLOCKED',
    ready: blockers.length === 0,
    blockers,
    checks,
    toolchain,
    versions,
    installer,
    extensionIdentity: identity ? {
      extensionId: identity.extensionId,
      publicKeySha256: identity.publicKeySha256,
      keychain: identity.keychain,
    } : null,
    developerIdIdentity: selected.identity,
    notaryCredentials: notary.available ? { method: notary.method, reference: notary.reference } : { method: notary.method, code: notary.code },
    plan,
  }
}

export function redactCommandForAudit(command, args) {
  const redacted = []
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--password') {
      redacted.push(args[index], '<redacted>')
      index += 1
    } else {
      redacted.push(args[index])
    }
  }
  return { command, args: redacted }
}
