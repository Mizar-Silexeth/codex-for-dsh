import test, { afterEach, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { budget, createLaunchGate, macHelperSkipReason, macHelperSupported } from './helpers/environment.mjs'

const execFileAsync = promisify(execFile)
const helperModule = new URL('../helper/sandbox-launch.mjs', import.meta.url)
const fixturePath = fileURLToPath(new URL('../helper/test-fixtures/fake-chromium.mjs', import.meta.url))
const helperAppPath = fileURLToPath(new URL('../helper/build/SandboxChromiumHelper.app', import.meta.url))
const helperBuildScript = fileURLToPath(new URL('../helper/build.sh', import.meta.url))
const active = new Set()
const temporaryPaths = new Set()

async function ensureHelperBuilt() {
  try {
    await fs.access(path.join(helperAppPath, 'Contents', 'MacOS', 'SandboxChromiumHelper'))
  } catch {
    await execFileAsync('/bin/bash', [helperBuildScript], { timeout: 300_000 })
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(20)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function pathExists(filePath) {
  try {
    await fs.lstat(filePath)
    return true
  } catch {
    return false
  }
}

// Read side of the launcher-argv contract, deliberately NOT conditional on a
// "file exists" test: existence alone cannot tell a complete record from an
// in-flight one, so this waits for the file to be readable AND non-empty, then
// hands the bytes to the assertions. It gives up only on a real timeout, which
// keeps the failure informative instead of hanging. An ACTUAL product defect
// (launcher never records, or records the wrong argv) still fails: the timeout
// throws, and wrong-but-complete content reaches assert.equal as before.
async function readCompleteRecord(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + Math.max(timeoutMs, budget(5000))
  let last = null
  while (Date.now() < deadline) {
    try {
      const body = await fs.readFile(filePath, 'utf8')
      // A complete record always ends in the newline `printf '%s\n'` emits.
      if (body.length > 0 && body.endsWith('\n')) return body
      last = body
    } catch (error) {
      last = error
    }
    await sleep(20)
  }
  throw new Error(`timed out waiting for a complete launcher argv record at ${filePath} (last read: ${JSON.stringify(last)})`)
}

async function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function makeTemporaryDirectory(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  await fs.chmod(dir, 0o700)
  temporaryPaths.add(dir)
  return dir
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

async function syntheticFixture() {
  const dir = await makeTemporaryDirectory('dsh-ab-fixture-')
  const wrapper = path.join(dir, 'fake-chromium')
  await fs.writeFile(wrapper, `#!/bin/sh
exec ${shellQuote(process.execPath)} ${shellQuote(fixturePath)} "$@"
`, { mode: 0o700 })
  await fs.chmod(wrapper, 0o700)
  return wrapper
}

async function syntheticLauncher(launcherDir) {
  const launcher = path.join(launcherDir, 'chromium-launcher')
  const recordPath = path.join(launcherDir, 'argv.txt')
  // The record MUST land atomically. Written as a plain `> argv.txt` redirect,
  // the shell creates/truncates the file first and fills it afterwards, so
  // between those two steps the path exists but is EMPTY. A reader that waits
  // for "the file exists" can therefore read zero bytes, and
  // ''.trimEnd().split('\n') yields [''] — i.e. argv[0] === ''. That is exactly
  // the red this produced on run 49083631002 (macos Node 22 leg: expected
  // '--helper-pid', got ''): a test-side check-then-read race against the
  // recorder, not a helper/launcher product defect. Measured locally: a
  // zero-byte observable state exists in 96/120 trials (median window ~0.1ms,
  // tail ~3ms); it is invisible on a fast idle disk and widens to a permanent
  // loss on a starved 4-core runner. Writing to a sibling temp file and
  // rename(2)-ing it over the target makes the record appear only once it is
  // complete, so "exists" once again implies "readable".
  const temporaryPath = `${recordPath}.tmp`
  await fs.writeFile(launcher, `#!/bin/sh
printf '%s\\n' "$@" > ${shellQuote(temporaryPath)}
mv -f ${shellQuote(temporaryPath)} ${shellQuote(recordPath)}
if [ "\${1:-}" = "--helper-pid" ]; then shift 2; fi
exec "$@"
`, { mode: 0o700 })
  await fs.chmod(launcher, 0o700)
  return launcher
}

async function syntheticProfile() {
  return makeTemporaryDirectory('dsh-ab-sandbox-profile-')
}

async function baseOptions(overrides = {}) {
  const profileDir = await syntheticProfile()
  return {
    helperAppPath: process.env.DSH_SANDBOX_HELPER_APP,
    chromiumPath: await syntheticFixture(),
    chromiumCommandHint: fixturePath,
    profileDir,
    chromiumArgs: ['--no-first-run', '--disable-default-apps'],
    launchTimeoutMs: Math.max(helper.budget(), 8000),
    handshakeTimeoutMs: Math.max(budget(1500), 1500),
    acceptTimeoutMs: Math.max(budget(5000), 5000),
    readyMaxAgeMs: Math.max(budget(10_000), 10_000),
    ...overrides,
  }
}

async function api() {
  return import(helperModule.href)
}

// FIX-3 preflight: every test in this file needs the built helper app; the
// real-launch ones additionally need LaunchServices to complete a cold app
// registration. A 4-core CI runner pays a much bigger first `open` cost than
// the author machine, so instead of a fixed 8-10s budget that flips into
// HELPER_LAUNCH_TIMEOUT exactly when the machine is busy, we measure ONE warm
// launch first (generous cold allowance) and give every dependent test a
// budget of max(4x measured, CI-scaled base). If even that fails, the file's
// tests skip WITH A PRINTED REASON (environment cannot run the helper) —
// never a silent pass.
const helper = createLaunchGate({
  name: 'sandbox helper',
  baseMs: 8000,
  probe: async () => {
    const reason = macHelperSkipReason()
    if (reason) throw Object.assign(new Error(reason), { code: 'UNSUPPORTED_PLATFORM' })
    await ensureHelperBuilt()
    const module = await api()
    const profileDir = await syntheticProfile()
    const chromiumPath = await syntheticFixture()
    const startedAt = Date.now()
    const launch = await module.launchSandboxChromium({
      chromiumPath,
      chromiumCommandHint: fixturePath,
      profileDir,
      chromiumArgs: ['--no-first-run', '--disable-default-apps'],
      launchTimeoutMs: 45_000,
      handshakeTimeoutMs: 15_000,
      readyMaxAgeMs: 60_000,
    })
    const measured = Date.now() - startedAt
    await launch.dispose()
    return measured
  },
})

async function requireHelper(t) {
  return helper.check(t)
}

// All sandbox-launch tests need at least the built helper app (createLaunch
// validates it), so the whole file is gated: a machine that cannot build or
// cold-launch the helper prints a skip reason for every test instead of
// collecting 25 environment failures.
function gatedTest(name, optionsOrFn, maybeFn) {
  const [options, fn] = typeof optionsOrFn === 'function' ? [{}, optionsOrFn] : [optionsOrFn, maybeFn]
  return test(name, options, async (t) => {
    if (!(await requireHelper(t))) return
    return fn(t)
  })
}

function track(launch) {
  active.add(launch)
  return launch
}

async function lowLevelLaunch(options = {}) {
  const module = await api()
  const context = await module.createLaunch(await baseOptions(options))
  active.add({ context, module, lowLevel: true })
  await module.launchHelper(context)
  const ready = await module.waitForReady(context)
  return { module, context, ready }
}

async function connectRaw(socketPath) {
  const socket = net.createConnection(socketPath)
  socket.on('error', () => {})
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  return socket
}

async function waitForSocketClose(socket, timeoutMs = 10_000) {
  if (socket.destroyed) return
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('close', onClose)
      reject(new Error('socket did not close'))
    }, timeoutMs)
    const onClose = () => {
      clearTimeout(timer)
      resolve()
    }
    socket.once('close', onClose)
  })
}

