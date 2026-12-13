import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ERROR_CODES } from '../src/errors.js'
import { AgentBrowserHost } from '../src/service.js'

class PolicyCdp {
  constructor() {
    this.calls = []
    this.targetSequence = 0
    this.contextSequence = 0
    this.cdpSequence = 0
  }

  async send(method, params = {}, sessionId) {
    this.calls.push({ method, params, sessionId })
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-service-worker-policy-'))
  const cdp = new PolicyCdp()
  const browser = {
    cdp,
    async close() {},
    ...(Object.hasOwn(options, 'firewallActive') ? { firewallActive: options.firewallActive } : {}),
    ...(Object.hasOwn(options, 'firewallSlot')
      ? { firewallSlot: options.firewallSlot }
      : options.firewallActive === true ? { firewallSlot: { id: 'test-slot', gid: 42000 } } : {}),
  }
  const agent = { id: options.sessionId ?? 'service-worker-policy-session' }
  const warnings = []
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
    logger: { warn: (...args) => warnings.push(args) },
  })
  await host.init()
  t.after(async () => {
    await host.dispose().catch(() => {})
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  })
  await host.open(agent)
  const session = host.sessions.get(agent.id)
  if (options.statusFirewallPolicy !== undefined) {
    session.status.capabilities.firewallPolicy = options.statusFirewallPolicy
  }
  if (options.serviceWorkerGuard === 'fails' || options.serviceWorkerGuard === 'installed') {
    host.enableWebRtcGuard = async (guardCdp, sessionId, targetType, signal, guardSession) => {
      if (targetType !== 'service_worker') {
        return AgentBrowserHost.prototype.enableWebRtcGuard.call(host, guardCdp, sessionId, targetType, signal, guardSession)
      }
      guardCdp.calls.push({ method: 'Runtime.evaluate', params: { expression: 'synthetic-service-worker-guard' }, sessionId })
      if (options.serviceWorkerGuard === 'fails') throw new Error('synthetic ServiceWorker guard failure')
      return true
    }
  }
  return { host, cdp, browser, agent, session, warnings }
}

async function attachServiceWorker(host, browser, session, options = {}) {
  const childSessionId = options.childSessionId ?? 'service-worker-cdp'
  const targetId = options.targetId ?? 'service-worker-target'
  browser.cdp.calls.length = 0
  await host.handleAttachedTarget({
    params: {
      sessionId: childSessionId,
      targetInfo: { type: 'service_worker', targetId, browserContextId: session.browserContextId },
      waitingForDebugger: options.waitingForDebugger ?? true,
    },
  }, browser)
  return browser.cdp.calls
}

function callIndex(calls, method, sessionId) {
  return calls.findIndex(call => call.method === method && call.sessionId === sessionId)
}

test('auto blocks ServiceWorker without an enforced firewall even when the script guard is disabled', async t => {
  for (const blockWebRtcScripts of [true, false]) {
    await t.test(`blockWebRtcScripts=${blockWebRtcScripts}`, async t => {
      const { host, cdp, browser, agent, session } = await hostFixture(t, { blockWebRtcScripts })
      const denials = []
      host.on('policy-denial', (sessionId, denial) => denials.push({ sessionId, denial }))
      const calls = await attachServiceWorker(host, browser, session)
      assert.equal(callIndex(calls, 'Runtime.runIfWaitingForDebugger', 'service-worker-cdp'), -1)
      assert.equal(calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'service-worker-target'), true)
      assert.equal(calls.some(call => call.method === 'Runtime.evaluate' && call.sessionId === 'service-worker-cdp'), false)
      assert.equal(denials.length, 1)
      const status = await host.status(agent)
      assert.equal(status.capabilities.firewallPolicy, 'UNVER')
      assert.equal(status.capabilities.serviceWorkerPolicy, 'blocked')
      assert.equal(cdp.calls.some(call => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'service-worker-cdp'), false)
    })
  }
})

