import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { ERROR_CODES } from '../src/errors.js'
import { navigationActionHash } from '../src/protocol.js'
import { AgentBrowserHost } from '../src/service.js'

class FakeCdp {
  constructor() {
    this.calls = []
    this.url = 'about:blank'
    this.title = ''
    this.onLoad = undefined
  }
  async send(method, params, sessionId) {
    this.calls.push({ method, params, sessionId })
    if (method === 'Target.createBrowserContext') return { browserContextId: 'context-1' }
    if (method === 'Target.createTarget') return { targetId: 'target-1' }
    if (method === 'Target.attachToTarget') return { sessionId: 'cdp-1' }
    if (method === 'Target.getTargetInfo') return { targetInfo: { url: this.url, title: this.title } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { url: this.url } } }
    if (method === 'Page.navigate') {
      this.url = params.url
      this.title = 'Example'
      queueMicrotask(() => this.onLoad?.(sessionId))
      return { frameId: 'frame-1' }
    }
    if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1 }, { id: 2 }] }
    if (method === 'Accessibility.getFullAXTree') {
      return { nodes: [
        { role: { value: 'button' }, name: { value: 'Submit' }, backendDOMNodeId: 1 },
        { role: { value: 'textbox' }, name: { value: 'Message' }, backendDOMNodeId: 2 },
      ] }
    }
    if (method === 'DOM.describeNode') return { node: { attributes: [] } }
    if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 10, 0, 10, 20, 0, 20] } }
    if (method === 'Page.captureScreenshot') return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') }
    return {}
  }
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-host-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cdp = new FakeCdp()
  const browser = { cdp, async close() {} }
  const agent = { id: 'session-1' }
  const agents = new Map([[agent.id, agent]])
  const host = new AgentBrowserHost({
    agents,
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: { assetRootDir: root, navigationTimeoutMs: 20, width: 800, height: 600, browserProcessScope: 'shared' },
    browser,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    logger: { warn() {} },
  })
  await host.init()
  cdp.onLoad = sessionId => {
    const session = sessionId ? host.sessionsByCdp.get(sessionId) : host.sessions.get(agent.id)
    if (session) host.handleCdpEvent({ sessionId: session.cdpSessionId, method: 'Page.loadEventFired', params: {} })
  }
  t.after(() => host.dispose())
  return { host, cdp, agent }
}

function bindingOf(snapshot) {
  return {
    snapshotId: snapshot.snapshotId,
    revision: snapshot.revision,
    fence: snapshot.fence,
    sessionId: snapshot.sessionId,
    targetId: snapshot.targetId,
    generation: snapshot.generation,
  }
}

test('host opens one dedicated target per live Session and reports status', async t => {
  const { host, cdp, agent } = await fixture(t)
  assert.deepEqual(await host.status(agent), {
    sessionId: 'session-1', url: 'about:blank', title: '', origin: 'about:blank', ready: false, fence: 0, revision: 0,
    control: 'agent', generation: 0, targetId: null, approvedOrigins: [],
    capabilities: { back: false, forward: false, websocketPolicy: 'UNVER', crashScope: 'session' },
  })
  const opened = await host.open(agent)
  assert.equal(opened.ready, false)
  assert.equal(cdp.calls.filter(call => call.method === 'Target.createTarget').length, 1)
  await host.open(agent)
  assert.equal(cdp.calls.filter(call => call.method === 'Target.createTarget').length, 1)
})

test('agent navigation requires a bound one-shot approval and user navigation does not', async t => {
  const { host, agent } = await fixture(t)
  await host.open(agent)
  await assert.rejects(
    host.navigate(agent, { url: 'https://example.com', expectedOrigin: 'https://example.com' }),
    { code: ERROR_CODES.APPROVAL_REQUIRED },
  )
  const origin = 'https://example.com'
  const token = {
    approvalRequestId: 'approval-1',
    sessionId: agent.id,
    origin,
    actionHash: navigationActionHash(agent.id, origin),
    nonce: 'nonce-1234567890',
    expiresAt: Date.now() + 60_000,
    singleUse: true,
  }
  const status = await host.navigate(agent, { url: `${origin}/`, expectedOrigin: origin, approval: token })
  assert.equal(status.url, `${origin}/`)
  await assert.rejects(
    host.navigate(agent, { url: `${origin}/again`, expectedOrigin: origin, approval: token }),
    { code: ERROR_CODES.APPROVAL_REPLAYED },
  )
  const userStatus = await host.navigateUser(agent, 'https://user.example')
  assert.equal(userStatus.url, 'https://user.example/')
  assert.equal(userStatus.control, 'agent')
  await assert.rejects(
    host.navigate(agent, { url: 'https://example.com/again', expectedOrigin: origin }),
    { code: ERROR_CODES.APPROVAL_REQUIRED },
  )
})

