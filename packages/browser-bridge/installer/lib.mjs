import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const NATIVE_HOST_NAME = 'dev.dsh.browserbridge'
export const MANIFEST_FILENAME = `${NATIVE_HOST_NAME}.json`
export const MANIFEST_DESCRIPTION = 'DSH Browser Bridge native messaging client'
export const DEFAULT_HOST_PATH = '/Applications/DSH Browser Bridge.app/Contents/MacOS/dsh-browser-native-client'
export const EXTENSION_ID_PLACEHOLDER = '<DSH_EXTENSION_ID>'
export const MANIFEST_MODE = 0o600

export const BROWSERS = Object.freeze({
  chrome: Object.freeze({ label: 'Google Chrome', relativeDir: 'Google/Chrome' }),
  edge: Object.freeze({ label: 'Microsoft Edge', relativeDir: 'Microsoft Edge' }),
  brave: Object.freeze({ label: 'Brave', relativeDir: 'BraveSoftware/Brave-Browser' }),
  chromium: Object.freeze({ label: 'Chromium', relativeDir: 'Chromium' }),
  vivaldi: Object.freeze({ label: 'Vivaldi', relativeDir: 'Vivaldi' }),
  opera: Object.freeze({ label: 'Opera', relativeDir: 'com.operasoftware.Opera' }),
})

export const BROWSER_NAMES = Object.freeze(Object.keys(BROWSERS))

export class InstallerError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'InstallerError'
    this.code = code
    this.details = details
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function errorCode(error) {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined
}

function bytesEqual(left, right) {
  return Buffer.isBuffer(left) && Buffer.isBuffer(right) && left.equals(right)
}

export function assertMacOS(platform = process.platform) {
  if (platform !== 'darwin') {
    throw new InstallerError('UNSUPPORTED_PLATFORM', `This installer supports macOS only; received ${platform}`)
  }
}

export function validateBrowser(browser) {
  if (typeof browser !== 'string' || !Object.hasOwn(BROWSERS, browser)) {
    throw new InstallerError('INVALID_BROWSER', `Unknown browser: ${String(browser)}`, {
      allowed: BROWSER_NAMES,
    })
  }
  return browser
}

export function validateExtensionId(extensionId) {
  if (typeof extensionId !== 'string' || !/^[a-p]{32}$/.test(extensionId)) {
    throw new InstallerError(
      'INVALID_EXTENSION_ID',
      'Extension ID must be exactly 32 lowercase characters from a-p',
    )
  }
  return extensionId
}

export function validateHostPath(hostPath) {
  if (typeof hostPath !== 'string' || hostPath.includes('\0') || !path.isAbsolute(hostPath)) {
    throw new InstallerError('INVALID_HOST_PATH', 'Native host path must be an absolute path without NUL bytes')
  }
  return path.normalize(hostPath)
}

export function parseExtensionIdsFile(contents) {
  let parsed
  try {
    parsed = JSON.parse(contents)
  } catch (error) {
    throw new InstallerError('INVALID_EXTENSION_IDS_FILE', 'Extension IDs file is not valid JSON', { cause: error })
  }
  if (!isPlainObject(parsed)) {
    throw new InstallerError('INVALID_EXTENSION_IDS_FILE', 'Extension IDs file must contain a JSON object')
  }
  for (const key of Object.keys(parsed)) {
    validateBrowser(key)
  }
  for (const [browser, extensionId] of Object.entries(parsed)) {
    try {
      validateExtensionId(extensionId)
    } catch (error) {
      throw new InstallerError('INVALID_EXTENSION_ID', `Invalid extension ID for ${browser}: ${error.message}`, {
        browser,
        cause: error,
      })
    }
  }
  return Object.freeze({ ...parsed })
}