test('auto allows ServiceWorker with an enforced firewall after a failed guard attempt', async t => {
  const { host, browser, agent, session, warnings } = await hostFixture(t, {
    firewallActive: true,
    serviceWorkerGuard: 'fails',
  })
  const calls = await attachServiceWorker(host, browser, session)
  const guardIndex = callIndex(calls, 'Runtime.evaluate', 'service-worker-cdp')
  const resumeIndex = callIndex(calls, 'Runtime.runIfWaitingForDebugger', 'service-worker-cdp')
  assert.ok(guardIndex >= 0)
  assert.ok(resumeIndex > guardIndex)
  assert.equal(calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'service-worker-target'), false)
  assert.equal(warnings.length, 1)
  const status = await host.status(agent)
  assert.equal(status.capabilities.firewallPolicy, 'enforced')
  assert.equal(status.capabilities.serviceWorkerPolicy, 'firewall-enforced')
})

test('block always blocks ServiceWorker, including with an enforced firewall', async t => {
  for (const firewallActive of [undefined, true]) {
    await t.test(`firewallActive=${String(firewallActive)}`, async t => {
      const { host, browser, agent, session } = await hostFixture(t, {
        serviceWorkerPolicy: 'block',
        blockWebRtcScripts: false,
        ...(firewallActive === undefined ? {} : { firewallActive }),
      })
      const calls = await attachServiceWorker(host, browser, session)
      assert.equal(callIndex(calls, 'Runtime.runIfWaitingForDebugger', 'service-worker-cdp'), -1)
      assert.equal(calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'service-worker-target'), true)
      const status = await host.status(agent)
      assert.equal(status.capabilities.serviceWorkerPolicy, 'blocked')
    })
  }
})

test('allow fails closed when no firewall exists and the ServiceWorker guard cannot install before resume', async t => {
  const { host, browser, agent, session } = await hostFixture(t, {
    serviceWorkerPolicy: 'allow',
    serviceWorkerGuard: 'fails',
  })
  const calls = await attachServiceWorker(host, browser, session)
  const guardIndex = callIndex(calls, 'Runtime.evaluate', 'service-worker-cdp')
  assert.ok(guardIndex >= 0)
  assert.equal(callIndex(calls, 'Runtime.runIfWaitingForDebugger', 'service-worker-cdp'), -1)
  assert.equal(calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'service-worker-target'), true)
  assert.equal((await host.status(agent)).capabilities.serviceWorkerPolicy, 'blocked')
})

test('allow permits ServiceWorker when both firewall fallback and script guard are disabled', async t => {
  const { host, browser, agent, session } = await hostFixture(t, {
    serviceWorkerPolicy: 'allow',
    blockWebRtcScripts: false,
  })
  const calls = await attachServiceWorker(host, browser, session)
  assert.equal(callIndex(calls, 'Runtime.runIfWaitingForDebugger', 'service-worker-cdp') >= 0, true)
  assert.equal(calls.some(call => call.method === 'Runtime.evaluate' && call.sessionId === 'service-worker-cdp'), false)
  assert.equal(calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'service-worker-target'), false)
  const status = await host.status(agent)
  assert.equal(status.capabilities.firewallPolicy, 'UNVER')
  assert.equal(status.capabilities.serviceWorkerPolicy, 'allowed')
})

test('allow installs a working ServiceWorker guard before resume when no firewall exists', async t => {
  const { host, browser, agent, session } = await hostFixture(t, {
    serviceWorkerPolicy: 'allow',
    serviceWorkerGuard: 'installed',
  })
  const calls = await attachServiceWorker(host, browser, session)
  const guardIndex = callIndex(calls, 'Runtime.evaluate', 'service-worker-cdp')
  const resumeIndex = callIndex(calls, 'Runtime.runIfWaitingForDebugger', 'service-worker-cdp')
  assert.ok(guardIndex >= 0)
  assert.ok(resumeIndex > guardIndex)
  assert.equal(calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'service-worker-target'), false)
  assert.equal((await host.status(agent)).capabilities.serviceWorkerPolicy, 'script-blocked')
})

test('allow uses an enforced firewall when the ServiceWorker guard fails', async t => {
  const { host, browser, agent, session } = await hostFixture(t, {
    serviceWorkerPolicy: 'allow',
    firewallActive: true,
    serviceWorkerGuard: 'fails',
  })
  const calls = await attachServiceWorker(host, browser, session)
  assert.ok(callIndex(calls, 'Runtime.evaluate', 'service-worker-cdp') >= 0)
  assert.ok(callIndex(calls, 'Runtime.runIfWaitingForDebugger', 'service-worker-cdp') >= 0)
  assert.equal((await host.status(agent)).capabilities.serviceWorkerPolicy, 'firewall-enforced')
})

