import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { AgentBrowserHost } from '../src/service.js'
import { AssetStore } from '../src/assets.js'
import { CdpPipeClient } from '../src/cdp-pipe.js'
import { ERROR_CODES, HostError } from '../src/errors.js'
import { errorMessage, navigationActionHash } from '../src/protocol.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(5)
  }
  assert.fail('condition did not become true before the deadline')
}

class FakeCdp {
  constructor(options = {}) {
    this.calls = []
    this.url = options.url ?? 'about:blank'
    this.title = options.title ?? ''
    this.nodesBySession = options.nodesBySession ?? new Map()
    this.attributesBySession = options.attributesBySession ?? new Map()
    this.defaultNodes = options.nodes ?? [
      { role: { value: 'button' }, name: { value: 'Submit' }, backendDOMNodeId: 1 },
      { role: { value: 'textbox' }, name: { value: 'Message' }, backendDOMNodeId: 2 },
    ]
    this.defaultAttributes = options.attributes ?? {}
    this.emitLoad = options.emitLoad ?? true
    this.finalUrl = options.finalUrl
    this.history = options.history ?? { currentIndex: 0, entries: [{ id: 1 }] }
    this.onSend = options.onSend
    this.boxModel = options.boxModel
    this.onLoad = undefined
    this.targetSequence = 0
    this.contextSequence = 0
    this.cdpSequence = 0
  }

