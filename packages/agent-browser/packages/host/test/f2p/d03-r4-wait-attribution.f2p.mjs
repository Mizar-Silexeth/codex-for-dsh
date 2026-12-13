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

test('R4 结算后必须查得到"是哪次导航/哪个帧结束的"（行为断言，不绑形参个数）', async () => {
  // 对齐目标 的对应物：UA.trigger() 把 {event, frame, at} 记进 trigger_frame / trigger_event / trigger_ms / trigger_target。
  // 本杆只问**可观察结果**：喂进一个带帧身份的 CDP 事件并让等待结束后，会话上能不能查到归因。
  // ⚠ P4 F-09：首版这根杆断的是 `settleWaiters.length >= 3`（形参个数），那是**实现形状**而非能力——
  //   闭包捕获事件、或把归因写进 side-channel 的合法实现都会误报成"能力缺失"。故改为行为断言。
  const session = mkSession()
  const wait = host.waitForEvent(session, 'Page.loadEventFired', 5_000)
  // 真事件形状（CDP：method + params.frameId）；现件签名是 handleCdpEvent(message, browser)
  evHost(session)
  await host.handleCdpEvent({ sessionId: session.cdpSessionId, method: 'Page.loadEventFired', params: { frameId: 'F-1', loaderId: 'L-1', timestamp: 1 } })
  await wait
  const attr = session.lastWaitAttribution ?? session.waitAttribution ?? null
  assert.ok(attr && attr.frame === 'F-1' && attr.event === 'Page.loadEventFired' && Number.isFinite(attr.at),
    '等待结束后会话上查不到 {event, frame, at} 归因（现件 settleWaiters 以 resolve(undefined) 收口，'
    + '事件身份在结算点即被丢弃 ⇒ 事后无法回答"这次等待是被我操作的那个帧结束、还是被别的帧结束"）；'
    + '对齐册候选 T15-36 要钉的是**这个能力面**，不是某个函数签名')
})
