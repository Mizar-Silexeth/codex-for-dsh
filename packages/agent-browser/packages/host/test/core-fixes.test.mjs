import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AgentBrowserHost } from '../src/service.js'
import { ERROR_CODES } from '../src/errors.js'
import { parseClientMessage, validateInputEvent } from '../src/protocol.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

class FakeCdp {
  constructor({ nodes, attributes = {}, capture = true } = {}) {
    this.calls = []
    this.nodes = nodes ?? [
      { role: { value: 'button' }, name: { value: 'Submit' }, backendDOMNodeId: 1 },
      { role: { value: 'textbox' }, name: { value: 'Message' }, backendDOMNodeId: 2 },
    ]
    this.attributes = attributes
    this.capture = capture
    this.url = 'about:blank'
    this.title = ''
    this.targetSequence = 0
    this.contextSequence = 0
    this.cdpSequence = 0
  }

  async send(method, params = {}, sessionId) {
    this.calls.push({ method, params, sessionId })
    if (method === 'Target.createBrowserContext') return { browserContextId: `context-${++this.contextSequence}` }
    if (method === 'Target.createTarget') return { targetId: `target-${++this.targetSequence}` }
    if (method === 'Target.attachToTarget') return { sessionId: `cdp-${++this.cdpSequence}` }
    if (method === 'Target.getTargetInfo') return { targetInfo: { url: this.url, title: this.title } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { url: this.url } } }
    if (method === 'Page.navigate') {
      this.url = params.url
      this.title = 'Example'
      return { frameId: 'frame-1' }
    }
    if (method === 'Accessibility.getFullAXTree') return { nodes: this.nodes }
    if (method === 'DOM.describeNode') return { node: { attributes: this.attributes[params.backendNodeId] ?? [] } }
    if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 10, 0, 10, 20, 0, 20] } }
    if (method === 'Page.captureScreenshot') {
      if (!this.capture) throw new Error('capture must not run')
      return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') }
    }
    return {}
  }
}

function browserFor(cdp) {
  return { cdp, async close() {}, async start() {} }
}

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-core-fix-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cdp = options.cdp ?? new FakeCdp(options)
  const browser = options.browser ?? browserFor(cdp)
  const agent = { id: options.sessionId ?? 'session-1' }
  const agents = new Map([[agent.id, agent]])
  const host = new AgentBrowserHost({
    agents,
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: {
      assetRootDir: root,
      navigationTimeoutMs: 20,
      width: 800,
      height: 600,
      browserProcessScope: 'shared',
      ...options.config,
    },
    browser,
    logger: { warn() {} },
  })
  await host.init()
  t.after(() => host.dispose())
  return { host, cdp, browser, agent, root }
}

async function filesUnder(root) {
  const result = []
  async function walk(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else result.push(full)
    }
  }
  await walk(root)
  return result
}

test('AB-1 Host takeover returns the minimal tool contract after switching control', async t => {
  const { host, agent } = await fixture(t)
  const result = await host.requestUserTakeover(agent, { reason: 'authentication' })
  assert.deepEqual(result, {
    ok: true,
    control: 'user',
    revision: host.sessions.get(agent.id).revision,
    fence: host.sessions.get(agent.id).fence,
  })
  assert.equal(host.sessions.get(agent.id).control, 'user')
})

test('AB-2 snapshot marks node, candidate, and character budgets as truncated', async t => {
  const many = Array.from({ length: 201 }, (_, index) => ({
    role: { value: 'button' }, name: { value: `N${index}` }, backendDOMNodeId: index + 1,
  }))
  const byNodes = await fixture(t, { cdp: new FakeCdp({ nodes: many }) })
  assert.equal((await byNodes.host.snapshot(byNodes.agent)).truncated, true)

  const hidden = Array.from({ length: 1001 }, (_, index) => ({
    role: { value: 'button' }, name: { value: `H${index}` }, backendDOMNodeId: index + 1,
  }))
  const hiddenAttributes = Object.fromEntries(hidden.map(node => [node.backendDOMNodeId, ['hidden', '']]))
  const byCandidates = await fixture(t, { cdp: new FakeCdp({ nodes: hidden, attributes: hiddenAttributes }) })
  assert.equal((await byCandidates.host.snapshot(byCandidates.agent)).truncated, true)

  const longNodes = Array.from({ length: 130 }, (_, index) => ({
    role: { value: 'button' }, name: { value: String(index).padStart(3, '0') + 'a'.repeat(157) }, backendDOMNodeId: index + 1,
  }))
  const byCharacters = await fixture(t, { cdp: new FakeCdp({ nodes: longNodes }) })
  const characterSnapshot = await byCharacters.host.snapshot(byCharacters.agent)
  assert.equal(characterSnapshot.truncated, true)
  assert.equal(characterSnapshot.nodes.length, 125)
})