  async send(method, params = {}, sessionId, signal) {
    this.calls.push({ method, params, sessionId })
    signal?.throwIfAborted()
    await this.onSend?.(method, params, sessionId, signal)
    if (method === 'Target.createBrowserContext') return { browserContextId: `context-${++this.contextSequence}` }
    if (method === 'Target.createTarget') return { targetId: `target-${++this.targetSequence}` }
    if (method === 'Target.attachToTarget') return { sessionId: `cdp-${++this.cdpSequence}` }
    if (method === 'Target.getTargetInfo') return { targetInfo: { url: this.url, title: this.title } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame', url: this.url } } }
    if (method === 'Page.getNavigationHistory') return this.history
    if (method === 'Page.navigate') {
      this.url = this.finalUrl ?? params.url
      if (this.emitLoad) queueMicrotask(() => this.onLoad?.(sessionId))
      return { frameId: 'main-frame' }
    }
    if (method === 'Accessibility.getFullAXTree') {
      return { nodes: this.nodesBySession.get(sessionId) ?? this.defaultNodes }
    }
    if (method === 'DOM.describeNode') {
      const byNode = this.attributesBySession.get(sessionId) ?? this.defaultAttributes
      return { node: { attributes: byNode[params.backendNodeId] ?? [] } }
    }
    if (method === 'DOM.getBoxModel') return this.boxModel?.(params, this.calls) ?? { model: { content: [0, 0, 10, 0, 10, 20, 0, 20] } }
    if (method === 'Page.captureScreenshot') {
      return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') }
    }
    return {}
  }
}

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-020-'))
  const cdp = options.cdp ?? new FakeCdp(options)
  const browser = options.browser ?? { cdp, async close() {} }
  const agent = { id: options.sessionId ?? 'session-020' }
  const agents = new Map([[agent.id, agent]])
  const host = new AgentBrowserHost({
    agents,
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    approval: options.approval,
    config: {
      assetRootDir: path.join(root, 'assets'),
      navigationTimeoutMs: 50,
      width: 800,
      height: 600,
      browserProcessScope: 'shared',
      ...options.config,
    },
    browser,
    dnsLookup: options.dnsLookup ?? (async () => [{ address: '93.184.216.34', family: 4 }]),
    logger: { warn() {} },
  })
  cdp.onLoad = sessionId => {
    const session = sessionId ? host.sessionsByCdp.get(sessionId) : host.sessions.get(agent.id)
    if (session) host.handleCdpEvent({ sessionId: session.cdpSessionId, method: 'Page.loadEventFired', params: {} }, browser)
  }
  await host.init()
  t.after(async () => {
    await host.dispose().catch(() => {})
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  })
  return { host, cdp, browser, agent, root }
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

async function pauseRequest({ host, cdp, browser, session, requestId, url, resourceType = 'Script', extra = {} }) {
  host.handleCdpEvent({
    sessionId: session.cdpSessionId,
    method: 'Fetch.requestPaused',
    params: {
      requestId,
      resourceType,
      frameId: 'main-frame',
      request: { url },
      ...extra,
    },
  }, browser)
  await waitFor(() => cdp.calls.some(call =>
    (call.method === 'Fetch.failRequest' || call.method === 'Fetch.continueRequest' || call.method === 'Fetch.continueResponse')
    && call.params.requestId === requestId))
  return cdp.calls.find(call =>
    (call.method === 'Fetch.failRequest' || call.method === 'Fetch.continueRequest' || call.method === 'Fetch.continueResponse')
    && call.params.requestId === requestId)
}

test('AB-020 user control blocks observation by default and status remains available', async t => {
  const { host, cdp, agent } = await fixture(t)
  await host.open(agent)
  await host.snapshot(agent)
  await host.requestUserTakeover(agent, { reason: 'user_requested' })
  assert.equal((await host.status(agent)).control, 'user')
  await assert.rejects(host.snapshot(agent), { code: ERROR_CODES.USER_CONTROL })
  await assert.rejects(host.screenshot(agent), { code: ERROR_CODES.USER_CONTROL })
  await assert.rejects(host.open(agent), { code: ERROR_CODES.USER_CONTROL })
  assert.equal(cdp.calls.filter(call => call.method === 'Page.captureScreenshot').length, 0)
})

test('AB-020 observation can be explicitly allowed during user control', async t => {
  const { host, agent } = await fixture(t, { config: { allowObservationDuringUserControl: true } })
  await host.open(agent)
  await host.requestUserTakeover(agent, { reason: 'authentication' })
  assert.equal((await host.snapshot(agent)).sessionId, agent.id)
  const shot = await host.screenshot(agent)
  assert.equal(shot.mime, 'image/jpeg')
})

test('AB-020 status and snapshot redact URL details by default and expose capabilities', async t => {
  const { host, cdp, agent } = await fixture(t)
  await host.open(agent)
  cdp.url = 'https://example.com/private/path?token=secret-value#fragment-secret'
  cdp.history = { currentIndex: 1, entries: [{ id: 1 }, { id: 2 }, { id: 3 }] }
  await host.refreshStatus(host.sessions.get(agent.id))
  const status = await host.status(agent)
  assert.equal(status.url, 'https://example.com/private/path')
  assert.deepEqual(status.approvedOrigins, [])
  assert.deepEqual(status.capabilities.back, true)
  assert.deepEqual(status.capabilities.forward, true)
  assert.equal(status.capabilities.websocketPolicy, 'UNVER')
  assert.equal(status.capabilities.webrtcPolicy, 'script-blocked')
  assert.equal(status.capabilities.firewallPolicy, 'UNVER')
  assert.equal(status.capabilities.serviceWorkerPolicy, 'blocked')
  assert.equal(host.sessions.get(agent.id).webrtcGuardActive, true)
  assert.ok(cdp.calls.some(call => call.method === 'Page.addScriptToEvaluateOnNewDocument' && call.sessionId === host.sessions.get(agent.id).cdpSessionId))
  assert.equal(status.targetId, 'target-1')
  assert.equal(status.generation, 1)
  assert.equal((await host.status(agent, undefined, { includeUrlDetails: true })).url, cdp.url)
  assert.equal((await host.status(agent, { includeUrlDetails: true })).url, cdp.url)
  assert.equal((await host.snapshot(agent)).url, 'https://example.com/private/path')
  assert.equal((await host.snapshot(agent, undefined, { includeUrlDetails: true })).url, cdp.url)

  const sent = []
  const ws = { sendText: text => { sent.push(JSON.parse(text)); return true } }
  await host.handleWebSocketText(ws, JSON.stringify({ type: 'hello', sessionId: agent.id, receiveFrames: false }))
  assert.equal(sent[0].url, 'https://example.com/private/path')
  assert.deepEqual(sent[0].capabilities.back, true)
})

test('AB-020 file inputs are marked blocked and Host refuses click/type', async t => {
  const nodes = [{ role: { value: 'textbox' }, name: { value: 'Upload document' }, backendDOMNodeId: 1 }]
  const cdp = new FakeCdp({ nodes, attributes: { 1: ['type', 'file'] } })
  const { host, agent } = await fixture(t, { cdp })
  await host.open(agent)
  const snapshot = await host.snapshot(agent)
  assert.equal(snapshot.nodes[0].blocked, true)
  await assert.rejects(host.click(agent, { ...bindingOf(snapshot), nodeId: snapshot.nodes[0].nodeId }), { code: 'INPUT_BLOCKED' })
  await assert.rejects(host.type(agent, { ...bindingOf(snapshot), nodeId: snapshot.nodes[0].nodeId, text: '/tmp/secret' }), { code: 'INPUT_BLOCKED' })
  assert.equal(cdp.calls.some(call => call.method === 'DOM.focus' || call.method.startsWith('Input.')), false)
  assert.ok(cdp.calls.some(call => call.method === 'Page.setInterceptFileChooserDialog' && call.params.enabled === true))
})

test('AB-020 credential scan is non-truncated and fails closed before capture', async t => {
  const nodes = Array.from({ length: 1005 }, (_, index) => ({
    role: { value: 'textbox' },
    name: { value: index === 1004 ? 'Recovery code' : `Field ${index}` },
    backendDOMNodeId: index + 1,
  }))
  const cdp = new FakeCdp({ nodes, attributes: { 1005: ['autocomplete', 'one-time-code'] } })
  const { host, agent, root } = await fixture(t, { cdp })
  await host.open(agent)
  await assert.rejects(host.screenshot(agent), { code: ERROR_CODES.CREDENTIAL_VISIBLE })
  assert.equal(cdp.calls.filter(call => call.method === 'Page.captureScreenshot').length, 0)
  assert.deepEqual(await fs.readdir(path.join(root, 'assets')), [])
})

test('AB-020 ordinary documentation text mentioning token/payment does not block screenshots', async t => {
  const nodes = [{ role: { value: 'text' }, name: { value: 'API token documentation and payment methods' }, backendDOMNodeId: 1 }]
  const cdp = new FakeCdp({ nodes })
  const { host, agent } = await fixture(t, { cdp })
  await host.open(agent)
  const snapshot = await host.snapshot(agent)
  assert.equal(snapshot.nodes[0].credential, false)
  const shot = await host.screenshot(agent)
  assert.equal(shot.mime, 'image/jpeg')
})

test('AB-020 static private-key material still fails closed', async t => {
  const nodes = [{ role: { value: 'text' }, name: { value: '-----BEGIN PRIVATE KEY-----' }, backendDOMNodeId: 1 }]
  const cdp = new FakeCdp({ nodes })
  const { host, agent } = await fixture(t, { cdp })
  await host.open(agent)
  await assert.rejects(host.screenshot(agent), { code: ERROR_CODES.CREDENTIAL_VISIBLE })
  assert.equal(cdp.calls.filter(call => call.method === 'Page.captureScreenshot').length, 0)
})

test('AB-020 credential scan covers attached child frames', async t => {
  const childNodes = [{ role: { value: 'textbox' }, name: { value: 'Passport number' }, backendDOMNodeId: 9 }]
  const cdp = new FakeCdp({ nodesBySession: new Map([['child-cdp', childNodes]]) })
  const { host, agent } = await fixture(t, { cdp })
  await host.open(agent)
  const session = host.sessions.get(agent.id)
  session.childCdpSessions.add('child-cdp')
  host.sessionsByCdp.set('child-cdp', session)
  await assert.rejects(host.screenshot(agent), { code: ERROR_CODES.CREDENTIAL_VISIBLE })
  assert.equal(cdp.calls.filter(call => call.method === 'Page.captureScreenshot').length, 0)
  assert.ok(cdp.calls.some(call => call.method === 'Accessibility.getFullAXTree' && call.sessionId === 'child-cdp'))
})

test('AB-020 credential scan fails closed on inspection errors and revision changes', async t => {
  const errorCdp = new FakeCdp({
    onSend(method, params) {
      if (method === 'DOM.describeNode' && params.backendNodeId === 2) throw new Error('synthetic inspection failure')
    },
  })
  const errorFixture = await fixture(t, { cdp: errorCdp })
  await errorFixture.host.open(errorFixture.agent)
  await assert.rejects(errorFixture.host.screenshot(errorFixture.agent), { code: ERROR_CODES.CREDENTIAL_VISIBLE })

  let revisionHost
  const revisionCdp = new FakeCdp({
    onSend(method) {
      if (method === 'Accessibility.getFullAXTree' && revisionHost) {
        const session = revisionHost.sessions.get(revisionHost.agents.keys().next().value)
        revisionHost.invalidateSnapshot(session)
      }
    },
  })
  const revisionFixture = await fixture(t, { cdp: revisionCdp })
  revisionHost = revisionFixture.host
  await revisionFixture.host.open(revisionFixture.agent)
  await assert.rejects(revisionFixture.host.screenshot(revisionFixture.agent), { code: ERROR_CODES.CREDENTIAL_VISIBLE })
})

test('AB-020 normal screenshots return expiring temporary asset paths', async t => {
  const { host, agent, root } = await fixture(t)
  await host.open(agent)
  const shot = await host.screenshot(agent)
  assert.equal(shot.mime, 'image/jpeg')
  assert.equal(typeof shot.path, 'string')
  assert.equal(shot.path, shot.asset.path)
  assert.equal(shot.bytes.length, shot.asset.bytes)
  assert.ok(shot.expiresAt > Date.now())
  assert.equal((await fs.stat(shot.path)).size, shot.asset.bytes)
  assert.equal(path.dirname(shot.path), path.join(root, 'assets'))
  assert.deepEqual(await host.readAsset(shot.asset), shot.bytes)
})

test('AB-020 private navigation is blocked by default and exact allowlisted origins work', async t => {
  const blocked = await fixture(t)
  await blocked.host.open(blocked.agent)
  for (const url of ['http://127.0.0.1/private', 'http://[::1]/private', 'http://[::ffff:127.0.0.1]/private', 'http://169.254.169.254/latest/meta-data', 'http://[fd00:ec2::254]/', 'http://2130706433/']) {
    await assert.rejects(blocked.host.navigateUser(blocked.agent, url), { code: ERROR_CODES.ORIGIN_DENIED })
  }
  assert.equal(blocked.cdp.calls.filter(call => call.method === 'Page.navigate').length, 0)

  const allowed = await fixture(t, { config: { allowedPrivateOrigins: ['http://127.0.0.1:8080'] } })
  await allowed.host.open(allowed.agent)
  const status = await allowed.host.navigateUser(allowed.agent, 'http://127.0.0.1:8080/private')
  assert.equal(status.url, 'http://127.0.0.1:8080/private')
})

test('AB-020 Fetch policy covers every resource type and block-sensitive subresources', async t => {
  const { host, cdp, browser, agent } = await fixture(t, { config: { blockedOrigins: ['https://blocked.test'] } })
  await host.open(agent)
  const session = host.sessions.get(agent.id)
  const enable = cdp.calls.find(call => call.method === 'Fetch.enable' && call.sessionId === session.cdpSessionId)
  assert.ok(enable.params.patterns.some(pattern => pattern.resourceType === undefined))
  assert.equal((await pauseRequest({ host, cdp, browser, session, requestId: 'dsh', url: 'https://dsh.local/secret' })).method, 'Fetch.failRequest')
  assert.equal((await pauseRequest({ host, cdp, browser, session, requestId: 'blocked', url: 'https://blocked.test/x.js' })).method, 'Fetch.failRequest')
  assert.equal((await pauseRequest({ host, cdp, browser, session, requestId: 'private', url: 'http://10.0.0.8/x.js' })).method, 'Fetch.failRequest')
  assert.equal((await pauseRequest({ host, cdp, browser, session, requestId: 'data', url: 'data:text/javascript,alert(1)' })).method, 'Fetch.failRequest')
  assert.equal((await pauseRequest({ host, cdp, browser, session, requestId: 'public', url: 'https://cdn.example/x.js' })).method, 'Fetch.continueRequest')
})

test('AB-020 approval policy never auto-allows only policy-safe public origins', async t => {
  const approval = { config: { policy: 'never' }, overrideOf: () => undefined }
  const { host, agent } = await fixture(t, { approval })
  await host.open(agent)
  const status = await host.navigate(agent, { url: 'https://public.test/', expectedOrigin: 'https://public.test' })
  assert.equal(status.url, 'https://public.test/')
  assert.deepEqual(status.approvedOrigins, ['https://public.test'])
  await assert.rejects(host.navigate(agent, { url: 'http://127.0.0.1/private', expectedOrigin: 'http://127.0.0.1' }), { code: ERROR_CODES.ORIGIN_DENIED })
  await assert.rejects(host.navigate(agent, { url: 'https://dsh.local/private', expectedOrigin: 'https://dsh.local' }), { code: ERROR_CODES.NAVIGATION_BLOCKED })
})

test('AB-020 approval session overrides are authoritative for token requirements', async t => {
  const askOverride = { config: { policy: 'never' }, overrideOf: () => 'ask' }
  const ask = await fixture(t, { approval: askOverride })
  await ask.host.open(ask.agent)
  await assert.rejects(ask.host.navigate(ask.agent, { url: 'https://public.test/', expectedOrigin: 'https://public.test' }), { code: ERROR_CODES.APPROVAL_REQUIRED })

  const neverOverride = { config: { policy: 'ask' }, overrideOf: () => 'never' }
  const never = await fixture(t, { approval: neverOverride })
  await never.host.open(never.agent)
  const status = await never.host.navigate(never.agent, { url: 'https://public.test/', expectedOrigin: 'https://public.test' })
  assert.deepEqual(status.approvedOrigins, ['https://public.test'])
})

test('AB-020 DNS rebinding to private addresses is denied and explicitly allowed origins bypass it', async t => {
  let lookups = 0
  const dnsLookup = async () => {
    lookups += 1
    return [{ address: '127.0.0.1', family: 4 }]
  }
  const blocked = await fixture(t, { dnsLookup })
  await blocked.host.open(blocked.agent)
  await assert.rejects(blocked.host.navigateUser(blocked.agent, 'https://rebind.test/'), { code: ERROR_CODES.ORIGIN_DENIED })
  assert.equal(lookups, 1)
  assert.equal(blocked.cdp.calls.filter(call => call.method === 'Page.navigate').length, 0)

  lookups = 0
  const allowed = await fixture(t, { dnsLookup, config: { allowedPrivateOrigins: ['https://rebind.test'] } })
  await allowed.host.open(allowed.agent)
  const status = await allowed.host.navigateUser(allowed.agent, 'https://rebind.test/')
  assert.equal(status.url, 'https://rebind.test/')
  assert.equal(lookups, 0)
})

test('AB-020 egress policy canonicalizes allowed origins for absolute-form and CONNECT targets', async t => {
  const { host } = await fixture(t, { config: { allowedPrivateOrigins: ['http://example.com:80/'] } })
  const absolute = await host.egressPolicy({
    hostname: 'example.com',
    origin: 'http://example.com',
    origins: ['http://example.com'],
    policyUrl: 'http://example.com/',
  })
  assert.deepEqual(absolute.addresses, ['93.184.216.34'])

  const connect = await host.egressPolicy({
    hostname: 'example.com',
    origin: 'https://example.com',
    origins: ['https://example.com', 'http://example.com'],
    policyUrl: 'https://example.com/',
  })
  assert.deepEqual(connect.addresses, ['93.184.216.34'])
})

test('AB-020 DNS policy caches successful public hostname resolution', async t => {
  let lookups = 0
  const dnsLookup = async () => {
    lookups += 1
    return [{ address: '93.184.216.34', family: 4 }]
  }
  const { host, cdp, browser, agent } = await fixture(t, { dnsLookup })
  await host.open(agent)
  const session = host.sessions.get(agent.id)
  session.control = 'user'
  assert.equal((await pauseRequest({ host, cdp, browser, session, requestId: 'dns-1', url: 'https://cached.test/', resourceType: 'Document' })).method, 'Fetch.continueRequest')
  assert.equal((await pauseRequest({ host, cdp, browser, session, requestId: 'dns-2', url: 'https://cached.test/', resourceType: 'Document' })).method, 'Fetch.continueRequest')
  assert.equal(lookups, 1)
})

test('AB-020 same-origin subresource policy and redirects fail closed', async t => {
  const { host, cdp, browser, agent } = await fixture(t, { config: { subresourcePolicy: 'same-origin' } })
  await host.open(agent)
  const session = host.sessions.get(agent.id)
  session.status.origin = 'https://example.com'
  session.status.url = 'https://example.com/'
  assert.equal((await pauseRequest({ host, cdp, browser, session, requestId: 'cross', url: 'https://cdn.example/x.js' })).method, 'Fetch.failRequest')
  assert.equal((await pauseRequest({ host, cdp, browser, session, requestId: 'same', url: 'https://example.com/x.js' })).method, 'Fetch.continueRequest')
  assert.equal((await pauseRequest({
    host, cdp, browser, session, requestId: 'redirect', url: 'https://example.com/x.js',
    extra: { responseStatusCode: 302, responseHeaders: [{ name: 'Location', value: 'http://127.0.0.1/private' }] },
  })).method, 'Fetch.failRequest')
})

test('AB-020 popup targets are closed by default before debugger resume', async t => {
  const { host, cdp, browser, agent } = await fixture(t)
  await host.open(agent)
  const session = host.sessions.get(agent.id)
  const pageAutoAttach = cdp.calls.find(call => call.method === 'Target.setAutoAttach' && call.sessionId === session.cdpSessionId)
  assert.ok(pageAutoAttach?.params.filter?.some(entry => entry.type === 'page' && entry.exclude === false))
  host.handleCdpEvent({
    sessionId: session.cdpSessionId,
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 'popup-cdp',
      targetInfo: { type: 'page', targetId: 'popup-target', browserContextId: session.browserContextId },
      waitingForDebugger: true,
    },
  }, browser)
  await waitFor(() => cdp.calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'popup-target'))
  assert.equal(cdp.calls.some(call => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'popup-cdp'), false)
})

