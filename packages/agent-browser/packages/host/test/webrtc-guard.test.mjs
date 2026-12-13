import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { WEBRTC_GUARD_SCRIPT, installWebRtcGuard, installWebRtcGuardForWorker } from '../src/webrtc-guard.js'
import { CDP_METHOD_ALLOWLIST, CdpPipeClient } from '../src/cdp-pipe.js'
import { ERROR_CODES } from '../src/errors.js'
import { AgentBrowserHost } from '../src/service.js'

class GuardCdp {
  constructor({ failGuard = false } = {}) {
    this.calls = []
    this.failGuard = failGuard
    this.targetSequence = 0
    this.contextSequence = 0
    this.cdpSequence = 0
  }

  async send(method, params = {}, sessionId) {
    this.calls.push({ method, params, sessionId })
    if (this.failGuard && (method === 'Runtime.evaluate' || method === 'Page.addScriptToEvaluateOnNewDocument')) {
      throw new Error('synthetic guard installation failure')
    }
    if (method === 'Target.createBrowserContext') return { browserContextId: `context-${++this.contextSequence}` }
    if (method === 'Target.createTarget') return { targetId: `target-${++this.targetSequence}` }
    if (method === 'Target.attachToTarget') return { sessionId: `cdp-${++this.cdpSequence}` }
    if (method === 'Target.getTargetInfo') return { targetInfo: { url: 'about:blank', title: '' } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'about:blank' } } }
    if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1 }] }
    return {}
  }
}

async function hostFixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-webrtc-guard-'))
  const cdp = new GuardCdp(options)
  const browser = { cdp, async close() {} }
  const agent = { id: options.sessionId ?? 'webrtc-guard-session' }
  const host = new AgentBrowserHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: {
      assetRootDir: path.join(root, 'assets'),
      browserProcessScope: 'shared',
      blockWebRtcScripts: options.blockWebRtcScripts ?? true,
      serviceWorkerPolicy: options.serviceWorkerPolicy ?? 'auto',
    },
    browser,
    logger: { warn() {} },
  })
  await host.init()
  if (options.open !== false) await host.open(agent)
  t.after(async () => {
    await host.dispose().catch(() => {})
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  })
  return { host, cdp, browser, agent }
}

test('WebRTC guard script is idempotent, blocks constructors, and leaves getUserMedia alone', () => {
  const context = vm.createContext({
    DOMException,
    RTCPeerConnection: function OriginalPeerConnection() {},
    webkitRTCPeerConnection: function OriginalWebkitPeerConnection() {},
    WebTransport: function OriginalWebTransport() {},
    getUserMedia: () => 'media-ok',
  })
  vm.runInContext(WEBRTC_GUARD_SCRIPT, context)
  assert.equal(context.__dshAgentBrowserWebRtcBlocked, true)
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport']) {
    assert.throws(() => new context[name]())
  }
  assert.equal(context.getUserMedia(), 'media-ok')
  assert.doesNotThrow(() => vm.runInContext(WEBRTC_GUARD_SCRIPT, context))
})

test('WebRTC guard installer selects page/iframe and worker CDP methods', async () => {
  const calls = []
  const cdp = {
    async send(method, params, sessionId) {
      calls.push({ method, params, sessionId })
      return {}
    },
  }
  for (const type of ['page', 'iframe']) {
    assert.equal(await installWebRtcGuard(cdp, `${type}-session`, type), true)
  }
  for (const type of ['worker', 'shared_worker']) {
    assert.equal(await installWebRtcGuard(cdp, `${type}-session`, type), true)
  }
  await assert.rejects(installWebRtcGuard(cdp, 'service-worker-session', 'service_worker'), /cannot be installed before business code/u)
  assert.equal(calls.filter(call => call.method === 'Page.addScriptToEvaluateOnNewDocument').length, 2)
  assert.equal(calls.filter(call => call.method === 'Runtime.evaluate').length, 2)
  assert.equal(calls.find(call => call.method === 'Page.addScriptToEvaluateOnNewDocument').params.source, WEBRTC_GUARD_SCRIPT)
})