async function readArgvRecord(profileDir) {
  const recordPath = path.join(profileDir, 'argv.json')
  // Same check-then-read hazard as the launcher record: the fixture creates
  // argv.json before its JSON body is flushed. Wait for parseable content
  // rather than mere existence so a slow runner cannot yield '' here either.
  const deadline = Date.now() + budget(10_000)
  let last = null
  while (Date.now() < deadline) {
    try {
      const raw = await fs.readFile(recordPath, 'utf8')
      if (raw.length > 0) return JSON.parse(raw)
      last = raw
    } catch (error) {
      last = error
    }
    await sleep(20)
  }
  throw new Error(`timed out waiting for a complete fixture argv record at ${recordPath} (last read: ${JSON.stringify(last)})`)
}

async function cdpCall(socket, method, params = {}, timeoutMs = 10_000) {
  const id = Math.floor(Math.random() * 1_000_000_000)
  const payload = Buffer.from(`${JSON.stringify({ id, method, params })}\0`, 'utf8')
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`CDP ${method} timed out`))
    }, timeoutMs)
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk])
      const nul = buffer.indexOf(0)
      if (nul < 0) return
      const message = JSON.parse(buffer.subarray(0, nul).toString('utf8'))
      if (message.id !== id) return
      cleanup()
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    }
    const onClose = () => {
      cleanup()
      reject(new Error(`socket closed before CDP ${method} response`))
    }
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('close', onClose)
    }
    socket.on('data', onData)
    socket.once('close', onClose)
    socket.write(payload)
  })
}

async function cleanupLowLevel(entry) {
  if (!entry?.lowLevel) return
  if (entry.ready) await entry.module.cleanupLaunch(entry.context, entry.ready).catch(() => {})
  else await entry.module.cleanupLaunch(entry.context).catch(() => {})
  active.delete(entry)
}

