import test from 'node:test'
import assert from 'node:assert/strict'
import { AgentBrowserHost } from '../src/service.js'

class FakeCdp {
  constructor() {
    this.targetSequence = 0
    this.contextSequence = 0
    this.cdpSequence = 0
  }

  async send(method) {
    if (method === 'Target.createBrowserContext') return { browserContextId: `context-${++this.contextSequence}` }
    if (method === 'Target.createTarget') return { targetId: `target-${++this.targetSequence}` }
    if (method === 'Target.attachToTarget') return { sessionId: `cdp-${++this.cdpSequence}` }
    if (method === 'Target.getTargetInfo') return { targetInfo: { url: 'about:blank', title: '' } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'about:blank' } } }
    if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1 }] }
    return {}
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const tick = () => new Promise(resolve => setImmediate(resolve))

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('timed out waiting for cleanup state')
}

function cleanupHost(config = {}) {
  return new AgentBrowserHost({
    agents: new Map(),
    config: {
      firewallMode: 'off',
      browserProcessScope: 'session',
      egressProxy: false,
      ...config,
    },
    assetStore: { async close() {} },
    logger: { warn() {} },
  })
}

test('dispose waits for an in-flight crash close and shares one disposal promise', async t => {
  const host = cleanupHost()
  const closing = deferred()
  let closeCalls = 0
  const browser = {
    close() {
      closeCalls += 1
      return closing.promise
    },
  }
  host.browser = browser
  t.after(async () => {
    closing.resolve()
    await host.dispose().catch(() => {})
  })

  const crashClosing = host.handleCrash(new Error('synthetic crash'), browser)
  await tick()
  assert.equal(closeCalls, 1)
  let disposed = false
  const firstDisposal = host.dispose()
  const disposing = firstDisposal.then(() => { disposed = true })
  // F-11（修复轮）· 全文扫同类恒真：旧形 `assert.equal(host.dispose(), host.dispose())` 拿两个
  // "各自独立调用"的返回值互比——因 dispose 已 memoize，二者永远是同一个 Promise，等于 x===x，
  // 什么都没钉住。改真：第二次 dispose 必须**复用第一次那一个** Promise，且不得触发第二次 close。
  const secondDisposal = host.dispose()
  assert.equal(secondDisposal, firstDisposal, '重复 dispose 必须复用同一个 Promise（幂等）')
  await tick()
  assert.equal(disposed, false)
  closing.resolve()
  await Promise.all([crashClosing, disposing, secondDisposal])
  assert.equal(closeCalls, 1, 'dispose 幂等：第二次不得再关一遍浏览器')
  assert.equal(disposed, true)
})

test('dispose retries a retained browser firewall slot without clearing failed state', async () => {
  const host = cleanupHost({ firewallMode: 'required' })
  const slot = { id: 'ab-00', gid: 42000 }
  const browser = {
    firewallSlot: slot,
    firewallActive: true,
    async close() {},
  }
  host.browser = browser
  host.runFirewallTool = async () => ({
    stdout: JSON.stringify({ ok: true, expected_gid: slot.gid, processes: [], unverifiable_pids: 0 }),
  })
  let releaseAttempts = 0
  host.releaseFirewallSlot = async value => {
    assert.equal(value, slot)
    releaseAttempts += 1
    if (releaseAttempts === 1) throw new Error('transient lock release failure')
    return true
  }
  await host.dispose()
  assert.equal(releaseAttempts, 2)
  assert.equal(browser.firewallSlot, undefined)
  assert.equal(browser.firewallActive, false)
  assert.equal(host.retainedFirewallBrowsers.size, 0)
})

test('dispose waits for disposeSession close after Session maps have already been cleared', async t => {
  const agent = { id: 'cleanup-session' }
  const host = cleanupHost()
  host.agents.set(agent.id, agent)
  const closing = deferred()
  let closeCalls = 0
  const browser = {
    cdp: new FakeCdp(),
    async start() { return browser },
    close() {
      closeCalls += 1
      return closing.promise
    },
  }
  host.createBrowser = () => browser
  t.after(async () => {
    closing.resolve()
    await host.dispose().catch(() => {})
  })

  await host.open(agent)
  const sessionClosing = host.disposeSession(agent.id)
  await waitFor(() => closeCalls === 1 && !host.sessions.has(agent.id))
  let disposed = false
  const disposing = host.dispose().then(() => { disposed = true })
  await tick()
  assert.equal(disposed, false)
  closing.resolve()
  await Promise.all([sessionClosing, disposing])
  assert.equal(closeCalls, 1)
  assert.equal(disposed, true)
})
