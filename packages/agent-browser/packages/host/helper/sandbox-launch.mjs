import fsSync from 'node:fs'
import { spawn, execFile } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export const PROTOCOL_VERSION = 1
export const FORBIDDEN_CHROMIUM_FLAGS = Object.freeze([
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--remote-debugging-port',
])

const DEFAULT_HELPER_APP_CANDIDATES = [
  new URL('./build/SandboxChromiumHelper.app', import.meta.url),
  new URL('./helper/build/SandboxChromiumHelper.app', import.meta.url),
  new URL('../../host/helper/build/SandboxChromiumHelper.app', import.meta.url),
].map(candidate => fileURLToPath(candidate))
const HANDSHAKE_MAX_BYTES = 4096
const MAX_PUMP_BUFFER_BYTES = 32 * 1024 * 1024

async function resolveDefaultHelperApp() {
  for (const candidate of DEFAULT_HELPER_APP_CANDIDATES) {
    try {
      await fs.access(candidate)
      return candidate
    } catch {
      // Try the next layout: source module, bundled Host artifact, or copied test artifact.
    }
  }
  fail('UNSAFE_HELPER_APP', 'Cannot locate the prebuilt SandboxChromiumHelper.app', { candidates: DEFAULT_HELPER_APP_CANDIDATES })
}

export class SandboxLaunchError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'SandboxLaunchError'
    this.code = code
    this.details = details
  }
}

function fail(code, message, details) {
  throw new SandboxLaunchError(code, message, details)
}

function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function isForbiddenArgument(argument) {
  return FORBIDDEN_CHROMIUM_FLAGS.some(flag => argument === flag || argument.startsWith(`${flag}=`))
}

export function assertSafeChromiumArgs(args) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    fail('INVALID_CHROMIUM_ARGUMENT', 'Chromium arguments must be an array of NUL-free strings')
  }
  for (const argument of args) {
    if (isForbiddenArgument(argument)) {
      fail('UNSAFE_CHROMIUM_ARGUMENT', `Chromium argument is forbidden: ${argument}`, { argument })
    }
  }
}

async function lstat(filePath) {
  try {
    return await fs.lstat(filePath)
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

async function assertRegularFile(filePath, { executable = false, mode, owner = process.getuid?.() } = {}) {
  const stat = await lstat(filePath)
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
    fail('UNSAFE_FILE', `Expected a regular non-symlink file: ${filePath}`, { path: filePath })
  }
  if (owner !== null && stat.uid !== owner) {
    fail('UNSAFE_FILE', `File owner mismatch: ${filePath}`, { path: filePath, uid: stat.uid, expectedUid: owner })
  }
  if (mode !== undefined && (stat.mode & 0o7777) !== mode) {
    fail('UNSAFE_FILE_PERMISSIONS', `Unexpected mode on ${filePath}`, { path: filePath, mode: stat.mode & 0o7777 })
  }
  if (executable && (stat.mode & 0o111) === 0) {
    fail('UNSAFE_FILE', `File is not executable: ${filePath}`, { path: filePath })
  }
  return stat
}

async function assertDirectory(dirPath, { mode } = {}) {
  const stat = await lstat(dirPath)
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
    fail('UNSAFE_DIRECTORY', `Expected a real directory: ${dirPath}`, { path: dirPath })
  }
  if (stat.uid !== process.getuid?.()) {
    fail('UNSAFE_DIRECTORY', `Directory is not owned by the Host user: ${dirPath}`, { path: dirPath, uid: stat.uid })
  }
  if (mode !== undefined && (stat.mode & 0o777) !== mode) {
    fail('UNSAFE_DIRECTORY_PERMISSIONS', `Unexpected mode on ${dirPath}`, { path: dirPath, mode: stat.mode & 0o777 })
  }
  return stat
}

async function assertRuntimeRoot(dirPath) {
  const stat = await lstat(dirPath)
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
    fail('UNSAFE_RUNTIME_DIRECTORY', `Expected a real runtime root: ${dirPath}`, { path: dirPath })
  }
  if (stat.uid === process.getuid?.()) return stat
  const mode = stat.mode & 0o7777
  if (stat.uid === 0 && (mode & 0o1000) !== 0 && (mode & 0o002) !== 0) return stat
  fail('UNSAFE_RUNTIME_DIRECTORY', `Runtime root is not safely owned: ${dirPath}`, { path: dirPath, uid: stat.uid, mode })
}

function runtimeSocketPathTooLong(runtimeRoot) {
  return Buffer.byteLength(path.join(runtimeRoot, 'dsh-ab-launch-XXXXXX', 'helper.sock'), 'utf8') >= 100
}

async function selectRuntimeRoot(explicitRoot) {
  if (explicitRoot) return path.resolve(explicitRoot)
  const preferred = path.resolve(os.tmpdir())
  const candidate = runtimeSocketPathTooLong(preferred) ? '/tmp' : preferred
  try {
    return await fs.realpath(candidate)
  } catch (error) {
    fail('UNSAFE_RUNTIME_DIRECTORY', 'Temporary directory path is too long and /tmp is unavailable', { cause: error.message })
  }
}