export function parseReleaseManifest(contents) {
  let parsed
  try {
    parsed = JSON.parse(contents)
  } catch (error) {
    throw new InstallerError('INVALID_RELEASE_MANIFEST', 'Release manifest is not valid JSON', { cause: error })
  }
  if (!isPlainObject(parsed)) {
    throw new InstallerError('INVALID_RELEASE_MANIFEST', 'Release manifest must contain a JSON object')
  }
  const requiredKeys = ['schemaVersion', 'teamId', 'hosts']
  for (const key of requiredKeys) {
    if (!Object.hasOwn(parsed, key)) {
      throw new InstallerError('INVALID_RELEASE_MANIFEST', `Release manifest is missing ${key}`)
    }
  }
  for (const key of Object.keys(parsed)) {
    if (!requiredKeys.includes(key)) {
      throw new InstallerError('INVALID_RELEASE_MANIFEST', `Release manifest has unknown field ${key}`)
    }
  }
  if (parsed.schemaVersion !== 1) {
    throw new InstallerError('INVALID_RELEASE_MANIFEST', 'Release manifest schemaVersion must be 1')
  }
  if (typeof parsed.teamId !== 'string' || !/^[A-Z0-9]{10}$/.test(parsed.teamId)) {
    throw new InstallerError('INVALID_RELEASE_MANIFEST', 'Release manifest teamId must be 10 uppercase letters or digits')
  }
  if (!isPlainObject(parsed.hosts) || Object.keys(parsed.hosts).length === 0) {
    throw new InstallerError('INVALID_RELEASE_MANIFEST', 'Release manifest hosts must be a non-empty object')
  }
  const hosts = {}
  for (const [browser, entry] of Object.entries(parsed.hosts)) {
    validateBrowser(browser)
    if (!isPlainObject(entry)) {
      throw new InstallerError('INVALID_RELEASE_MANIFEST', `Release host entry for ${browser} must be an object`)
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'path' && key !== 'sha256') {
        throw new InstallerError('INVALID_RELEASE_MANIFEST', `Release host entry for ${browser} has unknown field ${key}`)
      }
    }
    if (!Object.hasOwn(entry, 'path') || !Object.hasOwn(entry, 'sha256')) {
      throw new InstallerError('INVALID_RELEASE_MANIFEST', `Release host entry for ${browser} requires path and sha256`)
    }
    validateHostPath(entry.path)
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      throw new InstallerError('INVALID_RELEASE_MANIFEST', `Release host entry for ${browser} has an invalid SHA-256`)
    }
    hosts[browser] = Object.freeze({ path: path.normalize(entry.path), sha256: entry.sha256 })
  }
  return Object.freeze({ schemaVersion: 1, teamId: parsed.teamId, hosts: Object.freeze(hosts) })
}

export function releaseHostFor(releaseManifest, browser) {
  validateBrowser(browser)
  if (!releaseManifest?.hosts?.[browser]) {
    throw new InstallerError('RELEASE_HOST_MISSING', `Release manifest has no host entry for ${browser}`)
  }
  return releaseManifest.hosts[browser]
}

export function manifestPathFor(browser, homeDir = os.homedir()) {
  validateBrowser(browser)
  const home = path.resolve(homeDir)
  const applicationSupport = path.join(home, 'Library', 'Application Support')
  const manifestPath = path.join(
    applicationSupport,
    BROWSERS[browser].relativeDir,
    'NativeMessagingHosts',
    MANIFEST_FILENAME,
  )
  const relative = path.relative(applicationSupport, manifestPath)
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new InstallerError('PATH_ESCAPE', 'Refusing to write outside the user Application Support directory')
  }
  return manifestPath
}

export function manifestDirectoryFor(browser, homeDir = os.homedir()) {
  return path.dirname(manifestPathFor(browser, homeDir))
}

export function extensionOrigin(extensionId) {
  return `chrome-extension://${validateExtensionId(extensionId)}/`
}

export function renderManifest(template, extensionId, hostPath = DEFAULT_HOST_PATH) {
  validateExtensionId(extensionId)
  validateHostPath(hostPath)
  if (typeof template !== 'string') {
    throw new InstallerError('INVALID_TEMPLATE', 'Manifest template must be text')
  }
  const rendered = template.replaceAll(EXTENSION_ID_PLACEHOLDER, extensionId)
  if (rendered.includes(EXTENSION_ID_PLACEHOLDER)) {
    throw new InstallerError('UNRESOLVED_PLACEHOLDER', 'Manifest template still contains the extension ID placeholder')
  }
  let manifest
  try {
    manifest = JSON.parse(rendered)
  } catch (error) {
    throw new InstallerError('INVALID_TEMPLATE', 'Rendered manifest template is not valid JSON', { cause: error })
  }
  if (manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest)) {
    manifest.path = validateHostPath(hostPath)
  }
  const errors = validateManifest(manifest, { expectedExtensionId: extensionId, expectedHostPath: hostPath })
  if (errors.length > 0) {
    throw new InstallerError('INVALID_TEMPLATE', `Rendered manifest failed validation: ${errors.join('; ')}`, { errors })
  }
  return {
    manifest,
    text: `${JSON.stringify(manifest, null, 2)}\n`,
  }
}

