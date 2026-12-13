import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, unlink, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { managedChannel } from '../cua-provider.js'

const runtimeDirectory = `/tmp/dsh-cua-${userInfo().uid}`
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function listen(server, socketPath) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => { server.removeListener('error', reject); resolve() })
  })
}

async function close(server) {
  if (!server.listening) return
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
}

async function fixture(t, { bundleId = 'com.deepseek.harness.computer-use.dev', appName = 'DSH Computer Use Dev.app' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'codex-cu-channel-'))
  const appPath = join(root, appName)
  const helperPath = join(appPath, 'Contents', 'MacOS', 'dsh-cua-native')
  await mkdir(join(appPath, 'Contents', 'MacOS'), { recursive: true })
  await writeFile(helperPath, randomUUID())
  await chmod(helperPath, 0o700)
  await writeFile(join(appPath, 'Contents', 'Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>`)
  const runtimeKey = createHash('sha256').update(await readFile(helperPath)).digest('hex')
  await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 })
  const socketPath = join(runtimeDirectory, `${runtimeKey}.sock`)
  const readyPath = join(runtimeDirectory, `${runtimeKey}.ready`)
  t.after(async () => {
    await unlink(socketPath).catch(() => {})
    await unlink(readyPath).catch(() => {})
    await rm(root, { recursive: true, force: true })
  })
  return { root, appPath, helperPath, runtimeKey, socketPath, readyPath }
}

function config(helperPath, overrides = {}) {
  return {
    helperPath,
    helperSearchRoot: dirname(dirname(dirname(dirname(helperPath)))),
    cwd: tmpdir(),
    graceMs: 100,
    connectTimeoutMs: 1_000,
    maxRequestBytes: 65_536,
    maxResponseBytes: 1_048_576,
    axTimeoutMs: 3_000,
    textEventIntervalMs: 1,
    maxClickHoldMs: 1_000,
    screenshotTimeoutMs: 5_000,
    timeoutMs: 30_000,
    ...overrides,
  }
}

function pendingHandle() {
  const done = Promise.withResolvers()
  return {
    handle: {
      done: done.promise,
      terminate() { done.resolve({ exitCode: 0, signal: null }) },
      async waitForExit() { return true },
    },
    exit(code) { done.resolve({ exitCode: code, signal: null }) },
  }
}

test('managedChannel ignores a stale socket until this spawn publishes fresh readiness', async t => {
  const f = await fixture(t)
  let staleConnections = 0
  const staleServer = createServer(socket => { staleConnections++; socket.destroy() })
  await listen(staleServer, f.socketPath)
  await writeFile(f.readyPath, JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: f.runtimeKey, pid: 99_999_999 }))
  const old = new Date(Date.now() - 60_000)
  await utimes(f.readyPath, old, old)

  const child = pendingHandle()
  const channel = managedChannel({ subprocess: { spawn: () => child.handle } }, config(f.helperPath))
  channel.stdout.on('error', () => {})

  await sleep(150)
  assert.equal(staleConnections, 0, 'the stale socket must not receive a connection')

  await close(staleServer)
  await unlink(f.socketPath).catch(() => {})
  await unlink(f.readyPath)
  const hello = Promise.withResolvers()
  const freshServer = createServer(socket => {
    let input = ''
    socket.on('data', chunk => {
      input += chunk
      if (!input.includes('\n')) return
      const request = JSON.parse(input.slice(0, input.indexOf('\n')))
      assert.equal(request.type, 'hello')
      assert.equal(request.runtimeKey, f.runtimeKey)
      socket.write(JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: f.runtimeKey, pid: process.pid }) + '\n')
      hello.resolve()
    })
  })
  t.after(async () => { channel.close(); await close(freshServer); await channel.waitForClose() })
  await listen(freshServer, f.socketPath)
  await writeFile(f.readyPath, JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: f.runtimeKey, pid: process.pid }), { mode: 0o600 })
  await hello.promise
  assert.equal(staleConnections, 0)
})

test('managedChannel times out without connecting to a stale socket when no fresh ready appears', async t => {
  const f = await fixture(t)
  let staleConnections = 0
  const staleServer = createServer(socket => { staleConnections++; socket.destroy() })
  t.after(() => close(staleServer))
  await listen(staleServer, f.socketPath)
  await writeFile(f.readyPath, JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: f.runtimeKey, pid: 99_999_999 }))
  const old = new Date(Date.now() - 60_000)
  await utimes(f.readyPath, old, old)

  const child = pendingHandle()
  const channel = managedChannel({ subprocess: { spawn: () => child.handle } }, config(f.helperPath, { connectTimeoutMs: 120 }))
  const failure = new Promise(resolve => channel.stdout.once('error', resolve))
  await channel.done
  assert.match((await failure).message, /fresh ready record and socket/)
  assert.equal(staleConnections, 0)
  channel.close()
})