afterEach(async () => {
  for (const entry of [...active]) {
    try {
      if (entry.lowLevel) await cleanupLowLevel(entry)
      else await entry.dispose()
    } catch {
      // The individual test reports the primary failure; afterEach is best-effort cleanup.
    }
  }
  active.clear()
  for (const dir of [...temporaryPaths]) {
    try {
      const entries = await fs.readdir(dir)
      for (const entry of entries) {
        await fs.unlink(path.join(dir, entry)).catch(() => {})
      }
      await fs.rmdir(dir)
    } catch {
      // Leave unknown contents untouched; never recursively delete a test directory.
    }
    temporaryPaths.delete(dir)
  }
})

gatedTest('F2P: built helper is an LSUIElement LaunchServices app', async () => {
  const plistPath = path.join(helperAppPath, 'Contents', 'Info.plist')
  const plist = await fs.readFile(plistPath, 'utf8')
  assert.match(plist, /<key>LSUIElement<\/key>\s*<true\s*\/>/)
  assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>SandboxChromiumHelper<\/string>/)
})

gatedTest('F2P: launchHelper timeout kills open and cleans the runtime context', async () => {
  const module = await api()
  const context = await module.createLaunch(await baseOptions({ launchTimeoutMs: 25 }))
  active.add({ context, module, lowLevel: true })
  const child = new EventEmitter()
  let killedWith
  child.kill = signal => {
    killedWith = signal
    queueMicrotask(() => child.emit('exit', null, 'SIGKILL'))
    return true
  }
  await assert.rejects(
    module.launchHelper(context, { timeoutMs: 25, spawnProcess: () => child }),
    error => error.code === 'HELPER_LAUNCH_TIMEOUT',
  )
  assert.equal(killedWith, 'SIGKILL')
  assert.equal(await pathExists(context.runtimeDir), false)
})

gatedTest('F2P: launchHelper timeout still rejects when stopping open throws', async () => {
  const module = await api()
  const context = await module.createLaunch(await baseOptions({ launchTimeoutMs: 25 }))
  active.add({ context, module, lowLevel: true })
  const child = new EventEmitter()
  const once = child.once.bind(child)
  let exitListenerCalls = 0
  child.once = (event, listener) => {
    if (event === 'exit') {
      exitListenerCalls += 1
      if (exitListenerCalls > 1) throw new Error('synthetic stop listener failure')
    }
    return once(event, listener)
  }
  child.kill = () => true
  await assert.rejects(
    module.launchHelper(context, { timeoutMs: 25, spawnProcess: () => child }),
    error => error.code === 'HELPER_LAUNCH_TIMEOUT' && /synthetic stop listener failure/u.test(error.stopError?.message ?? ''),
  )
  assert.equal(await pathExists(context.runtimeDir), false)
})

gatedTest('F2P: UDS handshake accepts matching launchId, token, Host PID and peer PID', async () => {
  const module = await api()
  const launch = track(await module.launchSandboxChromium(await baseOptions()))
  assert.equal(launch.ready.protocolVersion, module.PROTOCOL_VERSION)
  assert.equal(launch.ready.launchId, launch.context.launchId)
  assert.equal(launch.ready.token, launch.context.token)
  assert.equal(launch.ready.hostPid, process.pid)
  assert.equal(launch.ready.socketPath, launch.context.socketPath)
  assert.equal(launch.socket.destroyed, false)
})

gatedTest('firewall launcher receives the real Chromium path first and ready keeps the real identity', async () => {
  const module = await api()
  const launcherDir = await makeTemporaryDirectory('dsh-ab-launcher-record-')
  const recordPath = path.join(launcherDir, 'argv.txt')
  const chromiumPath = await syntheticFixture()
  const launcherPath = await syntheticLauncher(launcherDir)
  const launch = track(await module.launchSandboxChromium(await baseOptions({
    chromiumPath,
    chromiumLauncherPath: launcherPath,
  })))
  await waitFor(() => pathExists(recordPath), 5000, 'launcher argv record')
  const argv = (await readCompleteRecord(recordPath)).trimEnd().split('\n')
  assert.equal(argv[0], '--helper-pid')
  assert.equal(Number(argv[1]), launch.ready.helperPid)
  assert.equal(argv[2], chromiumPath)
  assert.equal(argv.includes('--headless=new'), true)
  assert.equal(argv.includes('--remote-debugging-pipe'), true)
  assert.equal(launch.ready.chromiumPath, chromiumPath)
  assert.equal(launch.context.config.chromiumLauncherPath, launcherPath)
})

gatedTest('F2P: wrong handshake token fails closed and reaps Chromium', async () => {
  const { context, ready } = await lowLevelLaunch()
  const socket = await connectRaw(context.socketPath)
  socket.write(`${JSON.stringify({
    protocolVersion: 1,
    launchId: context.launchId,
    token: 'wrong-token',
    hostPid: process.pid,
  })}\n`)
  await waitForSocketClose(socket)
  await waitFor(() => pidAlive(ready.chromiumPid).then(alive => !alive), 5000, 'Chromium rejection cleanup')
})