test('AB-020 popup targets receive policy when popups are explicitly allowed', async t => {
  const { host, cdp, browser, agent } = await fixture(t, { config: { blockPopups: false } })
  await host.open(agent)
  const session = host.sessions.get(agent.id)
  host.handleCdpEvent({
    sessionId: session.cdpSessionId,
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 'popup-cdp',
      targetInfo: { type: 'page', targetId: 'popup-target', browserContextId: session.browserContextId },
      waitingForDebugger: true,
    },
  }, browser)
  await waitFor(() => cdp.calls.some(call => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'popup-cdp'))
  assert.equal(cdp.calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'popup-target'), false)
  assert.ok(cdp.calls.some(call => call.method === 'Fetch.enable' && call.sessionId === 'popup-cdp'))
})

test('AB-020 downloads are denied and JavaScript dialogs are dismissed', async t => {
  const { host, cdp, browser, agent } = await fixture(t)
  await host.open(agent)
  const session = host.sessions.get(agent.id)
  assert.ok(cdp.calls.some(call => call.method === 'Page.setDownloadBehavior' && call.params.behavior === 'deny'))
  host.handleCdpEvent({
    sessionId: session.cdpSessionId,
    method: 'Page.javascriptDialogOpening',
    params: { type: 'confirm', message: 'sensitive dialog text' },
  }, browser)
  await waitFor(() => cdp.calls.some(call => call.method === 'Page.handleJavaScriptDialog' && call.sessionId === session.cdpSessionId))
  const dismiss = cdp.calls.find(call => call.method === 'Page.handleJavaScriptDialog' && call.sessionId === session.cdpSessionId)
  assert.equal(dismiss.params.accept, false)
  assert.equal(dismiss.params.promptText, '')
})