export function validateManifest(manifest, { expectedExtensionId, expectedHostPath } = {}) {
  const errors = []
  if (!isPlainObject(manifest)) {
    return ['manifest root must be a JSON object']
  }
  const requiredKeys = ['allowed_origins', 'description', 'name', 'path', 'type']
  for (const key of requiredKeys) {
    if (!Object.hasOwn(manifest, key)) errors.push(`missing field: ${key}`)
  }
  for (const key of Object.keys(manifest)) {
    if (!requiredKeys.includes(key)) errors.push(`unknown field: ${key}`)
  }
  if (manifest.name !== NATIVE_HOST_NAME) errors.push(`name must be ${NATIVE_HOST_NAME}`)
  if (manifest.description !== MANIFEST_DESCRIPTION) errors.push(`description must be ${MANIFEST_DESCRIPTION}`)
  if (manifest.type !== 'stdio') errors.push('type must be stdio')
  try {
    validateHostPath(manifest.path)
  } catch (error) {
    errors.push(error.message)
  }
  if (!Array.isArray(manifest.allowed_origins) || manifest.allowed_origins.length !== 1) {
    errors.push('allowed_origins must contain exactly one origin')
  } else if (expectedExtensionId) {
    const expected = extensionOrigin(expectedExtensionId)
    if (manifest.allowed_origins[0] !== expected) {
      errors.push(`allowed_origins must be exactly ${expected}`)
    }
  } else if (typeof manifest.allowed_origins[0] !== 'string'
    || !/^chrome-extension:\/\/[a-p]{32}\/$/.test(manifest.allowed_origins[0])) {
    errors.push('allowed_origins contains an invalid Chromium extension origin')
  }
  if (expectedHostPath && manifest.path !== validateHostPath(expectedHostPath)) {
    errors.push(`path must be ${validateHostPath(expectedHostPath)}`)
  }
  return errors
}

export async function assertNoSymlinkComponents(targetPath, homeDir = os.homedir(), fsImpl = fs) {
  const home = path.resolve(homeDir)
  const target = path.resolve(targetPath)
  const relative = path.relative(home, target)
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new InstallerError('PATH_ESCAPE', 'Refusing to inspect a path outside the user home directory')
  }
  let current = home
  for (const component of relative.split(path.sep)) {
    current = path.join(current, component)
    let stat
    try {
      stat = await fsImpl.lstat(current)
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return
      throw new InstallerError('PATH_INSPECTION_FAILED', `Cannot inspect ${current}: ${error.message}`, { cause: error })
    }
    if (stat.isSymbolicLink()) {
      throw new InstallerError('SYMLINK_REFUSED', `Refusing to follow symbolic link: ${current}`)
    }
  }
}

export async function ensureDirectory(directory, homeDir = os.homedir(), fsImpl = fs) {
  const home = path.resolve(homeDir)
  const target = path.resolve(directory)
  const relative = path.relative(home, target)
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new InstallerError('PATH_ESCAPE', 'Refusing to create a directory outside the user home directory')
  }
  let homeStat
  try {
    homeStat = await fsImpl.lstat(home)
  } catch (error) {
    throw new InstallerError('HOME_UNAVAILABLE', `Cannot inspect home directory ${home}: ${error.message}`, { cause: error })
  }
  if (!homeStat.isDirectory() || homeStat.isSymbolicLink()) {
    throw new InstallerError('HOME_INVALID', `Home path is not a real directory: ${home}`)
  }
  let current = home
  for (const component of relative.split(path.sep)) {
    current = path.join(current, component)
    let stat
    try {
      stat = await fsImpl.lstat(current)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw new InstallerError('DIRECTORY_INSPECTION_FAILED', `Cannot inspect ${current}: ${error.message}`, {
          cause: error,
        })
      }
      try {
        await fsImpl.mkdir(current, { mode: 0o700 })
      } catch (mkdirError) {
        if (errorCode(mkdirError) !== 'EEXIST') {
          throw new InstallerError('DIRECTORY_CREATE_FAILED', `Cannot create ${current}: ${mkdirError.message}`, {
            cause: mkdirError,
          })
        }
      }
      stat = await fsImpl.lstat(current)
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new InstallerError('DIRECTORY_INVALID', `Path is not a real directory: ${current}`)
    }
  }
  await assertNoSymlinkComponents(target, home, fsImpl)
}

export async function readRegularFile(filePath, fsImpl = fs) {
  let stat
  try {
    stat = await fsImpl.lstat(filePath)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw new InstallerError('FILE_INSPECTION_FAILED', `Cannot inspect ${filePath}: ${error.message}`, { cause: error })
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new InstallerError('NON_REGULAR_FILE', `Refusing to use non-regular file: ${filePath}`)
  }
  try {
    const bytes = await fsImpl.readFile(filePath)
    return { bytes, mode: stat.mode & 0o777 }
  } catch (error) {
    throw new InstallerError('FILE_READ_FAILED', `Cannot read ${filePath}: ${error.message}`, { cause: error })
  }
}