test('an explicit browser firewall false vetoes a stale enforced status capability', async t => {
  const { host, browser, agent, session } = await hostFixture(t, {
    firewallActive: false,
    statusFirewallPolicy: 'enforced',
  })
  const calls = await attachServiceWorker(host, browser, session)
  assert.equal(callIndex(calls, 'Runtime.runIfWaitingForDebugger', 'service-worker-cdp'), -1)
  assert.equal(calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'service-worker-target'), true)
  const status = await host.status(agent)
  assert.equal(status.capabilities.firewallPolicy, 'UNVER')
  assert.equal(status.capabilities.serviceWorkerPolicy, 'blocked')
})

test('auto ignores an enforced status capability without a browser firewall verdict', async t => {
  const { host, browser, agent, session } = await hostFixture(t, {
    statusFirewallPolicy: 'enforced',
    serviceWorkerGuard: 'fails',
  })
  const calls = await attachServiceWorker(host, browser, session)
  assert.equal(callIndex(calls, 'Runtime.runIfWaitingForDebugger', 'service-worker-cdp'), -1)
  assert.equal(calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'service-worker-target'), true)
  const status = await host.status(agent)
  assert.equal(status.capabilities.firewallPolicy, 'UNVER')
  assert.equal(status.capabilities.serviceWorkerPolicy, 'blocked')
})

test('auto requires both firewallActive and a retained slot handle', async t => {
  for (const options of [
    { firewallActive: true, firewallSlot: undefined },
    { firewallActive: false, firewallSlot: { id: 'test-slot', gid: 42000 } },
    { firewallSlot: { id: 'test-slot', gid: 42000 } },
  ]) {
    await t.test(JSON.stringify(options), async t => {
      const { host, browser, agent, session } = await hostFixture(t, {
        ...options,
        statusFirewallPolicy: 'enforced',
        serviceWorkerGuard: 'fails',
      })
      const calls = await attachServiceWorker(host, browser, session)
      assert.equal(callIndex(calls, 'Runtime.runIfWaitingForDebugger', 'service-worker-cdp'), -1)
      assert.equal(calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'service-worker-target'), true)
      const status = await host.status(agent)
      assert.equal(status.capabilities.firewallPolicy, 'UNVER')
      assert.equal(status.capabilities.serviceWorkerPolicy, 'blocked')
    })
  }
})

test('allow fails closed if a guard-dependent ServiceWorker was not paused before business code', async t => {
  const { host, browser, agent, session } = await hostFixture(t, {
    serviceWorkerPolicy: 'allow',
    serviceWorkerGuard: 'installed',
  })
  const calls = await attachServiceWorker(host, browser, session, { waitingForDebugger: false })
  assert.equal(callIndex(calls, 'Runtime.evaluate', 'service-worker-cdp'), -1)
  assert.equal(callIndex(calls, 'Runtime.runIfWaitingForDebugger', 'service-worker-cdp'), -1)
  assert.equal(calls.some(call => call.method === 'Target.closeTarget' && call.params.targetId === 'service-worker-target'), true)
  assert.equal((await host.status(agent)).capabilities.serviceWorkerPolicy, 'blocked')
})

test('serviceWorkerPolicy validates its enum and capability calculation fails closed without a Session', async () => {
  assert.throws(() => new AgentBrowserHost({
    agents: new Map(),
    config: { serviceWorkerPolicy: 'sometimes' },
  }), { code: ERROR_CODES.INVALID_ARGUMENT })
  const host = new AgentBrowserHost({ agents: new Map(), config: {} })
  assert.equal(host.config.serviceWorkerPolicy, 'auto')
  const capabilities = host.proxyCapabilities(undefined, undefined)
  assert.equal(capabilities.firewallPolicy, 'UNVER')
  assert.equal(capabilities.serviceWorkerPolicy, 'blocked')
  await host.dispose()
})