test('AB-020 AssetStore reconciles orphans, expiry, and LRU disk budget', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-assets-020-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  const old = Date.now() - 60_000
  const freshA = Date.now() - 20_000
  const freshB = Date.now() - 10_000
  await fs.writeFile(path.join(root, 'expired'), jpeg)
  await fs.utimes(path.join(root, 'expired'), new Date(old), new Date(old))
  await fs.writeFile(path.join(root, 'fresh-a'), jpeg)
  await fs.writeFile(path.join(root, 'fresh-b'), jpeg)
  await fs.utimes(path.join(root, 'fresh-a'), new Date(freshA), new Date(freshA))
  await fs.utimes(path.join(root, 'fresh-b'), new Date(freshB), new Date(freshB))
  await fs.writeFile(path.join(root, 'orphan.txt'), 'not an image')
  const store = new AssetStore({ rootDir: root, maxBytes: 8, ttlMs: 30_000 })
  await store.init()
  assert.equal(store.records.has('expired'), false)
  assert.equal(store.records.has('orphan.txt'), false)
  assert.equal(store.records.size, 2)
  assert.ok([...store.records.values()].reduce((total, record) => total + record.asset.bytes, 0) <= 8)
  const stored = await store.put({ data: jpeg, mime: 'image/jpeg', name: 'new.jpg' })
  assert.equal(stored.asset.bytes, 4)
  assert.ok([...store.records.values()].reduce((total, record) => total + record.asset.bytes, 0) <= 8)
  await store.close()
})