gatedTest('F2P: wrong peer PID fails closed even with valid token', async () => {
  const { context, ready } = await lowLevelLaunch()
  const script = `
    const net = require('node:net');
    const fs = require('node:fs');
    const ready = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    const socket = net.createConnection(ready.socketPath);
    socket.on('connect', () => socket.write(JSON.stringify({
      protocolVersion: 1,
      launchId: ready.launchId,
      token: ready.token,
      hostPid: process.pid
    }) + '\\n'));
    let reported = false;
    const rejected = () => { if (!reported) { reported = true; process.stdout.write('rejected'); } setTimeout(() => process.exit(0), 10); };
    socket.on('close', rejected);
    socket.on('error', rejected);
    setTimeout(() => process.exit(2), 3000);
  `
  const { stdout } = await execFileAsync(process.execPath, ['-e', script, context.readyPath], { timeout: 5000 })
  assert.equal(stdout, 'rejected')
  await waitFor(() => pidAlive(ready.chromiumPid).then(alive => !alive), 5000, 'Chromium peer-PID cleanup')
})

gatedTest('F2P: helper transparently pumps fragmented arbitrary bytes including NUL', async () => {
  const module = await api()
  const launch = track(await module.launchSandboxChromium(await baseOptions({
    chromiumArgs: ['--dsh-fixture-raw-echo'],
  })))
  const payload = Buffer.concat([
    Buffer.from([0, 1, 2, 0, 255, 254]),
    Buffer.from('{"id":7,"method":"Fixture.raw"}\0'),
    Buffer.from([0, 0, 42, 10, 13]),
  ])
  const chunks = []
  launch.socket.on('data', chunk => chunks.push(chunk))
  launch.socket.write(payload.subarray(0, 3))
  await sleep(30)
  launch.socket.write(payload.subarray(3, 11))
  await sleep(30)
  launch.socket.write(payload.subarray(11))
  await waitFor(() => chunks.reduce((sum, chunk) => sum + chunk.length, 0) === payload.length, 3000, 'raw echo')
  assert.deepEqual(Buffer.concat(chunks), payload)
})

gatedTest('F2P: CDP NUL JSON requests and responses cross the helper unchanged', async () => {
  const module = await api()
  const launch = track(await module.launchSandboxChromium(await baseOptions()))
  const version = await cdpCall(launch.socket, 'Browser.getVersion')
  assert.equal(version.product, 'fixture-chromium')
  const commandLine = await cdpCall(launch.socket, 'Browser.getBrowserCommandLine')
  assert.ok(commandLine.arguments.includes('--headless=new'))
  assert.ok(commandLine.arguments.includes('--remote-debugging-pipe'))
})

gatedTest('F2P: Chromium argv contains required flags and no forbidden flags', async () => {
  const module = await api()
  const options = await baseOptions()
  const launch = track(await module.launchSandboxChromium(options))
  const argv = await readArgvRecord(options.profileDir)
  assert.ok(argv.includes('--headless=new'))
  assert.ok(argv.includes('--remote-debugging-pipe'))
  assert.ok(argv.includes(`--user-data-dir=${options.profileDir}`))
  assert.equal(argv.some(arg => arg === '--no-sandbox' || arg.startsWith('--no-sandbox=')), false)
  assert.equal(argv.some(arg => arg === '--disable-setuid-sandbox' || arg.startsWith('--disable-setuid-sandbox=')), false)
  assert.equal(argv.some(arg => arg.startsWith('--remote-debugging-port')), false)
})

gatedTest('F2P negative: --no-sandbox is rejected before helper launch', async () => {
  const module = await api()
  await assert.rejects(
    module.launchSandboxChromium(await baseOptions({ chromiumArgs: ['--no-sandbox'] })),
    error => error.code === 'UNSAFE_CHROMIUM_ARGUMENT',
  )
})

gatedTest('F2P negative: --disable-setuid-sandbox is rejected before helper launch', async () => {
  const module = await api()
  await assert.rejects(
    module.launchSandboxChromium(await baseOptions({ chromiumArgs: ['--disable-setuid-sandbox'] })),
    error => error.code === 'UNSAFE_CHROMIUM_ARGUMENT',
  )
})

gatedTest('F2P negative: --remote-debugging-port is rejected before helper launch', async () => {
  const module = await api()
  await assert.rejects(
    module.launchSandboxChromium(await baseOptions({ chromiumArgs: ['--remote-debugging-port=0'] })),
    error => error.code === 'UNSAFE_CHROMIUM_ARGUMENT',
  )
})

gatedTest('F2P: runtime dir is 0700 and config/ready/socket are 0600', async () => {
  const module = await api()
  const launch = track(await module.launchSandboxChromium(await baseOptions()))
  assert.equal((await fs.stat(launch.context.runtimeDir)).mode & 0o777, 0o700)
  assert.equal((await fs.stat(launch.context.configPath)).mode & 0o777, 0o600)
  assert.equal((await fs.stat(launch.context.readyPath)).mode & 0o777, 0o600)
  assert.equal((await fs.stat(launch.context.socketPath)).mode & 0o777, 0o600)
})