test('AB-2 ordinary snapshot remains untruncated', async t => {
  const { host, agent } = await fixture(t)
  const snapshot = await host.snapshot(agent)
  assert.equal(snapshot.truncated, false)
  assert.equal(snapshot.nodes.length, 2)
})

test('AB-3 append false selects all before trusted text insertion and append true only inserts', async t => {
  const { host, cdp, agent } = await fixture(t)
  await host.open(agent)
  const snapshot = await host.snapshot(agent)
  const binding = {
    snapshotId: snapshot.snapshotId,
    revision: snapshot.revision,
    fence: snapshot.fence,
    sessionId: snapshot.sessionId,
    targetId: snapshot.targetId,
    generation: snapshot.generation,
  }
  const input = snapshot.nodes.find(node => node.role === 'textbox')
  await host.type(agent, { ...binding, nodeId: input.nodeId, text: 'XYZ', append: false })
  await host.type(agent, { ...binding, nodeId: input.nodeId, text: '123', append: true })
  const inputCalls = cdp.calls.filter(call => call.method.startsWith('Input.'))
  const selectAll = inputCalls.filter(call => call.method === 'Input.dispatchKeyEvent' && call.params.key === 'a' && call.params.type === 'rawKeyDown')
  assert.equal(selectAll.length, 1)
  assert.ok(selectAll.every(call => call.params.modifiers === 4))
  assert.deepEqual(selectAll[0].params.commands, ['selectAll'])
  assert.deepEqual(inputCalls.filter(call => call.method === 'Input.insertText').map(call => call.params.text), ['XYZ', '123'])
})

test('AB-4 protocol carries pressed-button bitmask and Host hover does not take control', async t => {
  const parsed = parseClientMessage({
    type: 'input',
    event: { kind: 'mouse', action: 'move', x: 1, y: 2, button: 'left', buttons: 0 },
  })
  assert.equal(parsed.event.buttons, 0)
  assert.equal(parsed.event.button, 'none')
  assert.equal(validateInputEvent({ kind: 'mouse', action: 'move', x: 1, y: 2, button: 'left', buttons: 1 }).button, 'left')

  const { host, agent } = await fixture(t)
  await host.open(agent)
  const ws = { sendText() {} }
  await host.handleWebSocketText(ws, JSON.stringify({ type: 'hello', sessionId: agent.id }))
  await host.handleWebSocketText(ws, JSON.stringify({
    type: 'input', event: { kind: 'mouse', action: 'move', x: 1, y: 2, button: 'left', buttons: 0 },
  }))
  assert.equal(host.sessions.get(agent.id).control, 'agent')
  await host.handleWebSocketText(ws, JSON.stringify({
    type: 'input', event: { kind: 'mouse', action: 'move', x: 2, y: 3, button: 'left', buttons: 1 },
  }))
  assert.equal(host.sessions.get(agent.id).control, 'user')
})

test('AB-6 crash clears Session state and late old-browser callbacks cannot clear a new browser', async t => {
  const { host, browser, agent } = await fixture(t)
  await host.open(agent)
  const oldSession = host.sessions.get(agent.id)
  let closed = false
  oldSession.clients.add({ close() { closed = true } })
  host.handleCrash(new Error('boom'), browser)
  assert.equal(host.sessions.size, 0)
  assert.equal(host.sessionsByCdp.size, 0)
  assert.equal(host.browser, undefined)
  assert.equal(closed, true)

  const replacement = browserFor(new FakeCdp())
  host.browser = replacement
  host.handleCrash(new Error('late'), browser)
  assert.equal(host.browser, replacement)
})

test('AB-7 twenty concurrent first opens for one Agent create one target', async t => {
  const { host, cdp, agent } = await fixture(t)
  const results = await Promise.all(Array.from({ length: 20 }, () => host.open(agent)))
  assert.equal(results.length, 20)
  assert.equal(cdp.calls.filter(call => call.method === 'Target.createTarget').length, 1)
  assert.equal(host.sessions.size, 1)
})

test('AB-7 global ensureBrowser is single-flight across Agents', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-browser-flight-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cdp = new FakeCdp()
  let starts = 0
  class FactoryHost extends AgentBrowserHost {
    createBrowser() {
      starts += 1
      const browser = browserFor(cdp)
      browser.start = async () => { await sleep(10); return browser }
      return browser
    }
  }
  const agents = new Map()
  for (let index = 0; index < 4; index += 1) {
    const agent = { id: `session-${index}` }
    agents.set(agent.id, agent)
  }
  const host = new FactoryHost({
    agents,
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: { assetRootDir: root, executablePath: '/definitely-not-a-chromium', navigationTimeoutMs: 20, browserProcessScope: 'shared' },
    logger: { warn() {} },
  })
  await host.init()
  t.after(() => host.dispose())
  const opened = await Promise.all([...agents.values()].map(agent => host.open(agent)))
  assert.equal(opened.length, 4)
  assert.equal(starts, 1)
  assert.equal(cdp.calls.filter(call => call.method === 'Target.createTarget').length, 4)
})