test('WebRTC guard worker evaluation fails closed on exceptionDetails', async () => {
  const cdp = {
    async send() {
      return { exceptionDetails: { text: 'synthetic guard failure' } }
    },
  }
  await assert.rejects(installWebRtcGuardForWorker(cdp, 'worker-session'), /guard evaluation failed/u)
})

test('CDP allowlist declares the WebRTC guard methods and the pipe can send them', async () => {
  assert.equal(CDP_METHOD_ALLOWLIST.has('Page.addScriptToEvaluateOnNewDocument'), true)
  assert.equal(CDP_METHOD_ALLOWLIST.has('Runtime.evaluate'), true)
  const input = new PassThrough()
  const output = new PassThrough()
  const client = new CdpPipeClient({ input, output, timeoutMs: 100 })
  for (const method of ['Page.addScriptToEvaluateOnNewDocument', 'Runtime.evaluate']) {
    const pending = client.send(method, {})
    const raw = input.read()
    const request = JSON.parse(raw.subarray(0, raw.length - 1).toString('utf8'))
    assert.equal(request.method, method)
    output.write(`${JSON.stringify({ id: request.id, result: {} })}\0`)
    await pending
  }
  await assert.rejects(client.send('Runtime.callFunctionOn', {}), { code: ERROR_CODES.CDP_ERROR })
  client.close()
})

test('Host installs the guard on iframe targets before resume', async t => {
  const { host, cdp, browser, agent } = await hostFixture(t)
  const session = host.sessions.get(agent.id)
  cdp.calls.length = 0
  await host.handleAttachedTarget({
    params: {
      sessionId: 'iframe-cdp',
      targetInfo: { type: 'iframe', targetId: 'iframe-target', browserContextId: session.browserContextId },
      waitingForDebugger: true,
    },
  }, browser)
  const installIndex = cdp.calls.findIndex(call => call.method === 'Page.addScriptToEvaluateOnNewDocument' && call.sessionId === 'iframe-cdp')
  const resumeIndex = cdp.calls.findIndex(call => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'iframe-cdp')
  assert.ok(installIndex >= 0)
  assert.ok(resumeIndex > installIndex)
})

test('Host evaluates the guard in workers before resume and skips unsupported Fetch/auto-attach calls', async t => {
  const { host, cdp, browser, agent } = await hostFixture(t)
  const session = host.sessions.get(agent.id)
  for (const type of ['worker', 'shared_worker']) {
    const childSessionId = `${type.replaceAll('_', '-')}-cdp`
    cdp.calls.length = 0
    await host.handleAttachedTarget({
      params: {
        sessionId: childSessionId,
        targetInfo: { type, targetId: `${type}-target`, browserContextId: session.browserContextId },
        waitingForDebugger: true,
      },
    }, browser)
    const evaluateIndex = cdp.calls.findIndex(call => call.method === 'Runtime.evaluate' && call.sessionId === childSessionId)
    const resumeIndex = cdp.calls.findIndex(call => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === childSessionId)
    assert.ok(evaluateIndex >= 0)
    assert.ok(resumeIndex > evaluateIndex)
    assert.equal(cdp.calls.some(call => call.method === 'Fetch.enable' && call.sessionId === childSessionId), false)
    assert.equal(cdp.calls.some(call => call.method === 'Target.setAutoAttach' && call.sessionId === childSessionId), false)
  }
})

test('Host blocks ServiceWorker targets by default without resuming business code', async t => {
  const { host, cdp, browser, agent } = await hostFixture(t)
  const session = host.sessions.get(agent.id)
  cdp.calls.length = 0
  const denials = []
  host.on('policy-denial', (sessionId, denial) => denials.push({ sessionId, denial }))
  await host.handleAttachedTarget({
    params: {
      sessionId: 'blocked-service-worker-cdp',
      targetInfo: { type: 'service_worker', targetId: 'blocked-service-worker-target', browserContextId: session.browserContextId },
      waitingForDebugger: true,
    },
  }, browser)
  assert.equal(cdp.calls.some(call => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'blocked-service-worker-cdp'), false)
  assert.equal(cdp.calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'blocked-service-worker-target'), true)
  assert.equal(denials.length, 1)
  assert.equal(host.sessions.get(agent.id).status.capabilities.serviceWorkerPolicy, 'blocked')
})