export async function syncDirectory(directory, fsImpl = fs) {
  let handle
  try {
    handle = await fsImpl.open(directory, 'r')
    await handle.sync()
  } catch (error) {
    throw new InstallerError('DIRECTORY_SYNC_FAILED', `Cannot sync directory ${directory}: ${error.message}`, {
      cause: error,
    })
  } finally {
    if (handle) await handle.close()
  }
}

export async function writeAtomic(filePath, contents, mode = MANIFEST_MODE, { fsImpl = fs, afterRename } = {}) {
  const directory = path.dirname(filePath)
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.tmp-${process.pid}-${randomUUID()}`,
  )
  let handle
  try {
    handle = await fsImpl.open(temporaryPath, 'wx', mode)
    await handle.writeFile(contents)
    await handle.sync()
    await handle.close()
    handle = undefined
    await fsImpl.rename(temporaryPath, filePath)
    if (afterRename) await afterRename()
    await syncDirectory(directory, fsImpl)
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {})
    }
    await fsImpl.unlink(temporaryPath).catch(cleanupError => {
      if (errorCode(cleanupError) !== 'ENOENT') {
        // Preserve the original failure; the temporary file name is reported for manual inspection.
        error.details = { ...(error.details ?? {}), temporaryPath, cleanupError }
      }
    })
    if (error instanceof InstallerError) throw error
    throw new InstallerError('ATOMIC_WRITE_FAILED', `Cannot atomically replace ${filePath}: ${error.message}`, {
      cause: error,
      temporaryPath,
    })
  }
}

export async function backupFile(filePath, previous, fsImpl = fs) {
  const timestamp = new Date().toISOString().replaceAll(':', '').replaceAll('.', '-')
  const backupPath = path.join(
    path.dirname(filePath),
    `.${MANIFEST_FILENAME}.bak-${timestamp}-${randomUUID()}`,
  )
  await writeAtomic(backupPath, previous.bytes, MANIFEST_MODE, { fsImpl })
  const verified = await readRegularFile(backupPath, fsImpl)
  if (!verified || !bytesEqual(verified.bytes, previous.bytes)) {
    throw new InstallerError('BACKUP_VERIFICATION_FAILED', `Backup verification failed: ${backupPath}`)
  }
  return backupPath
}

async function acquireLock(directory, fsImpl) {
  const lockPath = path.join(directory, `.${MANIFEST_FILENAME}.lock`)
  const token = randomUUID()
  let handle
  try {
    handle = await fsImpl.open(lockPath, 'wx', MANIFEST_MODE)
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() })}\n`)
    await handle.sync()
    await handle.close()
    handle = undefined
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    if (errorCode(error) === 'EEXIST') {
      throw new InstallerError('INSTALLER_BUSY', `Another installer operation is in progress: ${lockPath}`)
    }
    throw new InstallerError('LOCK_CREATE_FAILED', `Cannot create installer lock ${lockPath}: ${error.message}`, {
      cause: error,
    })
  }
  return {
    lockPath,
    async release() {
      try {
        const current = await readRegularFile(lockPath, fsImpl)
        if (!current) return null
        let parsed
        try {
          parsed = JSON.parse(current.bytes.toString('utf8'))
        } catch {
          return `Lock file was modified; left in place: ${lockPath}`
        }
        if (parsed?.token !== token) return `Lock file was replaced; left in place: ${lockPath}`
        await fsImpl.unlink(lockPath)
        await syncDirectory(directory, fsImpl)
        return null
      } catch (error) {
        return `Cannot remove installer lock ${lockPath}: ${error.message}`
      }
    },
  }
}

async function withManifestLock(directory, fsImpl, operation) {
  const lock = await acquireLock(directory, fsImpl)
  let result
  let failure
  try {
    result = await operation()
  } catch (error) {
    failure = error
  }
  const releaseError = await lock.release()
  if (failure) {
    if (releaseError) {
      failure.details = { ...(failure.details ?? {}), lockReleaseError: releaseError }
    }
    throw failure
  }
  if (releaseError) {
    result.warnings = [...(result.warnings ?? []), releaseError]
  }
  return result
}

export async function inspectHost(hostPath, fsImpl = fs) {
  const normalized = validateHostPath(hostPath)
  try {
    const stat = await fsImpl.lstat(normalized)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { path: normalized, exists: true, executable: false, error: 'host path is not a regular file' }
    }
    await fsImpl.access(normalized, fsImpl.constants?.X_OK ?? 1)
    return { path: normalized, exists: true, executable: true }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { path: normalized, exists: false, executable: false, error: 'host binary not found' }
    }
    return {
      path: normalized,
      exists: true,
      executable: false,
      error: errorCode(error) === 'EACCES' ? 'host binary is not executable' : error.message,
    }
  }
}

