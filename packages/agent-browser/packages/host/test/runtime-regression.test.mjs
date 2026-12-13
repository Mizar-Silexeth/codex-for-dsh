import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { AgentBrowserHost } from '../src/service.js'
import { ChromiumProcess, discoverChromium } from '../src/chromium.js'
import { ERROR_CODES } from '../src/errors.js'
import { createRealChromiumGate } from './helpers/environment.mjs'

// Scratch root for real-browser runs; override with DSH_AGENT_BROWSER_TEST_TMPDIR.
const ISOLATED_ROOT = process.env.DSH_AGENT_BROWSER_TEST_TMPDIR
  ?? path.join(os.tmpdir(), 'dsh-agent-browser-runtime-regression')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// FIX-3: this entire file drives a real Chromium through the sandbox helper.
// On a contended 4-core CI runner a cold LaunchServices registration plus
// first-CDP round trip can exceed the author-machine budgets (measured in
// run 48992440469: HELPER_LAUNCH_TIMEOUT/CDP_ERROR only in the first wave).
// One preflight launch absorbs the cold cost and every dependent test scales
// its budgets from the measured latency; machines that cannot run a real
// browser at all skip with a printed reason.
const chromiumGate = createRealChromiumGate({
  name: 'runtime-regression real Chromium',
  AgentBrowserHost,
  discoverChromium,
})

function realTest(name, optionsOrFn, maybeFn) {
  const [options, fn] = typeof optionsOrFn === 'function' ? [{}, optionsOrFn] : [optionsOrFn, maybeFn]
  return test(name, options, async t => {
    if (!(await chromiumGate.check(t))) return
    return fn(t)
  })
}

async function filesUnder(root) {
  const result = []
  async function walk(dir) {
    let entries
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else result.push(full)
    }
  }
  await walk(root)
  return result
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return `http://127.0.0.1:${server.address().port}`
}

async function close(server) {
  await new Promise(resolve => server.close(resolve))
}

async function runtimeHost(t, agents, extra = {}) {
  await fs.mkdir(ISOLATED_ROOT, { recursive: true })
  const root = await fs.mkdtemp(path.join(ISOLATED_ROOT, 'runtime-real-'))
  const executablePath = await discoverChromium(process.env.DSH_AGENT_BROWSER_CHROMIUM)
  const host = new AgentBrowserHost({
    agents: new Map(agents.map(agent => [agent.id, agent])),
    webServer: { getOrigin: () => 'https://dsh.invalid' },
    connection: {},
    config: {
      executablePath,
      profileDir: path.join(root, 'profile'),
      assetRootDir: path.join(root, 'assets'),
      blockPrivateNetwork: false,
      navigationTimeoutMs: chromiumGate.budget(8_000),
      launchTimeoutMs: chromiumGate.budget(10_000),
      handshakeTimeoutMs: chromiumGate.budget(5_000),
      cdpTimeoutMs: chromiumGate.budget(10_000),
      width: 800,
      height: 600,
      ...extra,
    },
    logger: { warn() {} },
  })
  await host.init()
  t.after(async () => {
    await host.dispose().catch(() => {})
    // The browser's profile is Chromium's own working directory, and dispose()
    // returning does not mean Chromium stopped touching it: on Linux the child
    // is still flushing leveldb/`Default/Sessions` while we recurse, and a
    // recursive remove can then throw ENOTEMPTY mid-walk (run 49096003465: AB-3,
    // AB-4, AB-7, AB-11 red with
    // `ENOTEMPTY ... /profile/<hash>/Default/Sessions`). Retry with a short
    // backoff instead of failing the TEST for a scratch-directory teardown; a
    // genuinely stuck directory still fails after the bounded attempts.
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        await fs.rm(root, { recursive: true, force: true })
        return
      } catch (error) {
        if (attempt === 5 || !['ENOTEMPTY', 'EBUSY', 'ENOENT'].includes(error.code)) throw error
        await sleep(100 * attempt)
      }
    }
  })
  return { host, root }
}

function textbox(snapshot) {
  const node = snapshot.nodes.find(candidate => candidate.role === 'textbox')
  assert.ok(node, 'snapshot did not contain a textbox')
  return node
}

