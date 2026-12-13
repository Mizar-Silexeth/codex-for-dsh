/**
 * F2P 红测 | 行为契约 B2 | 矩阵行 N-2 几何来源
 * 预期解冻后行为：几何不再来自逐节点 `DOM.getBoxModel`，而随批量快照一并返回
 * 现状：`snapshot.js:93` 每节点一次 `DOM.getBoxModel`
 * 依赖：与 B1 同一次改造，不可单独实现
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'

const mk = (n) => {
  const calls = []
  return {
    calls,
    send: async (method) => {
      calls.push(method)
      if (method === 'Accessibility.getFullAXTree') {
        return { nodes: Array.from({ length: n }, (_, i) => ({ role: { value: 'button' }, name: { value: `b${i}` }, ignored: false, backendDOMNodeId: i + 1 })) }
      }
      if (method === 'DOM.describeNode') return { node: { attributes: [] } }
      return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } }
    },
  }
}

function sessionOf(over = {}) {
  return {
    cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
    status: { origin: 'https://example.test', url: 'https://example.test/page', title: 'T' },
    snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
    frameOrigins: new Map(), clients: new Set(), activeNavigation: null, ...over,
  }
}

test('B2 N-2 不应再逐节点请求 box model', async () => {
  const cdp = mk(8)
  const snap = await captureSnapshot(cdp, sessionOf(), { store: false })
  assert.equal(cdp.calls.filter(c => c === 'DOM.getBoxModel').length, 0,
    '几何应随批量快照返回；当前每节点一次 getBoxModel')
  assert.ok(snap.nodes.every(n => n.bounds?.width > 0), '去掉逐节点查询后几何仍必须可用')
})

test('B2 反向样本：无几何的节点依旧被丢弃（既有 point 校验）', async () => {
  const cdp = {
    send: async (method) => method === 'Accessibility.getFullAXTree'
      ? { nodes: [{ role: { value: 'button' }, name: { value: 'x' }, ignored: false, backendDOMNodeId: 1 }] }
      : method === 'DOM.describeNode' ? { node: { attributes: [] } } : { model: { content: [0, 0, 0, 0, 0, 0, 0, 0] } },
  }
  const snap = await captureSnapshot(cdp, sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 0, '宽高为 0 的节点必须继续被过滤')
})