test('AB-020 aborted asset writes leave no file behind', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-assets-abort-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const store = new AssetStore({ rootDir: root, maxBytes: 1024, ttlMs: 60_000 })
  await store.init()
  const controller = new AbortController()
  const pending = store.put({ data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), mime: 'image/jpeg', name: 'abort.jpg' }, controller.signal)
  controller.abort()
  await assert.rejects(pending, { code: ERROR_CODES.CANCELLED })
  assert.deepEqual(await fs.readdir(root), [])
  await store.close()
})

test('AB-020 CDP send aborts pending calls and ignores late responses', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const client = new CdpPipeClient({ input, output, timeoutMs: 1_000 })
  const controller = new AbortController()
  const pending = client.send('Page.enable', {}, 'cdp-1', controller.signal)
  const raw = input.read()
  const request = JSON.parse(raw.subarray(0, raw.length - 1).toString('utf8'))
  controller.abort()
  await assert.rejects(pending, { code: ERROR_CODES.CANCELLED })
  output.write(`${JSON.stringify({ id: request.id, result: {} })}\0`)
  await sleep(5)
  assert.equal(client.pending.size, 0)
  client.close()
})

test('AB-020 WebSocket removal releases held inputs idempotently', async t => {
  const { host, cdp, agent } = await fixture(t)
  await host.open(agent)
  const snapshot = await host.snapshot(agent)
  await host.press(agent, { ...bindingOf(snapshot), key: 'Shift', code: 'ShiftLeft', action: 'down' })
  assert.equal(host.sessions.get(agent.id).inputQueue.held.keys.size, 1)
  const ws = { sessionId: agent.id, receiveFrames: true, sendText() { return true } }
  host.removeWebSocket(ws)
  host.removeWebSocket(ws)
  await waitFor(() => cdp.calls.some(call => call.method === 'Input.dispatchKeyEvent' && call.params.type === 'keyUp'))
  assert.equal(host.sessions.get(agent.id).inputQueue.held.keys.size, 0)
  assert.equal(cdp.calls.filter(call => call.method === 'Input.dispatchKeyEvent' && call.params.type === 'keyUp' && call.params.key === 'Shift').length, 1)
})