realTest('AB-3 real Chromium append:false replaces and append:true appends through trusted CDP input', async t => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`<!doctype html><title>append</title><input id="message" aria-label="Message" value="abc"><pre id="result">ready</pre>`)
  })
  t.after(() => close(server))
  const origin = await listen(server)
  const agent = { id: 'append-real' }
  const { host } = await runtimeHost(t, [agent])
  await host.navigateUser(agent, origin)
  await sleep(100)
  const first = await host.snapshot(agent)
  const binding = {
    snapshotId: first.snapshotId,
    sessionId: first.sessionId,
    targetId: first.targetId,
    generation: first.generation,
    revision: first.revision,
    fence: first.fence,
  }
  const input = textbox(first)
  await host.type(agent, { ...binding, nodeId: input.nodeId, text: 'XYZ', append: false })
  await sleep(50)
  const replacedSnapshot = await host.snapshot(agent)
  const replaced = textbox(replacedSnapshot)
  assert.equal(replaced.value, 'XYZ')
  const replacedBinding = {
    snapshotId: replacedSnapshot.snapshotId,
    sessionId: replacedSnapshot.sessionId,
    targetId: replacedSnapshot.targetId,
    generation: replacedSnapshot.generation,
    revision: replacedSnapshot.revision,
    fence: replacedSnapshot.fence,
  }
  await host.type(agent, { ...replacedBinding, nodeId: replaced.nodeId, text: '123', append: true })
  await sleep(50)
  const appended = textbox(await host.snapshot(agent))
  assert.equal(appended.value, 'XYZ123')
})

realTest('AB-4 real browser PointerEvent payloads distinguish hover, press, drag and release', async t => {
  const source = (await fs.readFile(new URL('../../../packages/client/index.js', import.meta.url), 'utf8')).replace(/^export /gm, '')
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(`<!doctype html><meta charset="utf-8"><title>pointer</title><input id="hover" aria-label="Hover" value="pending"><input id="press" aria-label="Press" value="pending"><input id="drag" aria-label="Drag" value="pending"><input id="release" aria-label="Release" value="pending"><script type="module">
      ${source}
      const point = { x: 12, y: 34 };
      const hover = new PointerEvent('pointermove', { button: 0, buttons: 0, clientX: 12, clientY: 34 });
      const press = new PointerEvent('pointerdown', { button: 0, buttons: 1, detail: 1, clientX: 12, clientY: 34 });
      const drag = new PointerEvent('pointermove', { button: 0, buttons: 1, clientX: 13, clientY: 35 });
      const release = new PointerEvent('pointerup', { button: 0, buttons: 0, detail: 1, clientX: 13, clientY: 35 });
      document.getElementById('hover').value = JSON.stringify(mousePayload('move', point, hover));
      document.getElementById('press').value = JSON.stringify(mousePayload('press', point, press));
      document.getElementById('drag').value = JSON.stringify(mousePayload('move', point, drag));
      document.getElementById('release').value = JSON.stringify(mousePayload('release', point, release));
    </script>`)
  })
  t.after(() => close(server))
  const origin = await listen(server)
  const agent = { id: 'pointer-real' }
  const { host } = await runtimeHost(t, [agent])
  await host.navigateUser(agent, origin)
  await sleep(100)
  const snapshot = await host.snapshot(agent)
  const valueFor = name => {
    const node = snapshot.nodes.find(candidate => candidate.role === 'textbox' && candidate.name === name)
    assert.ok(node, `pointer fixture ${name} textbox is missing`)
    return JSON.parse(node.value)
  }
  const hover = valueFor('Hover')
  const press = valueFor('Press')
  const drag = valueFor('Drag')
  const release = valueFor('Release')
  assert.deepEqual(hover, { kind: 'mouse', action: 'move', x: 12, y: 34, button: 'none', buttons: 0, clickCount: 0, modifiers: 0 })
  assert.deepEqual(press, { kind: 'mouse', action: 'press', x: 12, y: 34, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 })
  assert.deepEqual(drag, { kind: 'mouse', action: 'move', x: 12, y: 34, button: 'left', buttons: 1, clickCount: 0, modifiers: 0 })
  assert.deepEqual(release, { kind: 'mouse', action: 'release', x: 12, y: 34, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 })
})

realTest('AB-6 real Chromium crash clears state and next open creates a new child and target', async t => {
  const agent = { id: 'crash-real' }
  const { host } = await runtimeHost(t, [agent])
  const first = await host.open(agent)
  const oldBrowser = host.sessions.get(agent.id).browser
  const oldPid = oldBrowser.child.pid
  const oldSession = host.sessions.get(agent.id)
  let closed = false
  oldSession.clients.add({ sendText() { return true }, close() { closed = true } })
  const snapshot = await host.snapshot(agent)
  await host.press(agent, {
    snapshotId: snapshot.snapshotId,
    sessionId: snapshot.sessionId,
    targetId: snapshot.targetId,
    generation: snapshot.generation,
    revision: snapshot.revision,
    fence: snapshot.fence,
    key: 'Shift',
    code: 'ShiftLeft',
    action: 'down',
  })
  assert.equal(oldSession.inputQueue.held.keys.size, 1)
  const crashed = new Promise(resolve => host.once('crash', resolve))
  oldBrowser.child.kill('SIGKILL')
  await Promise.race([
    crashed,
    sleep(5_000).then(() => { throw new Error('Chromium crash was not observed') }),
  ])
  assert.equal(closed, true)
  assert.equal(oldSession.inputQueue.held.keys.size, 0)
  assert.equal(host.sessions.size, 0)
  assert.equal(host.browser, undefined)
  const second = await host.open(agent)
  assert.notEqual(second.targetId, first.targetId)
  assert.notEqual(host.browser, oldBrowser)
  assert.notEqual(host.browser.child.pid, oldPid)
  const newPid = host.browser.child.pid
  host.handleCrash(new Error('late old child callback'), oldBrowser)
  assert.equal(host.browser.child.pid, newPid)
  assert.equal(host.sessions.size, 1)
})