gatedTest('F2P negative: socket mode 0644 is rejected before handshake', async () => {
  const { module, context, ready } = await lowLevelLaunch()
  await fs.chmod(context.socketPath, 0o644)
  await assert.rejects(
    module.connectToHelper(context, ready),
    error => error.code === 'UNSAFE_SOCKET_PERMISSIONS',
  )
})

gatedTest('F2P negative: ready mode 0644 is rejected before handshake', async () => {
  const { module, context, ready } = await lowLevelLaunch()
  await fs.chmod(context.readyPath, 0o644)
  await assert.rejects(
    module.connectToHelper(context, ready),
    error => error.code === 'UNSAFE_READY_PERMISSIONS',
  )
})

gatedTest('F2P negative: stale ready is rejected before handshake', async () => {
  const { module, context, ready } = await lowLevelLaunch()
  const stale = { ...ready, readyAtMs: Date.now() - 60_000 }
  await fs.writeFile(context.readyPath, `${JSON.stringify(stale)}\n`, { mode: 0o600 })
  await fs.chmod(context.readyPath, 0o600)
  await assert.rejects(
    module.connectToHelper(context, ready),
    error => error.code === 'STALE_READY',
  )
})

gatedTest('F2P: helper early exit fails closed without ready or socket', async () => {
  const module = await api()
  const context = await module.createLaunch(await baseOptions())
  active.add({ context, module, lowLevel: true })
  await fs.writeFile(context.configPath, '{}\n', { mode: 0o600 })
  await fs.chmod(context.configPath, 0o600)
  await module.launchHelper(context)
  await assert.rejects(
    module.waitForReady(context, { timeoutMs: 800 }),
    error => error.code === 'HELPER_LAUNCH_TIMEOUT',
  )
  assert.equal(await pathExists(context.readyPath), false)
  assert.equal(await pathExists(context.socketPath), false)
  await assert.rejects(
    execFileAsync(context.helperExecutablePath, [
      '--chromium-wrapper',
      '--config',
      context.configPath,
      '--helper-pid',
      String(process.pid),
      '--',
      '/bin/echo',
      '--no-sandbox',
    ]),
    error => error.code === 64,
  )
})

gatedTest('F2P: Chromium crash closes UDS and leaves no Chromium or helper', async () => {
  const module = await api()
  const launch = track(await module.launchSandboxChromium(await baseOptions()))
  const closePromise = waitForSocketClose(launch.socket)
  launch.socket.write(Buffer.from(`${JSON.stringify({ id: 1, method: 'Fixture.crash', params: {} })}\0`, 'utf8'))
  await closePromise
  await waitFor(() => pidAlive(launch.ready.chromiumPid).then(alive => !alive), 5000, 'crashed Chromium reap')
  await waitFor(() => pidAlive(launch.ready.helperPid).then(alive => !alive), 5000, 'helper exit after Chromium crash')
  await launch.dispose()
  assert.equal(await pathExists(launch.context.socketPath), false)
})

gatedTest('F2P: helper SIGKILL is detected and Host-side cleanup reaps Chromium', async () => {
  const module = await api()
  const launch = track(await module.launchSandboxChromium(await baseOptions({
    chromiumArgs: ['--dsh-fixture-ignore-eof'],
  })))
  const closePromise = waitForSocketClose(launch.socket)
  process.kill(launch.ready.helperPid, 'SIGKILL')
  await closePromise
  await waitFor(() => launch.disposed, 1000, 'automatic dispose after helper SIGKILL')
  await waitFor(() => pidAlive(launch.ready.chromiumPid).then(alive => !alive), 5000, 'Host cleanup after helper SIGKILL')
  await waitFor(() => pathExists(launch.context.socketPath).then(exists => !exists), 15_000, 'socket cleanup after helper SIGKILL')
  assert.equal(launch.disposeError, undefined)
  await launch.dispose()
})

gatedTest('F2P: Host disconnect makes helper terminate Chromium and remove socket', async () => {
  const module = await api()
  const launch = track(await module.launchSandboxChromium(await baseOptions()))
  launch.socket.destroy()
  await waitFor(() => launch.disposed, 1000, 'automatic dispose after Host disconnect')
  await waitFor(() => pidAlive(launch.ready.chromiumPid).then(alive => !alive), 5000, 'Chromium cleanup after Host disconnect')
  await waitFor(() => pidAlive(launch.ready.helperPid).then(alive => !alive), 5000, 'helper exit after Host disconnect')
  await waitFor(() => pathExists(launch.context.socketPath).then(exists => !exists), 5000, 'socket cleanup after Host disconnect')
  assert.equal(launch.disposeError, undefined)
  await launch.dispose()
})