test('Host fails closed for ServiceWorker under allow policy when no firewall can replace the script guard', async t => {
  const { host, cdp, browser, agent } = await hostFixture(t, { serviceWorkerPolicy: 'allow' })
  const session = host.sessions.get(agent.id)
  cdp.calls.length = 0
  await host.handleAttachedTarget({
    params: {
      sessionId: 'unguardable-service-worker-cdp',
      targetInfo: { type: 'service_worker', targetId: 'unguardable-service-worker-target', browserContextId: session.browserContextId },
      waitingForDebugger: true,
    },
  }, browser)
  assert.equal(cdp.calls.some(call => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'unguardable-service-worker-cdp'), false)
  assert.equal(cdp.calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'unguardable-service-worker-target'), true)
  assert.equal(host.sessions.get(agent.id).status.capabilities.serviceWorkerPolicy, 'blocked')
})

test('Host resumes ServiceWorker under allow policy when both firewall fallback and script guard are disabled', async t => {
  const { host, cdp, browser, agent } = await hostFixture(t, { serviceWorkerPolicy: 'allow', blockWebRtcScripts: false })
  const session = host.sessions.get(agent.id)
  cdp.calls.length = 0
  await host.handleAttachedTarget({
    params: {
      sessionId: 'allowed-service-worker-cdp',
      targetInfo: { type: 'service_worker', targetId: 'allowed-service-worker-target', browserContextId: session.browserContextId },
      waitingForDebugger: true,
    },
  }, browser)
  assert.equal(cdp.calls.some(call => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'allowed-service-worker-cdp'), true)
  assert.equal(cdp.calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'allowed-service-worker-target'), false)
  assert.equal(host.sessions.get(agent.id).status.capabilities.serviceWorkerPolicy, 'allowed')
})

test('Host closes an attached target without resume when guard installation fails', async t => {
  const { host, cdp, browser, agent } = await hostFixture(t)
  const session = host.sessions.get(agent.id)
  cdp.calls.length = 0
  cdp.failGuard = true
  const denials = []
  host.on('policy-denial', (sessionId, denial) => denials.push({ sessionId, denial }))
  await host.handleAttachedTarget({
    params: {
      sessionId: 'failed-worker-cdp',
      targetInfo: { type: 'worker', targetId: 'failed-worker-target', browserContextId: session.browserContextId },
      waitingForDebugger: true,
    },
  }, browser)
  assert.equal(cdp.calls.some(call => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'failed-worker-cdp'), false)
  assert.equal(cdp.calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'failed-worker-target'), true)
  assert.equal(denials.length, 1)
  assert.equal(denials[0].sessionId, agent.id)
})

test('Host fails Session creation closed when the main-page guard cannot be installed', async t => {
  const { host, agent } = await hostFixture(t, { failGuard: true, open: false })
  await assert.rejects(host.open(agent))
  assert.equal(host.sessions.has(agent.id), false)
})

test('Host can disable the script guard and reports UNVER', async t => {
  const { host, cdp, agent } = await hostFixture(t, { blockWebRtcScripts: false })
  assert.equal(cdp.calls.some(call => call.method === 'Page.addScriptToEvaluateOnNewDocument'), false)
  assert.equal(host.sessions.get(agent.id).webrtcGuardActive, false)
  assert.equal(host.sessions.get(agent.id).status.capabilities.webrtcPolicy, 'UNVER')
  assert.equal(host.sessions.get(agent.id).status.capabilities.serviceWorkerPolicy, 'blocked')
})