test('AB-020 aborted turn cleanup still releases held inputs', async t => {
  const { host, cdp, agent } = await fixture(t)
  await host.open(agent)
  const snapshot = await host.snapshot(agent)
  await host.press(agent, { ...bindingOf(snapshot), key: 'Shift', code: 'ShiftLeft', action: 'down' })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(host.releaseSessionInputs(agent.id, controller.signal), { code: ERROR_CODES.CANCELLED })
  assert.equal(host.sessions.get(agent.id).inputQueue.held.keys.size, 0)
  assert.ok(cdp.calls.some(call => call.method === 'Input.dispatchKeyEvent' && call.params.type === 'keyUp'))
})

test('AB-020 navigation timeout returns a stable timeout error', async t => {
  const cdp = new FakeCdp({ emitLoad: false })
  const { host, agent } = await fixture(t, { cdp })
  await host.open(agent)
  await assert.rejects(host.navigateUser(agent, 'https://example.com/'), { code: 'NAVIGATION_TIMEOUT' })
})

test('AB-020 user navigation approval follows the final redirect origin only', async t => {
  const cdp = new FakeCdp({ finalUrl: 'https://final.test/end' })
  const { host, agent } = await fixture(t, { cdp })
  await host.open(agent)
  const status = await host.navigateUser(agent, 'https://initial.test/start')
  assert.equal(status.url, 'https://final.test/end')
  assert.deepEqual(status.approvedOrigins, ['https://final.test'])
  assert.equal(host.approvedOrigins.get(agent.id).has('https://initial.test'), false)
})

test('AB-020 Host emits navigation events with source and canonical origin', async t => {
  const { host, agent } = await fixture(t)
  await host.open(agent)
  const navigation = once(host, 'navigation')
  await host.navigateUser(agent, 'https://example.com/path?q=1')
  const [sessionId, source, url, origin] = await navigation
  assert.equal(sessionId, agent.id)
  assert.equal(source, 'user')
  assert.equal(url, 'https://example.com/path?q=1')
  assert.equal(origin, 'https://example.com')
})

test('AB-020 Host events are forwarded to Cordis and detached on cleanup', async () => {
  const { bindHostEvents } = await import('../src/lifecycle.js')
  assert.equal(typeof bindHostEvents, 'function')
  const emitted = []
  const ctx = { emit(...args) { emitted.push(args) } }
  const host = new EventEmitter()
  const dispose = bindHostEvents(ctx, host)
  host.emit('control', 's1', 'user', 'user_input')
  host.emit('navigation', 's1', 'user', 'https://example.com/?q=1', 'https://example.com')
  const crash = new Error('synthetic crash')
  host.emit('crash', crash)
  assert.deepEqual(emitted, [
    ['agent-browser/control', { sessionId: 's1', control: 'user', reason: 'user_input' }],
    ['agent-browser/navigation', { sessionId: 's1', source: 'user', url: 'https://example.com/?q=1', origin: 'https://example.com' }],
    ['agent-browser/crash', { error: crash }],
  ])
  dispose()
  host.emit('control', 's1', 'agent', 'resumeAgent')
  assert.equal(emitted.length, 3)
})

test('AB-020 stale agent disposal cannot dispose a replacement Agent session', async () => {
  const { shouldDisposeAgentSession } = await import('../src/lifecycle.js')
  assert.equal(typeof shouldDisposeAgentSession, 'function')
  const oldAgent = { id: 'same-session' }
  const replacement = { id: 'same-session' }
  const agents = new Map([[oldAgent.id, oldAgent]])
  assert.equal(shouldDisposeAgentSession(agents, oldAgent), true)
  agents.set(oldAgent.id, replacement)
  assert.equal(shouldDisposeAgentSession(agents, oldAgent), false)
  agents.delete(oldAgent.id)
  assert.equal(shouldDisposeAgentSession(agents, oldAgent), true)
})

test('AB-020 external errors expose stable codes without raw CDP details', () => {
  const message = errorMessage('s1', new HostError(ERROR_CODES.CDP_ERROR, 'secret /home/tester/private/file and CDP detail'))
  assert.equal(message.code, ERROR_CODES.CDP_ERROR)
  assert.doesNotMatch(message.message, /secret|home\/tester|CDP detail/u)
})