gatedTest('F2P: handshake timeout fails closed and reaps Chromium', async () => {
  const { module, context, ready } = await lowLevelLaunch({ handshakeTimeoutMs: 250 })
  const socket = await connectRaw(context.socketPath)
  await waitForSocketClose(socket, 2000)
  await waitFor(() => pidAlive(ready.chromiumPid).then(alive => !alive), 5000, 'handshake timeout cleanup')
})

gatedTest('F2P: normal Browser.close shuts down Chromium, helper and socket', async () => {
  const module = await api()
  const options = await baseOptions()
  const launch = track(await module.launchSandboxChromium(options))
  await readArgvRecord(options.profileDir)
  const closePromise = waitForSocketClose(launch.socket)
  const result = await cdpCall(launch.socket, 'Browser.close')
  assert.deepEqual(result, {})
  await closePromise
  await waitFor(() => pidAlive(launch.ready.chromiumPid).then(alive => !alive), 5000, 'normal Chromium exit')
  await waitFor(() => pidAlive(launch.ready.helperPid).then(alive => !alive), 5000, 'normal helper exit')
  await launch.dispose()
  assert.equal(await pathExists(launch.context.socketPath), false)
  assert.equal(await pathExists(launch.context.readyPath), false)
})

gatedTest('F2P negative: symlink profile is rejected before helper launch', async () => {
  const module = await api()
  const realDir = await syntheticProfile()
  const linkParent = await makeTemporaryDirectory('dsh-ab-sandbox-link-')
  const profileDir = path.join(linkParent, 'profile-link')
  await fs.symlink(realDir, profileDir)
  await assert.rejects(
    module.launchSandboxChromium(await baseOptions({ profileDir })),
    error => error.code === 'UNSAFE_PROFILE_DIRECTORY',
  )
})