realTest('AB-7 real Chromium concurrent first opens share one browser process and one target per Session', async t => {
  const agents = Array.from({ length: 4 }, (_, index) => ({ id: `concurrent-real-${index}` }))
  const { host } = await runtimeHost(t, agents, { browserProcessScope: 'shared' })
  const opened = await Promise.all(agents.map(agent => host.open(agent)))
  assert.equal(new Set(opened.map(status => status.targetId)).size, agents.length)
  assert.equal(host.sessions.size, agents.length)
  assert.equal(host.orphanCdpSessions.size, 0)
})

realTest('AB-020 real Chromium session process crash isolation keeps other Sessions alive', async t => {
  const first = { id: 'process-crash-first' }
  const second = { id: 'process-crash-second' }
  const { host } = await runtimeHost(t, [first, second])
  await Promise.all([host.open(first), host.open(second)])
  const firstSession = host.sessions.get(first.id)
  const secondSession = host.sessions.get(second.id)
  assert.notEqual(firstSession.browser, secondSession.browser)
  assert.notEqual(firstSession.browser.child.pid, secondSession.browser.child.pid)
  const crashed = once(host, 'crash')
  firstSession.browser.child.kill('SIGKILL')
  await Promise.race([
    crashed,
    sleep(5_000).then(() => { throw new Error('Session process crash was not observed') }),
  ])
  assert.equal(host.sessions.has(first.id), false)
  assert.equal(host.sessions.get(second.id), secondSession)
  assert.equal(secondSession.browser.child.exitCode, null)
  assert.equal((await host.snapshot(second)).sessionId, second.id)
})

realTest('AB-020 real Chromium viewer hello starts and stops screencast', async t => {
  const agent = { id: 'screencast-viewer-real' }
  const { host } = await runtimeHost(t, [agent])
  await host.open(agent)
  const session = host.sessions.get(agent.id)
  const ws = { sendText() { return true } }
  await host.handleWebSocketText(ws, JSON.stringify({ type: 'hello', sessionId: agent.id, receiveFrames: true }))
  assert.equal(session.screencastActive, true)
  await host.handleWebSocketText(ws, JSON.stringify({ type: 'hello', sessionId: agent.id, receiveFrames: false }))
  assert.equal(session.screencastActive, false)
  host.removeWebSocket(ws)
})

realTest('AB-11 real Chromium screenshot fails closed for visible credentials and normal pages still capture', async t => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    if (req.url.startsWith('/credentials')) {
      res.end(`<!doctype html><title>credentials</title>
        <input type="password" aria-label="Password" value="synthetic-password">
        <input type="text" aria-label="OTP" value="123456">
        <input type="text" aria-label="Token" value="synthetic-token">
        <input type="text" aria-label="Payment card number" value="4111111111111111">`)
      return
    }
    res.end('<!doctype html><title>normal</title><h1>Normal page</h1>')
  })
  t.after(() => close(server))
  const origin = await listen(server)
  const agent = { id: 'screenshot-real' }
  const { host, root } = await runtimeHost(t, [agent])
  await host.navigateUser(agent, `${origin}/credentials`)
  await sleep(100)
  await assert.rejects(host.screenshot(agent), { code: ERROR_CODES.CREDENTIAL_VISIBLE })
  assert.deepEqual(await filesUnder(path.join(root, 'assets')), [])
  await host.navigateUser(agent, `${origin}/normal`)
  await sleep(100)
  const shot = await host.screenshot(agent)
  assert.equal(shot.asset.mime, 'image/jpeg')
  assert.ok(shot.bytes.length > 100)
})

realTest('ChromiumProcess rejects the removed noSandbox configuration before launch', async () => {
  const browser = new ChromiumProcess({ noSandbox: true })
  await assert.rejects(browser.start(), { code: ERROR_CODES.INVALID_ARGUMENT })
})
