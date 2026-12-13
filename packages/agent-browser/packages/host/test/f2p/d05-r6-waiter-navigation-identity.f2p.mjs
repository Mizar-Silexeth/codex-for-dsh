/**
 * F2P 杆（f2p 目录＝实现待解冻语义；转正由 lead/维护者另行执行）
 *
 * 依据（对齐目标的等待账本，列级直证；锚点自检件在战役侧）：
 *   样本 browser-service.mjs
 *     · UA 账本类          L4669@35036   字段清单 L4669@35128
 *     · trigger() 帧归属     L4669@35667   trigger_target 三态写回 L4669@36064
 *     · x6 并行容器 deferred  L4669@33812   白名单回抄 7 项 L4669@34176   join 时刻 L4669@34376
 *     · blocked 三份账        L4669@34870（键名起点 L4669@34567）
 *     · predictShortcut 影子  定义 L4669@38245 / 唯一赋值 L4669@38336 / 键名 L4669@39580
 *   （靶与列号复跑件在战役侧，不随本仓发货）
 *
 * 对照的 DSH 现件（只读摘录，行号以当时现件为准）：
 *   service.js:1523  waitForEvent(session, method, timeoutMs, signal)
 *   service.js:1537  waiter = { method, resolve, reject, cleanup, timer }      ← 没有导航身份、没有帧身份
 *   service.js:1892  settleWaiters(session, method)  形参只有 (session, method)  ← 结算时"是哪个事件/哪个帧"已被丢弃
 *   service.js:1893  matched = waiters.filter(w => w.method === method)          ← 一锅端全部同名 waiter
 *   service.js:1898  waiter.resolve(undefined)                                   ← 交回空值
 *   service.js:1168  session.activeNavigation = { source, epoch }                ← DSH **已有** epoch 概念，只是没传到 waiter 上
 *
 * 两根杆现在必须**全红**；红的理由是"能力缺失"，不是"行为选错"——见每根杆的断言文案。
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
  assert.ok(two.state === 'pending' || (two.value && two.value.epoch !== 1),
    `第二条（epoch=2）被 epoch=1 的那一次事件直接放行了，state=${two.state}`
    + '：现件 settleWaiters 按 method 一锅端（service.js:1893），waiter 内不存 epoch（1537）。'
    + '对齐目标并行时把两笔账拆开结算（锚点登记在战役侧），'
    + '并且只按 7 项白名单回抄（L4669@34176），不会让一次事件同时结掉两笔不同身份的等待。'
    + '⇒ 本杆钉的是"身份缺失"这个能力面；若维护者判定"同名等待本就该一锅端"，则该判据要在 ALIGNMENT 里显式写下并关掉本杆，不许留成静默分歧')
})