async function writePrivateFile(filePath, value) {
  const data = Buffer.from(typeof value === 'string' ? value : `${JSON.stringify(value)}\n`, 'utf8')
  const handle = await fs.open(filePath, 'wx', 0o600)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.chmod(filePath, 0o600)
}

async function readPrivateJson(filePath, code) {
  const stat = await assertRegularFile(filePath, { mode: 0o600 })
  let parsed
  try {
    parsed = JSON.parse(await fs.readFile(filePath, 'utf8'))
  } catch (error) {
    fail(code, `Invalid JSON in ${filePath}`, { path: filePath, cause: error.message })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail(code, `Expected a JSON object in ${filePath}`, { path: filePath })
  }
  return { parsed, stat }
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 1
}

export function validateReady(context, ready) {
  if (!ready || typeof ready !== 'object') fail('INVALID_READY', 'Ready record is missing')
  if (ready.protocolVersion !== PROTOCOL_VERSION) fail('INVALID_READY', 'Unsupported helper protocol version')
  if (!safeEqual(ready.launchId, context.launchId)) fail('READY_MISMATCH', 'Ready launchId does not match this launch')
  if (!safeEqual(ready.token, context.token)) fail('READY_MISMATCH', 'Ready token does not match this launch')
  if (ready.hostPid !== context.hostPid) fail('READY_PID_MISMATCH', 'Ready Host PID does not match this launch')
  if (ready.socketPath !== context.socketPath) fail('READY_MISMATCH', 'Ready socket path does not match this launch')
  if (ready.chromiumPath !== context.chromiumPath) fail('READY_MISMATCH', 'Ready Chromium path does not match this launch')
  if (!positiveInteger(ready.helperPid) || !positiveInteger(ready.chromiumPid)) {
    fail('INVALID_READY', 'Ready record contains invalid process IDs')
  }
  if (ready.helperPid === ready.chromiumPid || ready.processGroupId !== ready.chromiumPid) {
    fail('INVALID_READY', 'Ready record contains an invalid process group')
  }
  if (!Number.isFinite(ready.readyAtMs)) fail('INVALID_READY', 'Ready record has no valid timestamp')
  const ageMs = Date.now() - ready.readyAtMs
  if (ageMs > context.readyMaxAgeMs) fail('STALE_READY', 'Helper ready record is stale', { ageMs })
  if (ageMs < -5000) fail('INVALID_READY', 'Helper ready record is too far in the future', { ageMs })
  return ready
}

async function validateReadyProcesses(ready) {
  if (!(await pidAlive(ready.helperPid))) {
    fail('READY_PID_MISMATCH', 'Helper PID from ready record is not alive', { pid: ready.helperPid })
  }
  if (!(await pidAlive(ready.chromiumPid))) {
    fail('READY_PID_MISMATCH', 'Chromium PID from ready record is not alive', { pid: ready.chromiumPid })
  }
}

function validateCleanupRecord(context, record, kind) {
  const invalid = message => fail('UNSAFE_CLEANUP_RECORD', `${message}: ${kind}`, { kind })
  if (!record || typeof record !== 'object' || Array.isArray(record)) invalid('Malformed process record')
  if (record.protocolVersion !== PROTOCOL_VERSION) invalid('Unsupported protocol version')
  if (!safeEqual(record.launchId, context.launchId)) invalid('Launch ID mismatch')
  if (!safeEqual(record.token, context.token)) invalid('Token mismatch')
  if (record.hostPid !== context.hostPid) invalid('Host PID mismatch')
  if (record.chromiumPath !== context.chromiumPath) invalid('Chromium path mismatch')
  if (!positiveInteger(record.helperPid) || !positiveInteger(record.chromiumPid)) invalid('Invalid process IDs')
  if (record.helperPid === record.chromiumPid || record.processGroupId !== record.chromiumPid) invalid('Invalid process group')
  if (kind === 'ready' && record.socketPath !== context.socketPath) invalid('Socket path mismatch')
  const timestamp = kind === 'ready' ? record.readyAtMs : record.spawnedAtMs
  if (!Number.isFinite(timestamp)) invalid('Invalid timestamp')
  return record
}

async function readReadyForWait(context) {
  if (!(await lstat(context.readyPath))) return undefined
  const { parsed } = await readPrivateJson(context.readyPath, 'INVALID_READY')
  return parsed
}

async function readCleanupRecord(context, filePath, kind) {
  if (!(await lstat(filePath))) return { status: 'missing' }
  try {
    const { parsed } = await readPrivateJson(filePath, 'INVALID_PROCESS_RECORD')
    return { status: 'valid', record: validateCleanupRecord(context, parsed, kind) }
  } catch (error) {
    return { status: 'invalid', error }
  }
}

