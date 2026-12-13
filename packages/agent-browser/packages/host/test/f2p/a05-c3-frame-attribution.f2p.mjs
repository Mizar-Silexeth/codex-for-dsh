/**
 * F2P 红测 | 行为契约 A5 | 矩阵行 C-3 陈旧帧过滤
 *   （`l=Date.now()/1e3` 时刻基准；`Reflect.get(g.params,"sessionId")` 必须是 number 且属于本次流）
 * 预期解冻后行为：帧 sessionId ≠ 本会话登记的流 sessionId ⇒ 不 ack、不广播
 * 现状：`service.js:1933` 用 `params?.sessionId ?? session.cdpSessionId` 兜底 ⇒ 陌生 id 的帧照收
 * 桩依实：`browserCdp`（`service.js:164-166`）= `browser?.cdp ?? browser`；`handleScreencastFrame`
 *         另读 `session.clients`（`service.js:1949`）故桩里给 Set
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { AgentBrowserHost } from '../../src/service.js'

function harness() {
  const sent = []
  const session = {
    sessionId: 's1', cdpSessionId: 'cdp-1', screencastSessionId: 'stream-A',
    targetId: 't1', generation: 1, control: 'agent', clients: new Set(),
    browser: { cdp: { send: async (m, p) => { sent.push({ m, p }); return {} } } },
  }
  const self = { frameSequence: 0, emit() {}, sendFrame() {} }
  return { self, session, sent }
}

test('A5 C-3 非本流的帧必须不 ack、不广播', () => {
  const { self, session, sent } = harness()
  const emitted = []
  self.emit = (ev) => emitted.push(ev)
  AgentBrowserHost.prototype.handleScreencastFrame.call(self, session, {
    sessionId: 'stream-B', data: Buffer.from('x').toString('base64'),
  })
  assert.equal(sent.length, 0, '陌生 screencast sessionId 不应被 ack')
  assert.deepEqual(emitted, [], '陌生帧不应广播给 UI')
})

test('A5 反向样本：本流帧仍 ack、仍发 frame 事件', () => {
  const { self, session, sent } = harness()
  const emitted = []
  self.emit = (ev, ...a) => emitted.push([ev, ...a])
  AgentBrowserHost.prototype.handleScreencastFrame.call(self, session, {
    sessionId: 'stream-A', data: Buffer.from('ok').toString('base64'), metadata: {},
  })
  assert.equal(sent[0].m, 'Page.screencastFrameAck')
  assert.equal(emitted[0][0], 'frame')
})

test('A5 反向样本：超尺寸帧仍被丢弃（既有闸门不得削弱）', () => {
  const { self, session, sent } = harness()
  const emitted = []
  self.emit = (ev) => emitted.push(ev)
  AgentBrowserHost.prototype.handleScreencastFrame.call(self, session, {
    sessionId: 'stream-A', data: 'A'.repeat(9 * 1024 * 1024), metadata: {},
  })
  assert.equal(emitted.includes('frame'), false, '超尺寸帧不得进入广播')
})
