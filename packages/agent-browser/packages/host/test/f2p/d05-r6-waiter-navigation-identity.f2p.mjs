/**
 * R6 waiter navigation identity: concurrent waits must settle independently.
 * Contract under test: a terminal event belongs to target, other, or unknown;
 * only target/unknown may settle, while other keeps its own timeout and abort.
 * Offline test: imports production source but never starts a browser.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { AgentBrowserHost } from '../../src/service.js'

/**
 * 只借原型方法调用：`waitForEvent` / `settleWaiters` 的实现只碰传入的 session 与自身参数，
 * 不触碰 browser / cdp / logger ⇒ 无需实例化、无需启浏览器。
 * 若将来这两个方法加了 this 依赖，这里会**直接抛错**而不是静默给出假绿（刻意如此）。
 */
const host = Object.create(AgentBrowserHost.prototype)
const mkSession = () => ({
  waiters: [],
  status: { url: 'https://example.test/', ready: false },
  cdpSessionId: 'main-session',
  activeNavigation: { source: 'agent', epoch: 1 },
})
const settled = p => Promise.race([
  p.then(v => ({ state: 'resolved', value: v }), () => ({ state: 'rejected' })),
  new Promise(r => setImmediate(() => r({ state: 'pending' }))),
])

const evHost = (session) => {          // handleCdpEvent 第一步就查 sessionsByCdp；不登记会因 TypeError 假红
  host.sessionsByCdp = new Map([[session.cdpSessionId, session]])
  host.emit = () => {}
  host.blockedOrigins = () => []       // refreshStatus → networkPolicyDenial 会读它；不补会留下异步 TypeError 噪声
  host.firewallEnforced = () => false
  host.networkPolicyDenial = async () => undefined
  host.config = { ...(host.config ?? {}), blockPrivateNetwork: false, allowedPrivateOrigins: [], navigationTimeoutMs: 5_000 }
  host.proxyCapabilities = () => ({})
  host.updateProxyCapabilities = () => {}
  host.broadcastStatus = () => {}
  host.logger = { warn: () => {} }
  host.refreshStatus = async () => {}   // handleCdpEvent 末尾 `void this.refreshStatus(session)` 是后台异步，不替掉会在测试结束后漏出噪声错误
  host.dnsLookup = async () => { throw new Error('本杆不做 DNS，networkPolicyDenial 已被替掉') }
  return host
}

test('R6 waiter 必须带导航身份（DSH 已有 epoch，却没传给 waiter；并行同名等待会互相顶账）', async () => {
  const session = mkSession()
  const first = host.waitForEvent(session, 'Page.loadEventFired', 5_000)
  session.activeNavigation = { source: 'user', epoch: 2 }        // 语义上这是"另一次导航"在等
  const second = host.waitForEvent(session, 'Page.loadEventFired', 5_000)

  host.settleWaiters(session, 'Page.loadEventFired')             // 只有**一次** load 事件到达

  assert.equal((await settled(first)).state, 'resolved', '第一条应被这次事件满足')
  const two = await settled(second)
  // ⚑ 2026-12-13（S 线 0.2.13）收紧：这一行原先是
  //     `two.state === 'pending' || (two.value && two.value.epoch !== 1)`
  //   —— 后半截让本杆在**旧实现**下也通过：旧 settleWaiters 一锅端时，第二条被 resolve 出
  //   来的 detail.epoch 恰好是 2（它自己登记的 epoch），于是 `epoch !== 1` 成立 ⇒ **假绿**。
  //   实测：0.2.12 代码 + 旧断言 = pass；0.2.12 代码 + 本断言 = fail。故收紧为"必须仍在等待"。
  assert.equal(two.state, 'pending',
    `第二条（epoch=2）被 epoch=1 的那一次事件直接放行了，state=${two.state}`
    + '：旧件 settleWaiters 按 method 一锅端，waiter 内不存 epoch 身份。'
    + 'Codex 1204 并行时用 x6 容器 + deferred/join 两笔账拆开（S1204 L4669@33812/@34376），'
    + '并且只按 7 项白名单回抄（L4669@34176），不会让一次事件同时结掉两笔不同身份的等待。'
    + '⇒ 本杆钉的是"逐个结清"这个行为面；若用户判定"同名等待本就该一锅端"，则该判据要在 ALIGNMENT 里显式写下并关掉本杆，不许留成静默分歧')
})
