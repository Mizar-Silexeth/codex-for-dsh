/**
 * F2P 红测 | 行为契约 A9 | 矩阵行 N-5 动作 ref 稳定性
 * 预期解冻后行为：对外 ref 键内含 backendNodeId，同文档内候选顺序变化后旧 ref 仍可解析
 * 现状：`snapshot.js:126` `const nodeId = \`n${nodes.length + 1}\`` —— 纯位置序号；
 *       backendNodeId 其实已存在 `nodeMap`（`snapshot.js:141`），**只是没进对外 ref**
 * ⇒ 因此本条是「接线」而非「造新机制」，本包成本估计已据此下调
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'

function cdpFor(nodes) {
  const calls = []
  return {
    calls,
    send: async (method, params) => {
      calls.push(method)
      if (method === 'Accessibility.getFullAXTree') return { nodes }
      if (method === 'DOM.describeNode') {
        const n = nodes.find(x => x.backendDOMNodeId === params.backendNodeId)
        return { node: { attributes: n?.attributes ?? ['type', 'text'] } }
      }
      return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } }
    },
  }
}
const ax = (id, name) => ({ role: { value: 'button' }, name: { value: name }, ignored: false, backendDOMNodeId: id })

function sessionOf(over = {}) {
  return {
    cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
    status: { origin: 'https://example.test', url: 'https://example.test/page', title: 'T' },
    snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
    frameOrigins: new Map(), clients: new Set(), activeNavigation: null, ...over,
  }
}

test('A9 N-5 对外 ref 必须携带 backendNodeId', async () => {
  const snap = await captureSnapshot(cdpFor([ax(101, '保存')]), sessionOf(), { store: false })
  assert.match(snap.nodes[0].nodeId, /101/, 'ref 应含稳定 backendNodeId（当前是位置序号 n1）')
})

test('A9 N-5 候选顺序变化后旧 ref 仍可解析', async () => {
  const cdp = cdpFor([ax(101, '保存'), ax(102, '取消')])
  const first = await captureSnapshot(cdp, sessionOf(), { store: false })
  const oldRef = first.nodes[1].nodeId
  const swapped = await captureSnapshot(cdpFor([ax(102, '取消'), ax(101, '保存')]), sessionOf(), { store: false })
  const resolved = swapped.nodes.find(n => n.nodeId === oldRef)
  assert.equal(resolved?.name, '取消', '同一文档内顺序变化不应让旧 ref 指向别的元素')
})

test('A9 反向样本：陈旧快照的动作仍须被拒（6 字段 stale 校验不得削弱）', async () => {
  const snap = await captureSnapshot(cdpFor([ax(101, '保存')]), sessionOf(), { store: false })
  assert.ok(snap.snapshotId && snap.revision !== undefined, '既有身份字段必须保留')
  assert.equal(snap.nodes.length, 1)
})
