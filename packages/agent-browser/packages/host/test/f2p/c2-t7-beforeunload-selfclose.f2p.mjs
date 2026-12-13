/**
 * F2P 红测 | 行为契约 C2 | 矩阵行 T-7 自发起关闭的弹窗
 * 预期解冻后行为：agent 自己发起关闭时的 beforeunload 放行；非自发起的仍拒
 * 现状：`service.js:1639-1644` 对**所有** dialog 无条件 `accept:false` ⇒ 站点保存流程被硬掐
 * 桩依实：`handleCdpEvent(message, browser)`（`service.js:1558`）—— session 取自
 *         `this.sessionsByCdp.get(message.sessionId)`（L1589），`isMain` 比 `cdpSessionId`（L1593）
 * ⚑ 判定权在维护者（放行同意=放开一类确认权），故归 C 组
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { AgentBrowserHost } from '../../src/service.js'

function harness(sessionOver = {}) {
  const sent = []
  const browser = { id: 'b1' }
  const session = {
    sessionId: 's1', cdpSessionId: 'cdp-1', targetId: 't1', generation: 1, clients: new Set(),
    browser, childCdpSessions: new Map(), childTargetTypes: new Map(), frameOrigins: new Map(),
    status: {}, ...sessionOver,
  }
  const self = {
    sessionsByCdp: new Map([['cdp-1', session]]), sessions: new Map([['s1', session]]),
    browser, isKnownBrowser: () => true, emit() {}, invalidateSnapshot() {},
    settleWaiters() {}, refreshStatus: async () => {}, logger: { warn() {} },
    sendFrame() {}, broadcastStatus() {},
  }
  return { self, session, sent, cdpSend: (m, p) => sent.push({ m, p }) }
}

function withCdp(h) {
  h.session.browser.cdp = { send: async (m, p) => { h.sent.push({ m, p }); return {} } }
  return h
}

test('C2 T-7 agent 自发起关闭时 beforeunload 应放行', () => {
  const h = withCdp(harness({ pendingSelfClose: true }))
  AgentBrowserHost.prototype.handleCdpEvent.call(h.self, {
    sessionId: 'cdp-1', method: 'Page.javascriptDialogOpening', params: { type: 'beforeunload' },
  })
  const ack = h.sent.find(s => s.m === 'Page.handleJavaScriptDialog')
  assert.equal(ack?.p.accept, true, '自发起关闭不该掐断站点保存（当前恒 false）')
})

test('C2 反向样本：非自发起的 beforeunload 仍须拒绝', () => {
  const h = withCdp(harness({}))
  AgentBrowserHost.prototype.handleCdpEvent.call(h.self, {
    sessionId: 'cdp-1', method: 'Page.javascriptDialogOpening', params: { type: 'beforeunload' },
  })
  const ack = h.sent.find(s => s.m === 'Page.handleJavaScriptDialog')
  assert.equal(ack?.p.accept, false, '无自发起标记时不得放行——安全线')
})

test('C2 反向样本：alert 等其它弹窗行为逐字不变', () => {
  const h = withCdp(harness({ pendingSelfClose: true }))
  AgentBrowserHost.prototype.handleCdpEvent.call(h.self, {
    sessionId: 'cdp-1', method: 'Page.javascriptDialogOpening', params: { type: 'alert' },
  })
  const ack = h.sent.find(s => s.m === 'Page.handleJavaScriptDialog')
  assert.equal(ack?.p.accept, false, '豁免范围只限 beforeunload，不得顺手放开其它类型')
})
