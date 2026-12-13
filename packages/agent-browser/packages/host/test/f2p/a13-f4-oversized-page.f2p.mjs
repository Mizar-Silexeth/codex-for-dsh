/**
 * F2P 红测 | 行为契约 A13 | 矩阵行 F-4 超大页反向闸门
 *   `documentElementCount>=max(150,预算×3)` ∨ `预算<50 ∧ documentTextLength>=4000`
 * 预期解冻后行为：命中超大页时标 `degraded:true`（主动改策略），而不是被动截断
 * 现状：`snapshot.js:76/83/121` 三条上限截断，**无策略切换**
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'
import { MAX_SNAPSHOT_CANDIDATES } from '../../src/protocol.js'

const cdp = (n) => ({
  send: async (method) => {
    if (method === 'Accessibility.getFullAXTree') {
      return { nodes: Array.from({ length: n }, (_, i) => ({ role: { value: 'button' }, name: { value: `x${i}` }, ignored: false, backendDOMNodeId: i + 1 })) }
    }
    if (method === 'DOM.describeNode') return { node: { attributes: [] } }
    return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } }
  },
})

function sessionOf(over = {}) {
  return {
    cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
    status: { origin: 'https://example.test', url: 'https://example.test/page', title: 'T' },
    snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
    frameOrigins: new Map(), clients: new Set(), activeNavigation: null, ...over,
  }
}

test('A13 F-4 候选量超预算 3 倍应标 degraded', async () => {
  const snap = await captureSnapshot(cdp(MAX_SNAPSHOT_CANDIDATES * 4), sessionOf(), { store: false })
  assert.equal(snap.degraded, true, '超大页需要显式降级标记（当前只有 truncated）')
})

test('A13 反向样本：普通页不得被误标降级', async () => {
  const snap = await captureSnapshot(cdp(5), sessionOf(), { store: false })
  assert.equal(snap.degraded, undefined, '未超预算时不应出现 degraded')
  assert.equal(snap.truncated, false)
})
