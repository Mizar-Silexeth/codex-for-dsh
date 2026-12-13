/**
 * F2P 红测 | 行为契约 A6 | 矩阵行 C-4 退役会话记忆
 *   `Axe=1e4`（TTL 10 s）+ `Pxe=32`（条数上限）的 retired-internal-screencast-session 集合
 * 预期解冻后行为：stopScreencast 后 TTL 内仍记得旧 sessionId，旧流迟到帧被识别并丢弃
 * 现状：`service.js:1922-1929` stopScreencast 只把 `screencastActive=false`，不留任何 sessionId 记忆
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { AgentBrowserHost } from '../../src/service.js'

function harness() {
  const sent = []
  const session = {
    sessionId: 's1', cdpSessionId: 'cdp-1', screencastSessionId: 'stream-A', screencastActive: true,
    targetId: 't1', generation: 1, control: 'agent', closing: false, clients: new Set(),
    browser: { cdp: { send: async (m, p) => { sent.push({ m, p }); return {} } } },
  }
  const self = { frameSequence: 0, emit() {}, sendFrame() {}, disposed: false, retiredScreencastSessions: new Map() }
  return { self, session, sent }
}

test('A6 C-4 停止流后应留下可判定的退役记录', async () => {
  const { self, session } = harness()
  await AgentBrowserHost.prototype.stopScreencast.call(self, session)
  assert.ok(self.retiredScreencastSessions.size >= 1,
    'stop 后应记录被退役的 sessionId（本包规格：10 s TTL / 32 条上限）')
  assert.equal(self.retiredScreencastSessions.has('stream-A'), true)
})

test('A6 反向样本：stop 仍发 stopScreencast 且幂等', async () => {
  const { self, session, sent } = harness()
  await AgentBrowserHost.prototype.stopScreencast.call(self, session)
  assert.equal(sent[0].m, 'Page.stopScreencast')
  assert.equal(session.screencastActive, false)
  const n = sent.length
  await AgentBrowserHost.prototype.stopScreencast.call(self, session)
  assert.equal(sent.length, n, '已停的流重复 stop 不应再发命令（既有幂等）')
})