test('AB-9 snapshots carry Session/target/generation identity and reject stale identity before dispatch', async t => {
  const { host, cdp, agent } = await fixture(t)
  await host.open(agent)
  const snapshot = await host.snapshot(agent)
  assert.equal(snapshot.sessionId, agent.id)
  assert.equal(snapshot.targetId, 'target-1')
  assert.equal(snapshot.generation, 1)
  const before = cdp.calls.filter(call => call.method.startsWith('Input.')).length
  await assert.rejects(host.click(agent, {
    snapshotId: snapshot.snapshotId,
    revision: snapshot.revision,
    fence: snapshot.fence,
    sessionId: agent.id,
    targetId: snapshot.targetId,
    generation: snapshot.generation + 1,
    nodeId: snapshot.nodes[0].nodeId,
  }), { code: ERROR_CODES.STALE_SNAPSHOT })
  assert.equal(cdp.calls.filter(call => call.method.startsWith('Input.')).length, before)
})

test('AB-10 each Session gets and disposes an isolated browser context', async t => {
  const { host, cdp, browser, agent } = await fixture(t)
  await host.open(agent)
  assert.equal(host.sessionsByCdp.size, 1)
  assert.equal(host.orphanCdpSessions.size, 0)
  const contextCall = cdp.calls.find(call => call.method === 'Target.createBrowserContext')
  const targetCall = cdp.calls.find(call => call.method === 'Target.createTarget')
  assert.ok(contextCall)
  assert.equal(targetCall.params.browserContextId, contextCall.result?.browserContextId ?? 'context-1')
  host.handleCdpEvent({
    sessionId: 'cdp-1',
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 'redundant-main-session',
      targetInfo: { type: 'page', targetId: 'target-1', browserContextId: 'context-1' },
      waitingForDebugger: false,
    },
  }, browser)
  await sleep(10)
  assert.ok(cdp.calls.some(call => call.method === 'Target.detachFromTarget' && call.params.sessionId === 'redundant-main-session'))
  assert.equal(host.sessionsByCdp.size, 1)
  assert.equal(host.orphanCdpSessions.size, 0)
  assert.equal(host.sessions.get(agent.id).childCdpSessions.size, 0)
  await host.disposeSession(agent.id)
  assert.ok(cdp.calls.some(call => call.method === 'Target.disposeBrowserContext' && call.params.browserContextId === 'context-1'))
})

test('AB-8 notification-only hello stays lightweight and reveal is delivered without creating a target', async t => {
  const { host, cdp, agent } = await fixture(t)
  const sent = []
  const ws = { sendText: text => { sent.push(JSON.parse(text)); return true } }
  await host.handleWebSocketText(ws, JSON.stringify({ type: 'hello', sessionId: agent.id, receiveFrames: false }))
  assert.equal(ws.sessionId, agent.id)
  assert.equal(ws.receiveFrames, false)
  assert.equal(host.sessions.size, 0)
  assert.equal(cdp.calls.filter(call => call.method === 'Target.createTarget').length, 0)
  await host.reveal(agent)
  assert.equal(sent.at(-1).type, 'reveal')
  assert.equal(sent.at(-1).sessionId, agent.id)
})

test('AB-8 reveal pending before notification hello is replayed after the ack', async t => {
  const { host, agent } = await fixture(t)
  await host.reveal(agent)
  assert.equal(host.revealPending.has(agent.id), true)
  const sent = []
  const ws = { sendText: text => { sent.push(JSON.parse(text)); return true } }
  await host.handleWebSocketText(ws, JSON.stringify({ type: 'hello', sessionId: agent.id, receiveFrames: false }))
  assert.deepEqual(sent.map(message => message.type), ['status', 'reveal'])
  assert.equal(host.revealPending.has(agent.id), false)
})

test('AB-11 screenshot fails closed before capture when a visible credential exists', async t => {
  const nodes = [
    { role: { value: 'textbox' }, name: { value: 'Password' }, backendDOMNodeId: 1 },
  ]
  const cdp = new FakeCdp({ nodes, attributes: { 1: ['type', 'password'] }, capture: false })
  const { host, agent, root } = await fixture(t, { cdp })
  await host.open(agent)
  await assert.rejects(host.screenshot(agent), { code: ERROR_CODES.CREDENTIAL_VISIBLE })
  assert.equal(cdp.calls.filter(call => call.method === 'Page.captureScreenshot').length, 0)
  assert.deepEqual(await filesUnder(root), [])
})