export async function sha256File(filePath, fsImpl = fs) {
  const handle = await fsImpl.open(filePath, 'r')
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

function commandFailureDetail(error) {
  const stdout = typeof error?.stdout === 'string' ? error.stdout.trim() : ''
  const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
  return [stdout, stderr].filter(Boolean).join('\n') || error?.message || String(error)
}

export const LOCAL_ONLY_TRUST_WARNING = 'Local-only ad-hoc trust enabled; never use this mode for production installation or distribution.'

async function verifyLocalOnlyAdHocHost({ hostPath, host, runCommand }) {
  try {
    await runCommand('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', hostPath])
  } catch (error) {
    return {
      admitted: false,
      method: 'local-only-ad-hoc',
      hostPath,
      host,
      errors: ['CODE_SIGNATURE_INVALID'],
      detail: commandFailureDetail(error),
    }
  }

  let signatureOutput
  try {
    const result = await runCommand('/usr/bin/codesign', ['-dv', '--verbose=4', hostPath])
    signatureOutput = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  } catch (error) {
    return {
      admitted: false,
      method: 'local-only-ad-hoc',
      hostPath,
      host,
      errors: ['CODE_SIGNATURE_METADATA_FAILED'],
      detail: commandFailureDetail(error),
    }
  }

  const signature = signatureOutput.match(/^Signature=(.+)$/m)?.[1]?.trim()
  if (signature?.toLowerCase() !== 'adhoc') {
    return {
      admitted: false,
      method: 'local-only-ad-hoc',
      hostPath,
      host,
      expectedSignature: 'adhoc',
      actualSignature: signature,
      errors: ['AD_HOC_SIGNATURE_REQUIRED'],
    }
  }
  const teamId = signatureOutput.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim()
  if (teamId !== undefined && teamId.toLowerCase() !== 'not set') {
    return {
      admitted: false,
      method: 'local-only-ad-hoc',
      hostPath,
      host,
      actualTeamId: teamId,
      errors: ['AD_HOC_TEAM_ID_FORBIDDEN'],
    }
  }

  return {
    admitted: true,
    method: 'local-only-ad-hoc',
    hostPath,
    host,
    sha256: await sha256File(hostPath),
    codeSignatureValid: true,
    adHoc: true,
    errors: [],
    warnings: [LOCAL_ONLY_TRUST_WARNING],
  }
}

export async function verifyHostAdmission({
  browser,
  hostPath,
  releaseManifest,
  allowUnsignedTestHost = false,
  localOnlyTrust = false,
  fsImpl = fs,
  runCommand = execFileAsync,
  platform = process.platform,
}) {
  assertMacOS(platform)
  validateBrowser(browser)
  if (localOnlyTrust && (releaseManifest !== undefined || allowUnsignedTestHost)) {
    throw new InstallerError(
      'INVALID_ADMISSION_MODE',
      'localOnlyTrust cannot be combined with a release manifest or allowUnsignedTestHost',
    )
  }
  const normalizedHostPath = validateHostPath(hostPath)
  const host = await inspectHost(normalizedHostPath, fsImpl)
  if (!host.executable) {
    return {
      admitted: false,
      method: localOnlyTrust ? 'local-only-ad-hoc' : 'release-manifest',
      hostPath: normalizedHostPath,
      errors: ['HOST_NOT_EXECUTABLE'],
      host,
    }
  }
  if (allowUnsignedTestHost) {
    return {
      admitted: true,
      method: 'unsigned-test',
      hostPath: normalizedHostPath,
      host,
      warnings: ['Unsigned test host explicitly allowed; never use this bypass for production installation.'],
    }
  }
  if (localOnlyTrust) {
    return verifyLocalOnlyAdHocHost({ hostPath: normalizedHostPath, host, runCommand })
  }
  if (!releaseManifest) {
    throw new InstallerError('RELEASE_MANIFEST_REQUIRED', 'Production installation requires --release-manifest')
  }
  const releaseHost = releaseHostFor(releaseManifest, browser)
  if (normalizedHostPath !== releaseHost.path) {
    throw new InstallerError('HOST_PATH_NOT_ALLOWED', `Host path is not pinned by the release manifest for ${browser}`, {
      expected: releaseHost.path,
      actual: normalizedHostPath,
    })
  }

  const actualSha256 = await sha256File(normalizedHostPath, fsImpl)
  if (actualSha256 !== releaseHost.sha256) {
    return {
      admitted: false,
      method: 'release-manifest',
      hostPath: normalizedHostPath,
      expectedSha256: releaseHost.sha256,
      actualSha256,
      errors: ['HASH_MISMATCH'],
    }
  }

  try {
    await runCommand('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', normalizedHostPath])
  } catch (error) {
    return {
      admitted: false,
      method: 'release-manifest',
      hostPath: normalizedHostPath,
      sha256: actualSha256,
      errors: ['CODE_SIGNATURE_INVALID'],
      detail: commandFailureDetail(error),
    }
  }

  let signatureOutput
  try {
    const result = await runCommand('/usr/bin/codesign', ['-dv', '--verbose=4', normalizedHostPath])
    signatureOutput = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  } catch (error) {
    return {
      admitted: false,
      method: 'release-manifest',
      hostPath: normalizedHostPath,
      sha256: actualSha256,
      errors: ['CODE_SIGNATURE_METADATA_FAILED'],
      detail: commandFailureDetail(error),
    }
  }
  const teamMatch = signatureOutput.match(/^TeamIdentifier=(.+)$/m)
  const actualTeamId = teamMatch?.[1]?.trim()
  if (!actualTeamId || actualTeamId !== releaseManifest.teamId) {
    return {
      admitted: false,
      method: 'release-manifest',
      hostPath: normalizedHostPath,
      sha256: actualSha256,
      expectedTeamId: releaseManifest.teamId,
      actualTeamId,
      errors: ['TEAM_ID_MISMATCH'],
    }
  }

  try {
    const result = await runCommand('/usr/bin/spctl', ['--assess', '--type', 'execute', '--verbose=4', normalizedHostPath])
    const assessmentOutput = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    if (!/source\s*=\s*Notarized Developer ID/i.test(assessmentOutput)) {
      return {
        admitted: false,
        method: 'release-manifest',
        hostPath: normalizedHostPath,
        sha256: actualSha256,
        teamId: actualTeamId,
        errors: ['NOTARIZATION_REQUIRED'],
        detail: assessmentOutput.trim(),
      }
    }
  } catch (error) {
    return {
      admitted: false,
      method: 'release-manifest',
      hostPath: normalizedHostPath,
      sha256: actualSha256,
      teamId: actualTeamId,
      errors: ['NOTARIZATION_FAILED'],
      detail: commandFailureDetail(error),
    }
  }

  return {
    admitted: true,
    method: 'release-manifest',
    hostPath: normalizedHostPath,
    sha256: actualSha256,
    teamId: actualTeamId,
    codeSignatureValid: true,
    notarized: true,
    errors: [],
  }
}