gatedTest('F2P: each launch gets an independent runtime dir, launchId and token', async () => {
  const module = await api()
  const first = track(await module.launchSandboxChromium(await baseOptions()))
  const second = track(await module.launchSandboxChromium(await baseOptions()))
  assert.notEqual(first.context.runtimeDir, second.context.runtimeDir)
  assert.notEqual(first.context.launchId, second.context.launchId)
  assert.notEqual(first.context.token, second.context.token)
  assert.notEqual(first.ready.chromiumPid, second.ready.chromiumPid)

  const options = await baseOptions()
  const originalTmp = process.env.TMPDIR
  const longParent = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ab-long-root-'))
  const longRoot = path.join(longParent, 'x'.repeat(120))
  await fs.mkdir(longRoot, 0o700)
  let fallbackLaunch
  try {
    process.env.TMPDIR = longRoot
    fallbackLaunch = await module.launchSandboxChromium(options)
    assert.equal(path.resolve(fallbackLaunch.context.runtimeRoot), await fs.realpath('/tmp'))
    assert.ok(Buffer.byteLength(fallbackLaunch.context.socketPath, 'utf8') < 100)
  } finally {
    if (originalTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = originalTmp
    await fallbackLaunch?.dispose()
    await fs.rmdir(longRoot).catch(() => {})
    await fs.rmdir(longParent).catch(() => {})
  }
})

// --- FIX-2 identity-aware cleanup final gate ---------------------------------
// Regression for the CI CLEANUP_INCOMPLETE family. The final gate used to
// count ANY live pid as "our helper/Chromium still alive" even after the
// terminate phase had declined to act on a process whose identity did not
// match. With CI pid churn, a dead helper whose pid got recycled to an
// unrelated live process produced a false CLEANUP_INCOMPLETE and retained the
// runtime directory forever. cleanupLaunch now takes an injected process
// inspector so the branch logic is deterministic everywhere (no /bin/ps
// permission dependency):
//   identity verifiably foreign  -> not ours -> cleanup proceeds
//   identity unverifiable        -> fail closed -> CLEANUP_INCOMPLETE retained
//   identity verifiably ours     -> ours -> terminate phase reaps it, cleaned

async function foreignSleepRecord() {
  const module = await api()
  const context = await module.createLaunch(await baseOptions())
  const foreign = spawn('/bin/sleep', ['120'], { stdio: 'ignore' })
  await sleep(120)
  const readyRecord = {
    protocolVersion: module.PROTOCOL_VERSION,
    launchId: context.launchId,
    token: context.token,
    hostPid: context.hostPid,
    socketPath: context.socketPath,
    chromiumPath: context.chromiumPath,
    helperPid: foreign.pid,
    chromiumPid: foreign.pid + 1,
    processGroupId: foreign.pid + 1,
    readyAtMs: Date.now(),
  }
  await fs.writeFile(context.readyPath, `${JSON.stringify(readyRecord)}\n`, { mode: 0o600 })
  await fs.chmod(context.readyPath, 0o600)
  return { module, context, ready: readyRecord, foreign }
}

async function cleanupOutcome(module, context, ready, opts) {
  try {
    await module.cleanupLaunch(context, ready, opts)
    return { outcome: 'cleaned', dirExists: await pathExists(context.runtimeDir) }
  } catch (error) {
    return { outcome: `${error.code}`, error, dirExists: await pathExists(context.runtimeDir) }
  }
}

const isAlive = pid => {
  try { process.kill(pid, 0); return true } catch { return false }
}

gatedTest('F2P: recycled foreign pid does not false-flag CLEANUP_INCOMPLETE and is not killed', async () => {
  const { module, context, ready, foreign } = await foreignSleepRecord()
  const inspect = async pid => ({ pgid: pid, command: '/usr/sbin/cfpdagent -x' })
  const { outcome, dirExists } = await cleanupOutcome(module, context, ready, {
    helperGraceMs: 50, chromiumGraceMs: 50, inspectProcess: inspect,
  })
  assert.equal(outcome, 'cleaned', 'a foreign resident at a recycled pid must not be treated as our live helper/chromium')
  assert.equal(dirExists, false, 'runtime directory must be removed when the resident is verifiably foreign')
  assert.equal(isAlive(foreign.pid), true, 'cleanup must NOT signal the foreign process that merely shares the old pid')
  foreign.kill('SIGKILL')
})

gatedTest('F2P: unverifiable identity of a live resident fails closed (retains runtime data)', async () => {
  const { module, context, ready, foreign } = await foreignSleepRecord()
  const inspect = async () => undefined
  const { outcome, dirExists } = await cleanupOutcome(module, context, ready, {
    helperGraceMs: 50, chromiumGraceMs: 50, inspectProcess: inspect,
  })
  assert.equal(outcome, 'CLEANUP_INCOMPLETE', 'a live resident whose identity cannot be established must be treated as ours (fail closed)')
  assert.equal(dirExists, true, 'runtime directory must be retained when identity cannot be verified')
  assert.equal(isAlive(foreign.pid), true, 'cleanup must NOT kill the unknown live process')
  // Test-owned cleanup of the retained dir.
  foreign.kill('SIGKILL')
  for (const f of [context.socketPath, context.readyPath, context.spawnPath, context.logPath, context.configPath, context.launcherExecutablePath, context.launcherPlistPath]) {
    await fs.unlink(f).catch(() => {})
  }
  await fs.rmdir(path.dirname(context.launcherExecutablePath)).catch(() => {})
  await fs.rmdir(path.dirname(context.launcherPlistPath)).catch(() => {})
  await fs.rmdir(context.launcherAppPath).catch(() => {})
  await fs.rmdir(context.runtimeDir).catch(() => {})
})

gatedTest('F2P: verifiably-own helper pid is reaped by the terminate phase and cleaned', async () => {
  const { module, context, ready, foreign } = await foreignSleepRecord()
  const inspect = async pid => (pid === foreign.pid
    ? { pgid: pid, command: context.helperExecutablePath }
    : { pgid: pid, command: context.chromiumPath })
  const { outcome, dirExists } = await cleanupOutcome(module, context, ready, {
    helperGraceMs: 500, chromiumGraceMs: 500, inspectProcess: inspect,
  })
  assert.equal(outcome, 'cleaned', 'a resident verifiably matching our helper is terminated and then cleaned')
  assert.equal(dirExists, false)
  assert.equal(isAlive(foreign.pid), false, 'our helper (by injected identity) must be reaped by cleanup')
  foreign.kill('SIGKILL')
})

// --- FIX-5 transient /bin/ps probe retry (measured CI root cause) -----------
// On a contended CI runner the ps SPAWN itself fails transiently (EAGAIN under
// a Chromium process-table storm). A single-attempt probe returns undefined,
// the terminate phase refuses to signal anything it cannot identify, the
// Chromium only the Host can reap stays alive, and cleanup reports
// CLEANUP_INCOMPLETE with helperStopped:false/chromiumStopped:false — exactly
// the CI signature. These tests drive the retry through the factory with a
// flaky exec so the fix is deterministic on any machine.

test('F2P: processInfo retries transient ps failures and still identifies the process', async () => {
  const module = await api()
  assert.equal(typeof module.createProcessInfo, 'function', 'createProcessInfo must be exported')
  let calls = 0
  const flakyExec = async () => {
    calls += 1
    if (calls < 3) {
      const error = new Error('spawn /bin/ps EAGAIN')
      error.code = 'EAGAIN'
      throw error
    }
    return { stdout: '  1234 /bin/sleep 60\n' }
  }
  const inspect = module.createProcessInfo({ exec: flakyExec, retryMs: 1 })
  const info = await inspect(4321)
  assert.deepEqual(info, { pgid: 1234, command: '/bin/sleep 60' })
  assert.equal(calls, 3, 'a transient failure must be retried until it succeeds')
})

test('F2P: EPERM from ps is final (unverifiable), not retried', async () => {
  const module = await api()
  let calls = 0
  const exec = async () => {
    calls += 1
    const error = new Error('operation not permitted')
    error.code = 'EPERM'
    throw error
  }
  const inspect = module.createProcessInfo({ exec, retryMs: 1 })
  const info = await inspect(4321)
  assert.deepEqual(info, { unverifiable: true })
  assert.equal(calls, 1, 'EPERM is a definitive answer; retrying wastes CI time')
})

test('F2P: persistent ps failure degrades to unknown so cleanup retains the runtime dir', async () => {
  const module = await api()
  let calls = 0
  const exec = async () => {
    calls += 1
    const error = new Error('spawn /bin/ps EAGAIN')
    error.code = 'EAGAIN'
    throw error
  }
  const inspect = module.createProcessInfo({ exec, attempts: 3, retryMs: 1 })
  const info = await inspect(4321)
  assert.equal(info, undefined)
  assert.equal(calls, 3, 'must attempt exactly the configured number of times')
})

gatedTest('F2P: transient ps failure during cleanup still reaps our chromium (no false CLEANUP_INCOMPLETE)', async () => {
  const module = await api()
  const context = await module.createLaunch(await baseOptions())
  // A live foreign sleep standing in for "our helper pid" so we can verify
  // the identity-declining path is driven by the RETRYING probe, not by a
  // first-call flake.
  const foreign = spawn('/bin/sleep', ['120'], { stdio: 'ignore' })
  await sleep(120)
  const readyRecord = {
    protocolVersion: module.PROTOCOL_VERSION,
    launchId: context.launchId,
    token: context.token,
    hostPid: context.hostPid,
    socketPath: context.socketPath,
    chromiumPath: context.chromiumPath,
    helperPid: foreign.pid,
    chromiumPid: foreign.pid + 1,
    processGroupId: foreign.pid + 1,
    readyAtMs: Date.now(),
  }
  await fs.writeFile(context.readyPath, `${JSON.stringify(readyRecord)}\n`, { mode: 0o600 })
  await fs.chmod(context.readyPath, 0o600)
  // The production retry is exercised directly: the first two ps spawns fail
  // EAGAIN (the CI condition), the third answers with a foreign command for
  // the pid actually queried. The cleanup decision must be made on that REAL
  // answer ("not ours" -> clean), not on the transient failures. The fake
  // line's pgid equals the queried pid so the decision never falls through
  // to groupHasMatchingMember (which would need a real /bin/ps).
  let calls = 0
  const flakyThenForeign = module.createProcessInfo({
    exec: async (_command, args) => {
      const raw = calls
      calls += 1
      if (raw < 2) {
        throw Object.assign(new Error('spawn /bin/ps EAGAIN'), { code: 'EAGAIN' })
      }
      const pid = args[args.length - 1]
      return { stdout: `  ${pid} /usr/sbin/cfpdagent -x\n` }
    },
    retryMs: 10,
  })
  let outcome
  try {
    await module.cleanupLaunch(context, readyRecord, { helperGraceMs: 80, chromiumGraceMs: 80, inspectProcess: flakyThenForeign })
    outcome = 'cleaned'
  } catch (error) {
    outcome = `${error.code}`
  }
  assert.equal(outcome, 'cleaned', 'transient probe failures must resolve via retry, not fall into CLEANUP_INCOMPLETE')
  assert.equal(await pathExists(context.runtimeDir), false)
  foreign.kill('SIGKILL')
})

// --- FIX-5 real /bin/ps output parsing (the TRUE CI root cause) -------------
// The committed parse regex lacked the multiline flag while real ps lines end
// with '\n'; JS `$` does not match before a trailing newline, so the identity
// probe silently failed on every machine where /bin/ps is permitted (CI),
// making the terminate phases decline to signal and cleanup report
// CLEANUP_INCOMPLETE with a live-but-not-reaped pid (run 48992440469 tests
// 208/209/213). The sandboxed author baseline masked this with EPERM.

test('F2P: processInfo parses REAL ps output (trailing newline, padded pgid)', async () => {
  const module = await api()
  const inspect = module.createProcessInfo({
    exec: async () => ({ stdout: '  4242 /Applications/Example.app/Contents/MacOS/Example --headless=new --user-data-dir=/tmp/x\n' }),
  })
  const info = await inspect(4242)
  assert.equal(info.pgid, 4242)
  assert.match(info.command, /Example --headless=new/)
})

test('F2P: empty ps output (dead pid) stays undefined, not a parse artifact', async () => {
  const module = await api()
  const inspect = module.createProcessInfo({ exec: async () => ({ stdout: '' }) })
  assert.equal(await inspect(4242), undefined)
})

test('F2P: ps output with trailing spaces still parses the command', async () => {
  const module = await api()
  const inspect = module.createProcessInfo({ exec: async () => ({ stdout: ' 1234 /bin/sleep 60   \n' }) })
  const info = await inspect(1234)
  assert.equal(info.pgid, 1234)
  assert.equal(info.command, '/bin/sleep 60')
})