test('AB-020 session process scope isolates crash and dispose domains', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-process-020-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  class FactoryHost extends AgentBrowserHost {
    constructor(options) {
      super(options)
      this.createdBrowsers = []
      this.closedBrowsers = []
    }
    createBrowser(agent) {
      const owner = this
      const cdp = new FakeCdp()
      const browser = {
        cdp,
        async start() { return browser },
        async close() { owner.closedBrowsers.push(agent.id) },
      }
      this.createdBrowsers.push({ agent, browser })
      return browser
    }
  }
  const first = { id: 'process-first' }
  const second = { id: 'process-second' }
  const host = new FactoryHost({
    agents: new Map([[first.id, first], [second.id, second]]),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: { assetRootDir: path.join(root, 'assets'), navigationTimeoutMs: 50, egressProxy: false },
    logger: { warn() {} },
  })
  await host.init()
  t.after(() => host.dispose())
  await host.open(first)
  await host.open(second)
  assert.equal(host.createdBrowsers.length, 2)
  const firstSession = host.sessions.get(first.id)
  const secondSession = host.sessions.get(second.id)
  assert.notEqual(firstSession.browser, secondSession.browser)
  assert.equal(firstSession.status.capabilities.crashScope, 'session')
  const firstCallsBeforeAttach = firstSession.browser.cdp.calls.length
  await host.handleAttachedTarget({
    params: {
      sessionId: 'second-child-cdp',
      targetInfo: { type: 'iframe', targetId: 'second-child-target', browserContextId: secondSession.browserContextId },
      waitingForDebugger: true,
    },
  })
  assert.equal(firstSession.browser.cdp.calls.length, firstCallsBeforeAttach)
  assert.ok(secondSession.browser.cdp.calls.some(call => call.method === 'Fetch.enable' && call.sessionId === 'second-child-cdp'))
  host.handleCrash(new Error('synthetic first-process crash'), firstSession.browser)
  assert.equal(host.sessions.has(first.id), false)
  assert.equal(host.sessions.get(second.id), secondSession)
  assert.deepEqual(host.closedBrowsers, [first.id])
})

test('AB-020 per-Session egress proxy closes on dispose and crash', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-proxy-lifecycle-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  class ProxyFactoryHost extends AgentBrowserHost {
    createBrowser(agent) {
      const owner = this
      const browser = {
        cdp: new FakeCdp(),
        async start() { return browser },
        async close() { owner.closedBrowsers += 1 },
      }
      return browser
    }
  }
  const agent = { id: 'proxy-lifecycle' }
  const host = new ProxyFactoryHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: { assetRootDir: path.join(root, 'assets'), navigationTimeoutMs: 50, egressProxy: true },
    logger: { warn() {} },
  })
  host.closedBrowsers = 0
  await host.init()
  t.after(() => host.dispose())

  await host.open(agent)
  const firstProxy = host.sessions.get(agent.id).browser.egressProxy
  assert.equal(firstProxy.listening, true)
  await host.disposeSession(agent.id)
  assert.equal(firstProxy.listening, false)

  await host.open(agent)
  const secondProxy = host.sessions.get(agent.id).browser.egressProxy
  assert.equal(secondProxy.listening, true)
  host.handleCrash(new Error('synthetic proxy-owner crash'), host.sessions.get(agent.id).browser)
  await waitFor(() => !secondProxy.listening)
  assert.equal(host.sessions.has(agent.id), false)

  await host.open(agent)
  const thirdProxy = host.sessions.get(agent.id).browser.egressProxy
  assert.equal(thirdProxy.listening, true)
  await host.dispose()
  assert.equal(thirdProxy.listening, false)
})

test('AB-020 egress proxy server error crashes and disposes its Session instead of continuing UNVER', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-proxy-failure-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  class ProxyFailureHost extends AgentBrowserHost {
    createBrowser(agent) {
      const owner = this
      const browser = {
        cdp: new FakeCdp(),
        async start() { return browser },
        async close() { owner.closedBrowsers += 1 },
      }
      return browser
    }
  }
  const agent = { id: 'proxy-failure' }
  const host = new ProxyFailureHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: { assetRootDir: path.join(root, 'assets'), navigationTimeoutMs: 50, egressProxy: true },
    logger: { warn() {} },
  })
  host.closedBrowsers = 0
  await host.init()
  t.after(() => host.dispose())

  await host.open(agent)
  const session = host.sessions.get(agent.id)
  const proxy = session.browser.egressProxy
  const crashed = once(host, 'crash')
  proxy.server.emit('error', new Error('synthetic proxy server failure'))
  const [error] = await crashed
  assert.equal(error.code, ERROR_CODES.BROWSER_CRASHED)
  await waitFor(() => !host.sessions.has(agent.id))
  assert.equal(proxy.failed, true)
  assert.equal(host.sessionBrowsers.has(agent.id), false)
  assert.equal(host.browser, undefined)
  assert.equal(host.closedBrowsers, 1)
  assert.equal(host.sessions.size, 0)
  const status = await host.status(agent)
  assert.equal(status.targetId, null)
  assert.equal(status.ready, false)
  assert.equal(status.capabilities.websocketPolicy, 'UNVER')
})

test('AB-020 shared mode keeps target crash isolation inside the shared crash domain', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-shared-crash-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cdp = new FakeCdp()
  let browserCloses = 0
  const browser = { cdp, async close() { browserCloses += 1 } }
  const first = { id: 'shared-first' }
  const second = { id: 'shared-second' }
  const host = new AgentBrowserHost({
    agents: new Map([[first.id, first], [second.id, second]]),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: { assetRootDir: path.join(root, 'assets'), browserProcessScope: 'shared' },
    browser,
    logger: { warn() {} },
  })
  await host.init()
  t.after(() => host.dispose())
  await host.open(first)
  await host.open(second)
  const firstSession = host.sessions.get(first.id)
  const secondSession = host.sessions.get(second.id)
  await host.handleTargetCrash(firstSession, new Error('synthetic target crash'), browser)
  assert.equal(host.sessions.has(first.id), false)
  assert.equal(host.sessions.get(second.id), secondSession)
  assert.equal(browserCloses, 0)
  assert.equal(secondSession.status.capabilities.crashScope, 'shared')
})