export function planInstall({ browser, extensionId, hostPath = DEFAULT_HOST_PATH, template, homeDir = os.homedir() }) {
  validateBrowser(browser)
  const rendered = renderManifest(template, extensionId, hostPath)
  return {
    browser,
    manifestPath: manifestPathFor(browser, homeDir),
    extensionId,
    hostPath: validateHostPath(hostPath),
    ...rendered,
  }
}

async function restorePrevious(manifestPath, previous, fsImpl, atomicWrite) {
  const current = await readRegularFile(manifestPath, fsImpl)
  if (previous) {
    if (!current || !bytesEqual(current.bytes, previous.bytes) || current.mode !== previous.mode) {
      await atomicWrite(manifestPath, previous.bytes, previous.mode, { fsImpl })
    }
  } else if (current) {
    await fsImpl.unlink(manifestPath)
    await syncDirectory(path.dirname(manifestPath), fsImpl)
  }
  const verified = await readRegularFile(manifestPath, fsImpl)
  if (previous) {
    if (!verified || !bytesEqual(verified.bytes, previous.bytes) || verified.mode !== previous.mode) {
      throw new InstallerError('ROLLBACK_VERIFICATION_FAILED', `Rollback verification failed: ${manifestPath}`)
    }
  } else if (verified) {
    throw new InstallerError('ROLLBACK_VERIFICATION_FAILED', `Rollback left a file behind: ${manifestPath}`)
  }
}

