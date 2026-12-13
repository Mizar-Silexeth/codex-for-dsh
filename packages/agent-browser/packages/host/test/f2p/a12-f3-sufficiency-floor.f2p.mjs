/**
 * F2P 红测 | 行为契约 A12 | 矩阵行 F-3 快照够不够用
 *   `(painted||tabStatus==='complete') ∧ elementCount>=10 ∧ host+path 未变`；有 JS 弹窗时门槛降到 `>=3`
 * 预期解冻后行为：快照带 `sufficient:boolean`，让「太薄」成为可重试的显式状态
 * 现状：`snapshot.js:76-85` 只有上限（MAX_SNAPSHOT_CANDIDATES/NODES）与 truncated，**没有下限**
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'

const mk = (n) => ({
  send: async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') {
      return { nodes: Array.from({ length: n }, (_, i) => ({ role: { value: 'button' }, name: { value: `b${i}` }, ignored: false, backendDOMNodeId: i + 1 })) }
    }
    if (method === 'DOM.describeNode') return { node: { attributes: ['type', 'text'] } }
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

test('A12 F-3 元素过少应标为不足以决策', async () => {
  const snap = await captureSnapshot(mk(2), sessionOf(), { store: false })
  assert.equal(snap.sufficient, false, '2 个元素应判 insufficient（当前静默成功）')
})

test('A12 F-3 达到门槛应标 sufficient', async () => {
  const snap = await captureSnapshot(mk(12), sessionOf(), { store: false })
  assert.equal(snap.sufficient, true)
})

test('A12 反向样本：既有 truncated 字段与成功路径不得被顺带改掉', async () => {
  const snap = await captureSnapshot(mk(12), sessionOf(), { store: false })
  assert.equal(snap.truncated, false, '12 个元素未超预算：truncated 必须仍为 false')
  assert.equal(snap.nodes.length, 12, '节点集合不得因为要加 sufficient 而缩水')
})