test('managedChannel reuses a live prelaunched helper without spawning', async t => {
  const f = await fixture(t)
  let spawnCount = 0
  const hello = Promise.withResolvers()
  const server = createServer(socket => {
    let input = ''
    let handled = false
    socket.on('data', chunk => {
      if (handled) return
      input += chunk
      if (!input.includes('\n')) return
      handled = true
      const request = JSON.parse(input.slice(0, input.indexOf('\n')))
      assert.equal(request.type, 'hello')
      assert.equal(request.runtimeKey, f.runtimeKey)
      socket.write(JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: f.runtimeKey, pid: process.pid }) + '\n')
      hello.resolve()
    })
  })
  await listen(server, f.socketPath)
  await writeFile(f.readyPath, JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: f.runtimeKey, pid: process.pid }), { mode: 0o600 })

  const channel = managedChannel({ subprocess: { spawn() { spawnCount++; throw new Error('must not spawn') } } }, config(f.helperPath))
  channel.stdout.on('error', () => {})
  t.after(async () => { channel.close(); await close(server); await channel.waitForClose() })
  const outcome = await Promise.race([hello.promise.then(() => 'hello'), channel.done.then(() => 'closed')])
  assert.equal(outcome, 'hello')
  assert.equal(spawnCount, 0)
})

test('managedChannel treats LaunchServices open exit as normal when the helper becomes ready', async t => {
  const f = await fixture(t)
  const child = pendingHandle()
  const hello = Promise.withResolvers()
  const server = createServer(socket => {
    let input = ''
    socket.on('data', chunk => {
      input += chunk
      if (!input.includes('\n')) return
      const request = JSON.parse(input.slice(0, input.indexOf('\n')))
      assert.equal(request.type, 'hello')
      assert.equal(request.runtimeKey, f.runtimeKey)
      socket.write(JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: f.runtimeKey, pid: process.pid }) + '\n')
      hello.resolve()
    })
  })
  let spawnArgs
  const channel = managedChannel({ subprocess: { spawn(args) {
    spawnArgs = args
    child.exit(0)
    setTimeout(async () => {
      await listen(server, f.socketPath)
      await writeFile(f.readyPath, JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: f.runtimeKey, pid: process.pid }), { mode: 0o600 })
    }, 50)
    return child.handle
  } } }, config(f.helperPath))
  channel.stdout.on('error', () => {})
  t.after(async () => { channel.close(); await close(server); await channel.waitForClose() })
  await hello.promise
  assert.equal(spawnArgs.argv[0], '/usr/bin/open')
  assert.equal(spawnArgs.argv[1], '-g')
  assert.equal(spawnArgs.argv[2], '-n')
  assert.equal(spawnArgs.argv[3], '-a')
  assert.equal(await realpath(spawnArgs.argv[4]), await realpath(f.appPath))
  assert.equal(spawnArgs.argv[5], '--args')
  assert.equal(spawnArgs.argv[6], '--serve')
  assert.ok(spawnArgs.argv.includes('--startup-id'))
})

test('managedChannel prefers the trusted release helper over the configured Dev helper', async t => {
  const dev = await fixture(t)
  const release = await fixture(t, { bundleId: 'com.deepseek.harness.computer-use', appName: 'DSH Computer Use.app' })
  const child = pendingHandle()
  const hello = Promise.withResolvers()
  const server = createServer(socket => {
    let input = ''
    socket.on('data', chunk => {
      input += chunk
      if (!input.includes('\n')) return
      const request = JSON.parse(input.slice(0, input.indexOf('\n')))
      assert.equal(request.runtimeKey, release.runtimeKey)
      socket.write(JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: release.runtimeKey, pid: process.pid }) + '\n')
      hello.resolve()
    })
  })
  let spawnArgs
  const channel = managedChannel({ subprocess: { spawn(args) {
    spawnArgs = args
    setTimeout(async () => {
      await listen(server, release.socketPath)
      await writeFile(release.readyPath, JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: release.runtimeKey, pid: process.pid }), { mode: 0o600 })
    }, 50)
    return child.handle
  } } }, config(dev.helperPath, { helperSearchRoot: release.root }))
  channel.stdout.on('error', () => {})
  t.after(async () => { channel.close(); await close(server); await channel.waitForClose() })
  await hello.promise
  assert.equal(spawnArgs.argv[4], release.appPath)
  assert.ok(spawnArgs.argv.includes(release.runtimeKey))
  assert.equal(spawnArgs.argv.includes(dev.helperPath), false)
})

test('managedChannel fails closed for a helper outside a trusted DSH application', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-cu-untrusted-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const helperPath = join(root, 'helper')
  await writeFile(helperPath, randomUUID())
  await chmod(helperPath, 0o700)
  const channel = managedChannel({ subprocess: { spawn() { throw new Error('must not spawn') } } }, config(helperPath))
  const failure = new Promise(resolve => channel.stdout.once('error', resolve))
  await channel.done
  assert.match((await failure).message, /trusted DSH Computer Use application/)
  channel.close()
})