export async function installManifest({
  browser,
  extensionId,
  hostPath = DEFAULT_HOST_PATH,
  homeDir = os.homedir(),
  template,
  releaseManifest,
  allowUnsignedTestHost = false,
  localOnlyTrust = false,
  dryRun = false,
  check = false,
  fsImpl = fs,
  atomicWrite = writeAtomic,
  admissionVerifier = verifyHostAdmission,
  platform = process.platform,
}) {
  assertMacOS(platform)
  const plan = planInstall({ browser, extensionId, hostPath, template, homeDir })
  await assertNoSymlinkComponents(plan.manifestPath, homeDir, fsImpl)
  const admission = await admissionVerifier({
    browser,
    hostPath: plan.hostPath,
    releaseManifest,
    allowUnsignedTestHost,
    localOnlyTrust,
    fsImpl,
    platform,
  })
  if (!admission.admitted) {
    throw new InstallerError('HOST_ADMISSION_FAILED', `Native host failed production admission: ${admission.errors?.join(', ') ?? 'unknown error'}`, {
      admission,
    })
  }

  if (dryRun) {
    return {
      ...plan,
      status: 'would-install',
      dryRun: true,
      admission,
      warnings: [...(admission.warnings ?? [])],
    }
  }

  if (check) {
    const inspected = await inspectManifest({
      browser,
      homeDir,
      expectedExtensionId: extensionId,
      expectedHostPath: hostPath,
      admission: { releaseManifest, allowUnsignedTestHost, localOnlyTrust, verifier: admissionVerifier },
      fsImpl,
      platform,
    })
    const healthy = inspected.exists && inspected.valid && inspected.healthy
    return {
      ...plan,
      status: healthy ? 'ok' : 'mismatch',
      check: true,
      admission,
      inspected,
    }
  }

  const directory = path.dirname(plan.manifestPath)
  await ensureDirectory(directory, homeDir, fsImpl)
  return withManifestLock(directory, fsImpl, async () => {
    const previous = await readRegularFile(plan.manifestPath, fsImpl)
    if (previous && bytesEqual(previous.bytes, Buffer.from(plan.text)) && previous.mode === MANIFEST_MODE) {
      return { ...plan, status: 'unchanged', previousMode: previous.mode, admission }
    }

    const backupPath = previous ? await backupFile(plan.manifestPath, previous, fsImpl) : undefined
    try {
      await atomicWrite(plan.manifestPath, Buffer.from(plan.text), MANIFEST_MODE, { fsImpl })
      const installed = await readRegularFile(plan.manifestPath, fsImpl)
      if (!installed
        || !bytesEqual(installed.bytes, Buffer.from(plan.text))
        || installed.mode !== MANIFEST_MODE) {
        throw new InstallerError('INSTALL_VERIFICATION_FAILED', `Installed manifest verification failed: ${plan.manifestPath}`)
      }
      return { ...plan, status: 'installed', backupPath, admission }
    } catch (error) {
      let rollbackError
      try {
        await restorePrevious(plan.manifestPath, previous, fsImpl, atomicWrite)
      } catch (caught) {
        rollbackError = caught
      }
      if (rollbackError) {
        throw new InstallerError(
          'INSTALL_ROLLBACK_FAILED',
          `Install failed and rollback was incomplete: ${error.message}; rollback error: ${rollbackError.message}`,
          { cause: error, rollbackCause: rollbackError, backupPath, manifestPath: plan.manifestPath },
        )
      }
      throw new InstallerError('INSTALL_ROLLED_BACK', `Install failed; previous state was restored: ${error.message}`, {
        cause: error,
        backupPath,
        manifestPath: plan.manifestPath,
      })
    }
  })
}

export async function uninstallManifest({
  browser,
  extensionId,
  hostPath = DEFAULT_HOST_PATH,
  homeDir = os.homedir(),
  dryRun = false,
  check = false,
  fsImpl = fs,
  atomicWrite = writeAtomic,
  platform = process.platform,
}) {
  assertMacOS(platform)
  validateBrowser(browser)
  validateExtensionId(extensionId)
  validateHostPath(hostPath)
  const manifestPath = manifestPathFor(browser, homeDir)
  await assertNoSymlinkComponents(manifestPath, homeDir, fsImpl)

  const inspectOwnership = async () => {
    const current = await readRegularFile(manifestPath, fsImpl)
    if (!current) return { current: null, errors: [] }
    let manifest
    try {
      manifest = JSON.parse(current.bytes.toString('utf8'))
    } catch (error) {
      return { current, errors: [`manifest is not valid JSON: ${error.message}`] }
    }
    return {
      current,
      manifest,
      errors: validateManifest(manifest, { expectedExtensionId: extensionId, expectedHostPath: hostPath }),
    }
  }

  const beforeLock = await inspectOwnership()
  if (!beforeLock.current) {
    return {
      browser,
      manifestPath,
      status: check ? 'ok' : 'absent',
      exists: false,
      ...(check ? { check: true } : {}),
    }
  }
  if (beforeLock.errors.length > 0) {
    if (dryRun || check) {
      return {
        browser,
        manifestPath,
        status: 'foreign',
        exists: true,
        errors: beforeLock.errors,
        ...(dryRun ? { dryRun: true } : { check: true }),
      }
    }
    throw new InstallerError('FOREIGN_MANIFEST', 'Refusing to uninstall a manifest that does not match DSH ownership', {
      manifestPath,
      errors: beforeLock.errors,
    })
  }

  if (dryRun) {
    return { browser, manifestPath, status: 'would-uninstall', dryRun: true, exists: true }
  }
  if (check) {
    return { browser, manifestPath, status: 'mismatch', check: true, exists: true }
  }

  const directory = path.dirname(manifestPath)
  let directoryStat
  try {
    directoryStat = await fsImpl.lstat(directory)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { browser, manifestPath, status: 'absent', exists: false }
    throw new InstallerError('DIRECTORY_INSPECTION_FAILED', `Cannot inspect ${directory}: ${error.message}`, {
      cause: error,
    })
  }
  if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
    throw new InstallerError('DIRECTORY_INVALID', `Manifest directory is not a real directory: ${directory}`)
  }

  return withManifestLock(directory, fsImpl, async () => {
    const owned = await inspectOwnership()
    if (!owned.current) return { browser, manifestPath, status: 'absent', exists: false }
    if (owned.errors.length > 0) {
      throw new InstallerError('FOREIGN_MANIFEST', 'Manifest changed while waiting for the installer lock; refusing to uninstall', {
        manifestPath,
        errors: owned.errors,
      })
    }
    const previous = owned.current
    const backupPath = await backupFile(manifestPath, previous, fsImpl)
    try {
      await fsImpl.unlink(manifestPath)
      await syncDirectory(directory, fsImpl)
      const current = await readRegularFile(manifestPath, fsImpl)
      if (current) throw new InstallerError('UNINSTALL_VERIFICATION_FAILED', `Manifest still exists: ${manifestPath}`)
      return { browser, manifestPath, status: 'uninstalled', backupPath }
    } catch (error) {
      let rollbackError
      try {
        await restorePrevious(manifestPath, previous, fsImpl, atomicWrite)
      } catch (caught) {
        rollbackError = caught
      }
      if (rollbackError) {
        throw new InstallerError(
          'UNINSTALL_ROLLBACK_FAILED',
          `Uninstall failed and rollback was incomplete: ${error.message}; rollback error: ${rollbackError.message}`,
          { cause: error, rollbackCause: rollbackError, backupPath, manifestPath },
        )
      }
      throw new InstallerError('UNINSTALL_ROLLED_BACK', `Uninstall failed; manifest was restored: ${error.message}`, {
        cause: error,
        backupPath,
        manifestPath,
      })
    }
  })
}