test('snapshot actions use revision and fence and become stale after user navigation', async t => {
  const { host, agent } = await fixture(t)
  await host.navigateUser(agent, 'https://example.com')
  const snapshot = await host.snapshot(agent)
  const button = snapshot.nodes.find(node => node.role === 'button')
  const input = snapshot.nodes.find(node => node.role === 'textbox')
  const args = bindingOf(snapshot)
  assert.equal((await host.click(agent, { ...args, nodeId: button.nodeId })).ok, true)
  assert.equal((await host.type(agent, { ...args, nodeId: input.nodeId, text: 'hello' })).ok, true)
  assert.equal((await host.scroll(agent, { ...args, deltaY: 100 })).ok, true)
  assert.equal((await host.press(agent, { ...args, key: 'Enter', code: 'Enter' })).ok, true)
  host.handleCdpEvent({
    sessionId: 'cdp-1',
    method: 'Page.frameNavigated',
    params: { frame: { url: 'https://other.example' } },
  })
  await assert.rejects(host.click(agent, { ...args, nodeId: button.nodeId }), { code: ERROR_CODES.STALE_SNAPSHOT })
})

test('screenshot returns asset metadata and raw bytes without saving DSH attachments', async t => {
  const { host, agent } = await fixture(t)
  const result = await host.screenshot(agent)
  assert.equal(result.asset.mime, 'image/jpeg')
  assert.match(result.asset.sha256, /^[a-f0-9]{64}$/)
  assert.deepEqual([...result.bytes], [0xff, 0xd8, 0xff, 0xd9])
})

test('WebSocket hello binds a live session and user input is serialized', async t => {
  const { host, cdp, agent } = await fixture(t)
  const sent = []
  const ws = { sendText: text => sent.push(JSON.parse(text)) }
  await host.handleWebSocketText(ws, JSON.stringify({ type: 'hello', sessionId: agent.id }))
  assert.equal(ws.sessionId, agent.id)
  assert.equal(sent[0].type, 'status')
  await host.handleWebSocketText(ws, JSON.stringify({ type: 'navigate', url: 'https://example.com' }))
  assert.equal(cdp.url, 'https://example.com/')
  assert.equal(host.sessions.get(agent.id).control, 'agent')
  await host.handleWebSocketText(ws, JSON.stringify({ type: 'input', event: { kind: 'text', text: 'hello' } }))
  assert.equal(host.sessions.get(agent.id).control, 'user')
  assert.ok(cdp.calls.some(call => call.method === 'Input.insertText' && call.params.text === 'hello'))
  await host.handleWebSocketText(ws, JSON.stringify({ type: 'takeControl', sessionId: agent.id }))
  assert.equal(host.sessions.get(agent.id).control, 'user')
  await host.handleWebSocketText(ws, JSON.stringify({ type: 'resumeAgent', sessionId: agent.id }))
  assert.equal(host.sessions.get(agent.id).control, 'agent')
  host.removeWebSocket(ws)
})

test('takeover blocks agent input, invalidates snapshots and resume requires a fresh snapshot', async t => {
  const { host, agent } = await fixture(t)
  await host.open(agent)
  const before = await host.snapshot(agent)
  const args = bindingOf(before)
  const takeover = await host.requestUserTakeover(agent, { reason: 'authentication' })
  assert.deepEqual(takeover, { ok: true, control: 'user', revision: host.sessions.get(agent.id).revision, fence: host.sessions.get(agent.id).fence })
  const status = await host.status(agent)
  assert.equal(status.control, 'user')
  assert.ok(status.generation >= 2)
  await assert.rejects(host.click(agent, { ...args, nodeId: before.nodes[0].nodeId }), { code: ERROR_CODES.USER_CONTROL })
  const resumed = await host.resumeAgent(agent)
  assert.equal(resumed.control, 'agent')
  await assert.rejects(host.click(agent, { ...args, nodeId: before.nodes[0].nodeId }), { code: ERROR_CODES.STALE_SNAPSHOT })
})

test('held keys are released on takeover and turn cleanup', async t => {
  const { host, cdp, agent } = await fixture(t)
  await host.open(agent)
  const snapshot = await host.snapshot(agent)
  const args = bindingOf(snapshot)
  await host.press(agent, { ...args, key: 'Shift', code: 'ShiftLeft', action: 'down' })
  assert.equal(host.sessions.get(agent.id).inputQueue.held.keys.size, 1)
  await host.requestUserTakeover(agent, { reason: 'user_requested' })
  assert.equal(host.sessions.get(agent.id).inputQueue.held.keys.size, 0)
  assert.ok(cdp.calls.some(call => call.method === 'Input.dispatchKeyEvent' && call.params.type === 'keyUp' && call.params.key === 'Shift'))
})

test('status and screencast metadata carry targetId, generation and control', async t => {
  const { host, agent } = await fixture(t)
  const opened = await host.open(agent)
  assert.equal(opened.targetId, 'target-1')
  assert.equal(opened.generation, 1)
  assert.equal(opened.control, 'agent')
  const framePromise = once(host, 'frame')
  host.handleCdpEvent({
    sessionId: 'cdp-1',
    method: 'Page.screencastFrame',
    params: { data: Buffer.from('jpeg').toString('base64'), metadata: { pageScaleFactor: 1 } },
  })
  const [, frame] = await framePromise
  assert.equal(frame.targetId, 'target-1')
  assert.equal(frame.generation, 1)
  assert.equal(frame.control, 'agent')
})

test('disposeSession closes the target and removes all Session state', async t => {
  const { host, cdp, agent } = await fixture(t)
  await host.open(agent)
  await host.disposeSession(agent.id)
  assert.equal(host.sessions.size, 0)
  assert.ok(cdp.calls.some(call => call.method === 'Target.closeTarget'))
  assert.ok(cdp.calls.some(call => call.method === 'Target.disposeBrowserContext' && call.params.browserContextId === 'context-1'))
})