async function validateSocket(context) {
  const stat = await lstat(context.socketPath)
  if (!stat || !stat.isSocket()) fail('UNSAFE_SOCKET', 'Helper socket is missing or is not a socket')
  if (stat.uid !== process.getuid?.()) fail('UNSAFE_SOCKET', 'Helper socket is not owned by the Host user')
  if ((stat.mode & 0o777) !== 0o600) {
    fail('UNSAFE_SOCKET_PERMISSIONS', 'Helper socket must have mode 0600', { mode: stat.mode & 0o777 })
  }
  return stat
}

export async function createLaunch(options = {}) {
  if (process.platform !== 'darwin') fail('UNSUPPORTED_PLATFORM', 'Sandbox launch helper currently supports macOS only')
  const runtimeRoot = await selectRuntimeRoot(options.runtimeRoot)
  await assertRuntimeRoot(runtimeRoot)
  if (runtimeSocketPathTooLong(runtimeRoot)) {
    fail('UNSAFE_RUNTIME_DIRECTORY', 'Runtime socket path exceeds the macOS sockaddr_un limit', { runtimeRoot })
  }
  const helperAppPath = path.resolve(options.helperAppPath ?? await resolveDefaultHelperApp())
  const helperExecutablePath = path.join(helperAppPath, 'Contents', 'MacOS', 'SandboxChromiumHelper')
  await assertDirectory(helperAppPath)
  await assertRegularFile(path.join(helperAppPath, 'Contents', 'Info.plist'))
  const helperPlist = await fs.readFile(path.join(helperAppPath, 'Contents', 'Info.plist'), 'utf8')
  if (!/<key>LSUIElement<\/key>\s*<true\s*\/>/.test(helperPlist)) {
    fail('UNSAFE_HELPER_APP', 'Helper app must declare LSUIElement=true')
  }
  await assertRegularFile(helperExecutablePath, { executable: true })

  const chromiumPath = path.resolve(options.chromiumPath ?? '')
  await assertRegularFile(chromiumPath, { executable: true })
  const chromiumLauncherPath = options.chromiumLauncherPath ? path.resolve(options.chromiumLauncherPath) : undefined
  if (chromiumLauncherPath) await assertRegularFile(chromiumLauncherPath, { executable: true, owner: null })
  const profileDir = path.resolve(options.profileDir ?? '')
  const profileStat = await lstat(profileDir)
  if (!profileStat || !profileStat.isDirectory() || profileStat.isSymbolicLink()) {
    fail('UNSAFE_PROFILE_DIRECTORY', 'Chromium profile must be a real directory, not a symlink', { path: profileDir })
  }
  if (profileStat.uid !== process.getuid?.()) {
    fail('UNSAFE_PROFILE_DIRECTORY', 'Chromium profile is not owned by the Host user', { path: profileDir, uid: profileStat.uid })
  }

  const requestedArgs = options.chromiumArgs ?? []
  assertSafeChromiumArgs(requestedArgs)
  for (const argument of requestedArgs) {
    if (argument === '--headless' || argument.startsWith('--headless=')) {
      fail('UNSAFE_CHROMIUM_ARGUMENT', 'Headless mode is owned by the sandbox launcher', { argument })
    }
    if (argument === '--remote-debugging-pipe' || argument.startsWith('--remote-debugging-pipe=')) {
      fail('UNSAFE_CHROMIUM_ARGUMENT', 'Remote debugging pipe mode is owned by the sandbox launcher', { argument })
    }
    if (argument === '--user-data-dir' || argument.startsWith('--user-data-dir=')) {
      fail('UNSAFE_CHROMIUM_ARGUMENT', 'Profile selection is owned by the sandbox launcher', { argument })
    }
  }
  const chromiumArgs = [
    '--headless=new',
    '--remote-debugging-pipe',
    `--user-data-dir=${profileDir}`,
    ...requestedArgs,
  ]
  assertSafeChromiumArgs(chromiumArgs)

  const runtimeDir = await fs.mkdtemp(path.join(runtimeRoot, 'dsh-ab-launch-'))
  await fs.chmod(runtimeDir, 0o700)
  const context = {
    runtimeRoot,
    runtimeDir,
    socketPath: path.join(runtimeDir, 'helper.sock'),
    readyPath: path.join(runtimeDir, 'ready.json'),
    spawnPath: path.join(runtimeDir, 'spawn.json'),
    configPath: path.join(runtimeDir, 'config.json'),
    logPath: path.join(runtimeDir, 'helper.log'),
    helperAppPath,
    helperExecutablePath,
    launcherAppPath: path.join(runtimeDir, 'Launcher.app'),
    launcherExecutablePath: path.join(runtimeDir, 'Launcher.app', 'Contents', 'MacOS', 'Launcher'),
    launcherPlistPath: path.join(runtimeDir, 'Launcher.app', 'Contents', 'Info.plist'),
    chromiumPath,
    chromiumLauncherPath,
    chromiumCommandHint: path.resolve(options.chromiumCommandHint ?? chromiumPath),
    profileDir,
    chromiumArgs,
    launchId: randomBytes(16).toString('hex'),
    token: randomBytes(32).toString('hex'),
    hostPid: process.pid,
    readyMaxAgeMs: Number.isFinite(options.readyMaxAgeMs) ? options.readyMaxAgeMs : 10_000,
  }
  if (Buffer.byteLength(context.socketPath, 'utf8') >= 100) {
    await fs.rmdir(runtimeDir)
    fail('UNSAFE_RUNTIME_DIRECTORY', 'Runtime socket path exceeds the macOS sockaddr_un limit')
  }
  const config = {
    protocolVersion: PROTOCOL_VERSION,
    configPath: context.configPath,
    helperExecutablePath: context.helperExecutablePath,
    launchId: context.launchId,
    token: context.token,
    hostPid: context.hostPid,
    runtimeDir: context.runtimeDir,
    socketPath: context.socketPath,
    readyPath: context.readyPath,
    spawnPath: context.spawnPath,
    logPath: context.logPath,
    chromiumPath: context.chromiumPath,
    chromiumLauncherPath: context.chromiumLauncherPath,
    chromiumArgs: context.chromiumArgs,
    profileDir: context.profileDir,
    handshakeTimeoutMs: Number.isFinite(options.handshakeTimeoutMs) ? options.handshakeTimeoutMs : 5000,
    acceptTimeoutMs: Number.isFinite(options.acceptTimeoutMs) ? options.acceptTimeoutMs : 10_000,
    launchTimeoutMs: Number.isFinite(options.launchTimeoutMs) ? options.launchTimeoutMs : 10_000,
  }
  context.config = config
  try {
    await writePrivateFile(context.configPath, config)
    await fs.mkdir(path.dirname(context.launcherExecutablePath), { recursive: true, mode: 0o700 })
    await writePrivateFile(context.launcherPlistPath, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>Launcher</string>
  <key>CFBundleIdentifier</key><string>local.dsh.agent-browser.sandbox-helper.${context.launchId}</string>
  <key>CFBundleName</key><string>SandboxChromiumLauncher</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSBackgroundOnly</key><true/>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`)
    await writePrivateFile(context.launcherExecutablePath, `#!/bin/sh
exec ${shellQuote(context.helperExecutablePath)} --config ${shellQuote(context.configPath)}
`)
    await fs.chmod(context.launcherExecutablePath, 0o700)
  } catch (error) {
    await removeRuntimeDirectory(context).catch(() => {})
    throw error
  }
  return context
}

async function stopLaunchChild(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return
  const exited = new Promise(resolve => child.once('exit', resolve))
  try {
    child.kill('SIGKILL')
  } catch {
    // The timeout remains the primary failure even if the process already exited.
  }
  await Promise.race([exited, sleep(1000)])
}

export async function launchHelper(context, { timeoutMs = context.config?.launchTimeoutMs ?? 10_000, spawnProcess = spawn } = {}) {
  await assertDirectory(context.runtimeDir, { mode: 0o700 })
  await assertRegularFile(context.configPath, { mode: 0o600 })
  await assertRegularFile(context.helperExecutablePath, { executable: true })
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    fail('INVALID_LAUNCH_TIMEOUT', 'Launch timeout must be a positive integer')
  }
  let child
  try {
    child = spawnProcess('/usr/bin/open', [
      '-n',
      '-g',
      context.launcherAppPath,
    ], { stdio: 'ignore' })
  } catch (error) {
    throw new SandboxLaunchError('HELPER_LAUNCH_FAILED', `Could not spawn LaunchServices open: ${error.message}`, { cause: error.message })
  }
  try {
    await new Promise((resolve, reject) => {
      let settled = false
      const cleanupListeners = () => {
        child.off('error', onError)
        child.off('exit', onExit)
      }
      const finish = error => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cleanupListeners()
        if (error) reject(error)
        else resolve()
      }
      const onError = error => finish(new SandboxLaunchError('HELPER_LAUNCH_FAILED', `LaunchServices open failed: ${error.message}`, { cause: error.message }))
      const onExit = (code, signal) => {
        if (code === 0) finish()
        else finish(new SandboxLaunchError('HELPER_LAUNCH_FAILED', `LaunchServices open exited with ${code ?? signal ?? 'unknown'}`, { code, signal }))
      }
      const timer = setTimeout(async () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cleanupListeners()
        const error = new SandboxLaunchError('HELPER_LAUNCH_TIMEOUT', `LaunchServices open did not exit within ${timeoutMs}ms`, { timeoutMs })
        try {
          await stopLaunchChild(child)
        } catch (stopError) {
          error.stopError = stopError
        } finally {
          reject(error)
        }
      }, timeoutMs)
      child.once('error', onError)
      child.once('exit', onExit)
    })
  } catch (error) {
    if (error.code === 'HELPER_LAUNCH_TIMEOUT') {
      try {
        await cleanupLaunch(context)
      } catch (cleanupError) {
        error.cleanupError = cleanupError
      }
    }
    throw error
  }
}

export async function waitForReady(context, { timeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ready = await readReadyForWait(context)
    if (ready) {
      validateReady(context, ready)
      await validateReadyProcesses(ready)
      await validateSocket(context)
      return ready
    }
    await sleep(25)
  }
  fail('HELPER_LAUNCH_TIMEOUT', 'Timed out waiting for a valid helper ready record', { runtimeDir: context.runtimeDir })
}

function handshake(socket, context, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    let buffer = Buffer.alloc(0)
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
      if (error) {
        socket.destroy()
        reject(error)
      } else {
        resolve(value)
      }
    }
    const onClose = () => finish(new SandboxLaunchError('HELPER_HANDSHAKE_FAILED', 'Helper closed before handshake completed'))
    const onError = error => finish(new SandboxLaunchError('HELPER_HANDSHAKE_FAILED', `Helper handshake failed: ${error.message}`, { cause: error.message }))
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > HANDSHAKE_MAX_BYTES) {
        finish(new SandboxLaunchError('HELPER_HANDSHAKE_FAILED', 'Helper handshake exceeded the byte budget'))
        return
      }
      const newline = buffer.indexOf(0x0a)
      if (newline < 0) return
      let response
      try {
        response = JSON.parse(buffer.subarray(0, newline).toString('utf8'))
      } catch (error) {
        finish(new SandboxLaunchError('HELPER_HANDSHAKE_FAILED', 'Helper returned invalid handshake JSON', { cause: error.message }))
        return
      }
      if (response?.protocolVersion !== PROTOCOL_VERSION || response?.ok !== true) {
        finish(new SandboxLaunchError('HELPER_HANDSHAKE_FAILED', 'Helper rejected the handshake'))
        return
      }
      const remainder = buffer.subarray(newline + 1)
      socket.pause()
      if (remainder.length > 0) socket.unshift(remainder)
      finish(undefined, socket)
      queueMicrotask(() => socket.resume())
    }
    const timer = setTimeout(() => {
      finish(new SandboxLaunchError('HELPER_HANDSHAKE_TIMEOUT', 'Timed out waiting for helper handshake response'))
    }, timeoutMs)
    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('close', onClose)
    socket.write(`${JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      launchId: context.launchId,
      token: context.token,
      hostPid: context.hostPid,
    })}\n`)
  })
}

export async function connectToHelper(context, ready, { timeoutMs = context.config?.handshakeTimeoutMs ?? 5000 } = {}) {
  await assertDirectory(context.runtimeDir, { mode: 0o700 })
  let record
  try {
    record = await readPrivateJson(context.readyPath, 'INVALID_READY')
  } catch (error) {
    if (error.code === 'UNSAFE_FILE_PERMISSIONS') {
      fail('UNSAFE_READY_PERMISSIONS', 'Helper ready record must have mode 0600', { cause: error.message })
    }
    throw error
  }
  validateReady(context, record.parsed)
  if (ready) validateReady(context, ready)
  await validateReadyProcesses(record.parsed)
  await validateSocket(context)
  const socket = net.createConnection(context.socketPath)
  socket.setNoDelay(true)
  socket.on('error', () => {})
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      socket.destroy()
      reject(new SandboxLaunchError('HELPER_CONNECT_TIMEOUT', 'Timed out connecting to helper socket'))
    }, timeoutMs)
    const onConnect = () => {
      cleanup()
      resolve()
    }
    const onError = error => {
      cleanup()
      reject(new SandboxLaunchError('HELPER_CONNECT_FAILED', `Could not connect to helper socket: ${error.message}`, { cause: error.message }))
    }
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('connect', onConnect)
      socket.off('error', onError)
    }
    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
  return handshake(socket, context, timeoutMs)
}

// Parse `ps -o pgid= -o command= -p PID` output. THIS HAD A REAL BUG: the
// previous regex was /^\s*(\d+)\s+(.*)$/ WITHOUT the multiline flag, and JS
// `$` does not match before a trailing newline (unlike Python) — while real
// /bin/ps output ALWAYS ends lines with '\n'. So on any machine where /bin/ps
// actually runs (CI macOS runners), processInfo returned undefined, the
// terminate phase treated identity as unverifiable-and-refused-to-signal,
// cleanup's final gate saw a still-live pid, and CI got CLEANUP_INCOMPLETE /
// "Host cleanup after helper SIGKILL" timeouts (run 48992440469 tests
// 208/209/213, details helperStopped:false chromiumStopped:false). The
// author's local run was green ONLY because the agent sandbox denies
// /bin/ps (EPERM → unverifiable → kill-anyway path). Take the FIRST physical
// line and anchor against it without depending on `$` semantics.
function psResult(stdout) {
  const line = String(stdout).split('\n', 1)[0]
  const match = line.match(/^\s*(\d+)\s+(.*\S)\s*$/)
  if (!match) return undefined
  return { pgid: Number(match[1]), command: match[2] }
}

// /bin/ps is fork+exec'd; on a contended CI runner the spawn itself can fail
// transiently (EAGAIN when the process table is exhausted under a Chromium
// storm, ENOMEM, or a 2s exec timeout). That is NOT "identity unknown": a
// terminate phase that treats it as unverifiable REFUSES to send SIGTERM, so a
// Chromium that only the Host can reap stays alive forever and cleanup lands
// on CLEANUP_INCOMPLETE (this is the measured mechanism behind CI failures
// "helper SIGKILL is detected…" / "Host disconnect makes helper terminate…"
// with helperStopped:false chromiumStopped:false at ~250-5300ms). Retry
// bounded with a small backoff; EPERM is a real "cannot inspect" answer and
// stays unverifiable without retry. The factory shape exists so the transient
// branch is unit-testable with a flaky exec instead of waiting for CI to
// reproduce it.
export const PROCESS_INFO_ATTEMPTS = 3
export const PROCESS_INFO_RETRY_MS = 60

export function createProcessInfo({ exec = execFileAsync, attempts = PROCESS_INFO_ATTEMPTS, retryMs = PROCESS_INFO_RETRY_MS } = {}) {
  return async function processInfo(pid) {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const { stdout } = await exec('/bin/ps', ['-o', 'pgid=', '-o', 'command=', '-p', String(pid)], { timeout: 2000 })
        return psResult(stdout)
      } catch (error) {
        if (error.code === 'EPERM') return { unverifiable: true }
        if (attempt < attempts) await sleep(retryMs * attempt)
      }
    }
    return undefined
  }
}

const processInfo = createProcessInfo()

async function pidAlive(pid) {
  if (!positiveInteger(pid)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

async function processGroupAlive(pgid) {
  if (!positiveInteger(pgid)) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

async function verifiedProcess(pid, expectedPaths, inspect = processInfo) {
  if (!(await pidAlive(pid))) return undefined
  const info = await inspect(pid)
  if (!info || info.unverifiable) return info
  if (!expectedPaths.some(expectedPath => info.command.includes(expectedPath))) return undefined
  return info
}

// Identity-aware liveness probes for the cleanup final gate. The previous gate
// used bare `pidAlive`/`processGroupAlive` after the terminate phase had
// already declined to act on a process whose identity did not match; under CI
// pid churn a dead helper or Chromium whose pid was recycled to an unrelated
// live process produced false CLEANUP_INCOMPLETE and retained runtime data.
// "Still alive" must mean "still alive AND still ours", not "pid exists".
// When identity cannot be verified (EPERM from process inspection, transient
// ps failure, or leader-gone-with-lingering-members), fail closed: treat as
// ours so runtime data is retained rather than deleted over an unknown process.
async function residentIsOurs(pid, expectedPaths, inspect = processInfo) {
  if (!positiveInteger(pid)) return false
  if (!(await pidAlive(pid))) return false
  const info = await inspect(pid)
  if (!info || info.unverifiable) return true
  return expectedPaths.some(expectedPath => info.command.includes(expectedPath))
}

async function processGroupHasOurs(pgid, expectedPaths, inspect = processInfo) {
  if (!positiveInteger(pgid)) return false
  if (!(await processGroupAlive(pgid))) return false
  if (await pidAlive(pgid)) {
    const info = await inspect(pgid)
    if (!info || info.unverifiable) return true
    // A recycled group leader that is no longer in this group, or whose
    // command does not match, is NOT our Chromium group unless a real member
    // still lingers inside it (covered by the group-alive leader-gone case).
    if (info.pgid !== pgid) return await groupHasMatchingMember(pgid, expectedPaths)
    return expectedPaths.some(expectedPath => info.command.includes(expectedPath))
  }
  // Group leader is gone but the group still has members: they are our
  // Chromium children; fail closed.
  return true
}

async function groupHasMatchingMember(pgid, expectedPaths) {
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-o', 'pid=,pgid=,command=', '-A'], { timeout: 2000 })
    const rows = stdout.split('\n').map(row => row.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/u))
    for (const row of rows) {
      if (!row) continue
      if (Number(row[2]) === pgid && expectedPaths.some(expectedPath => row[3].includes(expectedPath))) return true
    }
    return false
  } catch {
    return true
  }
}

async function terminateProcessGroup(pgid, expectedPaths, graceMs, inspect = processInfo) {
  if (!(await processGroupAlive(pgid))) return true
  if (await pidAlive(pgid)) {
    const info = await inspect(pgid)
    if (!info) return false
    if (!info.unverifiable) {
      if (info.pgid !== pgid || !expectedPaths.some(expectedPath => info.command.includes(expectedPath))) return false
    }
  }
  try {
    process.kill(-pgid, 'SIGTERM')
  } catch (error) {
    if (error.code === 'ESRCH') return true
    return false
  }
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (!(await processGroupAlive(pgid))) return true
    await sleep(25)
  }
  try {
    process.kill(-pgid, 'SIGKILL')
  } catch (error) {
    if (error.code === 'ESRCH') return true
    return false
  }
  const killDeadline = Date.now() + 3000
  while (Date.now() < killDeadline && (await processGroupAlive(pgid))) await sleep(10)
  return !(await processGroupAlive(pgid))
}

async function terminateHelper(context, ready, graceMs, inspect = processInfo) {
  if (!ready?.helperPid) return true
  if (!(await pidAlive(ready.helperPid))) return true
  const info = await verifiedProcess(ready.helperPid, [context.helperExecutablePath], inspect)
  if (!info) return false
  try {
    process.kill(ready.helperPid, 'SIGTERM')
  } catch (error) {
    if (error.code === 'ESRCH') return true
    return false
  }
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline && (await pidAlive(ready.helperPid))) await sleep(25)
  if (await pidAlive(ready.helperPid)) {
    // Same authority as the SIGTERM decision above: an injected inspector must
    // not be silently replaced by the ambient /bin/ps probe for the escalation.
    const current = await verifiedProcess(ready.helperPid, [context.helperExecutablePath], inspect)
    if (!current) return false
    try {
      process.kill(ready.helperPid, 'SIGKILL')
    } catch (error) {
      if (error.code === 'ESRCH') return true
      return false
    }
  }
  const killDeadline = Date.now() + 3000
  while (Date.now() < killDeadline && (await pidAlive(ready.helperPid))) await sleep(10)
  return !(await pidAlive(ready.helperPid))
}

/**
 * Snapshot, synchronously, what the launch looked like at the instant its pipe
 * died — the helper's own stage log plus the process identity it recorded.
 *
 * Why synchronous and why called before cleanup: `helper.log` is the only record
 * of how far the helper got ("helper starting", "Chromium spawned pid=", "helper
 * rejected or timed out before Host handshake", an execv failure reason), and
 * dispose() -> cleanupLaunch() -> removeRuntimeDirectory() deletes the directory
 * that holds it. An async read started after that deletion returns nothing, which
 * is why the CI failure surfaced as `details: {}`.
 *
 * Never throws: a diagnostic path that can fail is a diagnostic path that will
 * swallow the real error.
 */
export function readLaunchDiagnosticsSync(context, { ready = null, maxBytes = 8192 } = {}) {
  const diagnostics = {
    runtimeDir: context?.runtimeDir ?? null,
    logPath: context?.logPath ?? null,
    helperPid: ready?.helperPid ?? null,
    chromiumPid: ready?.chromiumPid ?? null,
    logSeen: false,
    logBytes: 0,
    logTail: null,
    readySeen: false,
    spawnSeen: false,
    helperAlive: null,
    chromiumAlive: null,
    error: null,
  }
  const probe = pid => {
    if (!Number.isInteger(pid) || pid <= 0) return null
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      // EPERM means the pid exists but belongs to somebody else: still alive.
      return error.code === 'EPERM'
    }
  }
  try {
    if (diagnostics.logPath) {
      // A missing helper.log is ABSENCE, not a diagnostic failure: the caller is
      // already carrying the real error and must keep it.
      try {
        const body = fsSync.readFileSync(diagnostics.logPath, 'utf8')
        diagnostics.logSeen = true
        diagnostics.logBytes = Buffer.byteLength(body, 'utf8')
        diagnostics.logTail = diagnostics.logBytes > maxBytes ? body.slice(-maxBytes) : body
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error
        diagnostics.logSeen = false
        diagnostics.logError = error.code
      }
    }
    for (const [key, fileKey] of [['readySeen', 'readyPath'], ['spawnSeen', 'spawnPath']]) {
      const file = context?.[fileKey]
      if (!file) continue
      try {
        fsSync.accessSync(file, fsSync.constants.R_OK)
        diagnostics[key] = true
      } catch {
        diagnostics[key] = false
      }
    }
    if (diagnostics.helperPid == null && diagnostics.readySeen) {
      try {
        diagnostics.helperPid = JSON.parse(fsSync.readFileSync(context.readyPath, 'utf8')).helperPid ?? null
      } catch { /* keep null: partial evidence is still evidence */ }
    }
    diagnostics.helperAlive = probe(diagnostics.helperPid)
    diagnostics.chromiumAlive = probe(diagnostics.chromiumPid)
  } catch (error) {
    diagnostics.error = `${error.code ?? error.name ?? 'Error'}: ${error.message}`
  }
  return diagnostics
}

async function removeRuntimeDirectory(context) {
  const runtimeDir = path.resolve(context.runtimeDir)
  const parent = path.dirname(runtimeDir)
  if (parent !== path.resolve(context.runtimeRoot) || !path.basename(runtimeDir).startsWith('dsh-ab-launch-')) {
    fail('UNSAFE_RUNTIME_DIRECTORY', 'Refusing to clean a runtime directory outside the allocated prefix', { runtimeDir })
  }
  let stat
  try {
    stat = await fs.lstat(runtimeDir)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) {
    fail('UNSAFE_RUNTIME_DIRECTORY', 'Refusing to clean an unsafe runtime directory', { runtimeDir })
  }
  for (const filePath of [
    context.socketPath,
    context.readyPath,
    context.spawnPath,
    context.logPath,
    context.configPath,
    context.launcherExecutablePath,
    context.launcherPlistPath,
  ]) {
    try {
      await fs.unlink(filePath)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  for (const dirPath of [
    path.dirname(context.launcherExecutablePath),
    path.dirname(context.launcherPlistPath),
    context.launcherAppPath,
  ]) {
    try {
      await fs.rmdir(dirPath)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  await fs.rmdir(runtimeDir)
}

export async function cleanupLaunch(context, ready, { helperGraceMs = 1200, chromiumGraceMs = 3000, inspectProcess = processInfo } = {}) {
  if (!context) return
  let record
  if (ready) {
    record = validateCleanupRecord(context, ready, 'ready')
  } else {
    const readyState = await readCleanupRecord(context, context.readyPath, 'ready')
    const spawnState = await readCleanupRecord(context, context.spawnPath, 'spawn')
    if (readyState.status === 'valid') record = readyState.record
    else if (spawnState.status === 'valid') record = spawnState.record
    else if (readyState.status === 'invalid' || spawnState.status === 'invalid') {
      fail('UNSAFE_CLEANUP_RECORD', 'Refusing to delete runtime data while process records are invalid', {
        ready: readyState.status,
        spawn: spawnState.status,
      })
    }
  }
  if (record) {
    const helperStopped = await terminateHelper(context, record, helperGraceMs, inspectProcess)
    const chromiumStopped = await terminateProcessGroup(
      record.chromiumPid,
      [context.chromiumPath, context.chromiumCommandHint].filter(Boolean),
      chromiumGraceMs,
      inspectProcess,
    )
    const helperAlive = await residentIsOurs(record.helperPid, [context.helperExecutablePath], inspectProcess)
    const chromiumAlive = await processGroupHasOurs(record.chromiumPid, [context.chromiumPath, context.chromiumCommandHint].filter(Boolean), inspectProcess)
    if (helperAlive || chromiumAlive) {
      fail('CLEANUP_INCOMPLETE', 'Helper or Chromium process is still alive; runtime data was retained', {
        helperPid: record.helperPid,
        chromiumPid: record.chromiumPid,
        helperStopped,
        chromiumStopped,
        helperAlive,
        chromiumAlive,
      })
    }
  }
  await removeRuntimeDirectory(context)
}

function makeLaunch(context, ready, socket) {
  let disposed = false
  let disposePromise
  let disposeError
  // First writer wins, and it happens strictly before dispose() removes the
  // runtime directory: the close listener installed below is registered before
  // CdpPipeClient attaches its own, so this is the last moment the helper's
  // stage log is guaranteed to still exist.
  let startupDiagnostics
  const snapshotStartupDiagnostics = () => {
    if (startupDiagnostics) return startupDiagnostics
    startupDiagnostics = readLaunchDiagnosticsSync(context, { ready })
    return startupDiagnostics
  }
  const dispose = () => {
    if (disposePromise) return disposePromise
    disposed = true
    socket.destroy()
    disposePromise = cleanupLaunch(context, ready)
    return disposePromise
  }
  socket.once('close', () => { snapshotStartupDiagnostics(); dispose().catch(error => { disposeError = error }) })
  socket.once('error', () => { snapshotStartupDiagnostics(); dispose().catch(error => { disposeError = error }) })
  return {
    context,
    ready,
    socket,
    get disposed() { return disposed },
    get disposeError() { return disposeError },
    // undefined until the pipe dies: a healthy launch must not look "diagnosed".
    get startupDiagnostics() { return startupDiagnostics },
    snapshotStartupDiagnostics,
    dispose,
    close: dispose,
  }
}

export async function launchSandboxChromium(options = {}) {
  const context = await createLaunch(options)
  let ready
  try {
    await launchHelper(context)
    ready = await waitForReady(context, { timeoutMs: options.launchTimeoutMs ?? 10_000 })
    const socket = await connectToHelper(context, ready, { timeoutMs: options.handshakeTimeoutMs ?? 5000 })
    return makeLaunch(context, ready, socket)
  } catch (error) {
    // A start-up failure (HELPER_LAUNCH_TIMEOUT, HELPER_HANDSHAKE_*, CONNECT_*)
    // is about to delete the runtime directory it just created. Take the stage
    // log first, so the caller reports WHY the helper never answered instead of a
    // bare timeout code.
    if (error && !error.startupDiagnostics) {
      error.startupDiagnostics = readLaunchDiagnosticsSync(context, { ready })
    }
    try {
      await cleanupLaunch(context, ready)
    } catch (cleanupError) {
      error.cleanupError = cleanupError
    }
    throw error
  }
}