export async function inspectManifest({
  browser,
  homeDir = os.homedir(),
  expectedExtensionId,
  expectedHostPath,
  admission,
  fsImpl = fs,
  platform = process.platform,
}) {
  assertMacOS(platform)
  validateBrowser(browser)
  if (expectedExtensionId) validateExtensionId(expectedExtensionId)
  if (expectedHostPath) validateHostPath(expectedHostPath)
  const manifestPath = manifestPathFor(browser, homeDir)
  const result = {
    browser,
    manifestPath,
    exists: false,
    valid: false,
    healthy: false,
    mode: null,
    errors: [],
    warnings: [],
    backupCount: 0,
  }

  try {
    await assertNoSymlinkComponents(manifestPath, homeDir, fsImpl)
    const current = await readRegularFile(manifestPath, fsImpl)
    if (!current) return result
    result.exists = true
    result.mode = current.mode.toString(8).padStart(3, '0')
    let manifest
    try {
      manifest = JSON.parse(current.bytes.toString('utf8'))
    } catch (error) {
      result.errors.push(`manifest is not valid JSON: ${error.message}`)
      return result
    }
    result.manifest = manifest
    result.errors.push(...validateManifest(manifest, { expectedExtensionId, expectedHostPath }))
    result.valid = result.errors.length === 0
    if (current.mode !== MANIFEST_MODE) {
      result.warnings.push(`manifest mode is ${result.mode}; expected 600`)
    }
    if (result.valid) result.host = await inspectHost(manifest.path, fsImpl)
    if (result.valid && admission && result.host?.executable) {
      result.admission = await (admission.verifier ?? verifyHostAdmission)({
        browser,
        hostPath: manifest.path,
        releaseManifest: admission.releaseManifest,
        allowUnsignedTestHost: admission.allowUnsignedTestHost,
        localOnlyTrust: admission.localOnlyTrust,
        fsImpl,
        platform,
      })
      if (!result.admission.admitted) {
        result.warnings.push(`host admission failed: ${result.admission.errors?.join(', ') ?? 'unknown error'}`)
      }
    }
    result.healthy = result.valid
      && current.mode === MANIFEST_MODE
      && Boolean(result.host?.executable)
      && (result.admission?.admitted ?? true)
    if (result.valid && !result.host?.executable) {
      result.warnings.push(`host binary is not executable: ${manifest.path}`)
    }
    try {
      const entries = await fsImpl.readdir(path.dirname(manifestPath))
      result.backupCount = entries.filter(name => name.startsWith(`.${MANIFEST_FILENAME}.bak-`)).length
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') result.warnings.push(`cannot count backups: ${error.message}`)
    }
    return result
  } catch (error) {
    result.errors.push(error.message)
    return result
  }
}