test('AB-020 viewer hello gates screencast and hidden viewers stop encoding', async t => {
  const { host, cdp, agent } = await fixture(t)
  await host.open(agent)
  await host.navigateUser(agent, 'https://example.com/')
  assert.equal(cdp.calls.filter(call => call.method === 'Page.startScreencast').length, 0)
  const session = host.sessions.get(agent.id)
  const ws = { sendText() { return true } }
  await host.handleWebSocketText(ws, JSON.stringify({ type: 'hello', sessionId: agent.id, receiveFrames: true }))
  assert.equal(session.screencastActive, true)
  assert.equal(session.clients.has(ws), true)
  assert.equal(host.notificationClients.has(agent.id), false)
  assert.equal(cdp.calls.filter(call => call.method === 'Page.startScreencast').length, 1)
  assert.equal(cdp.calls.find(call => call.method === 'Page.startScreencast').params.maxFps, 60)

  await host.handleWebSocketText(ws, JSON.stringify({ type: 'hello', sessionId: agent.id, receiveFrames: false }))
  assert.equal(session.screencastActive, false)
  assert.equal(session.clients.has(ws), false)
  assert.equal(host.notificationClients.get(agent.id).has(ws), true)
  assert.equal(cdp.calls.filter(call => call.method === 'Page.stopScreencast').length, 1)

  await host.handleWebSocketText(ws, JSON.stringify({ type: 'hello', sessionId: agent.id, receiveFrames: true }))
  assert.equal(session.screencastActive, true)
  assert.equal(session.clients.has(ws), true)
  assert.equal(host.notificationClients.has(agent.id), false)
  assert.equal(cdp.calls.filter(call => call.method === 'Page.startScreencast').length, 2)

  host.removeWebSocket(ws)
  await waitFor(() => !session.screencastActive && cdp.calls.filter(call => call.method === 'Page.stopScreencast').length === 2)
  assert.equal(session.screencastActive, false)
})

test('AB-020 Host security defaults are fail-closed', () => {
  const host = new AgentBrowserHost({ agents: new Map(), config: {} })
  assert.equal(host.config.ephemeralAssets, true)
  assert.equal(host.config.browserProcessScope, 'session')
  assert.equal(host.config.egressProxy, true)
  assert.equal(host.config.proxyIdleTimeoutMs, 30_000)
  assert.equal(host.config.proxyMaxConnections, 256)
  assert.equal(host.config.blockPrivateNetwork, true)
  assert.equal(host.config.blockPopups, true)
  assert.equal(host.config.blockWebRtcScripts, true)
  assert.equal(host.config.serviceWorkerPolicy, 'auto')
  assert.equal(host.config.subresourcePolicy, 'block-sensitive')
  assert.equal(host.config.allowObservationDuringUserControl, false)
  assert.equal(host.config.screencastMaxFps, 60)
})

test('AB-020 egressProxy fails closed in shared Chromium mode unless explicitly disabled', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-proxy-shared-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const host = new AgentBrowserHost({
    agents: new Map(),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: {
      assetRootDir: path.join(root, 'assets'),
      browserProcessScope: 'shared',
      egressProxy: true,
    },
    logger: { warn() {} },
  })
  await assert.rejects(host.init(), { code: ERROR_CODES.INVALID_ARGUMENT })
  await host.dispose()

  const legacy = new AgentBrowserHost({
    agents: new Map(),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: {
      assetRootDir: path.join(root, 'legacy-assets'),
      browserProcessScope: 'shared',
      egressProxy: false,
    },
    logger: { warn() {} },
  })
  await legacy.init()
  assert.equal(legacy.config.egressProxy, false)
  await legacy.dispose()
})

test('click scrolls an offscreen target into view before measuring its center', async t => {
  const cdp = new FakeCdp({
    boxModel(_params, calls) {
      const scrolled = calls.some(call => call.method === 'DOM.scrollIntoViewIfNeeded')
      const y = scrolled ? 100 : 1_420
      return { model: { content: [0, y, 80, y, 80, y + 40, 0, y + 40] } }
    },
  })
  const { host, cdp: browser, agent } = await fixture(t, { cdp })
  await host.navigateUser(agent, 'https://example.com')
  const snapshot = await host.snapshot(agent)
  const button = snapshot.nodes.find(node => node.role === 'button')
  await host.click(agent, { ...bindingOf(snapshot), nodeId: button.nodeId })
  const scrollIndex = browser.calls.findIndex(call => call.method === 'DOM.scrollIntoViewIfNeeded')
  const boxIndex = browser.calls.findIndex((call, index) => call.method === 'DOM.getBoxModel' && index > scrollIndex)
  const inputIndex = browser.calls.findIndex(call => call.method === 'Input.dispatchMouseEvent')
  assert.ok(scrollIndex >= 0, 'click must scroll the target into view')
  assert.ok(boxIndex > scrollIndex, 'click must measure geometry after scrolling')
  assert.ok(inputIndex > boxIndex, 'click must use post-scroll geometry')
  assert.equal(browser.calls[inputIndex].params.y, 120)
})
