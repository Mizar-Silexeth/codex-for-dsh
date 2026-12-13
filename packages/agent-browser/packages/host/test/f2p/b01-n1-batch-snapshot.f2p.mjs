/**
 * F2P 红测 | 行为契约 B1 | 矩阵行 N-1 批量抓取
 * 预期解冻后行为：一次 DOMSnapshot.captureSnapshot 取全部几何/样式，CDP 往返数不随元素数增长
 * 现状：`snapshot.js:91-94` 每个 candidate 都发 `DOM.describeNode` + `DOM.getBoxModel` ⇒ O(2n)
 * ⚑ 安全前置：该方法**不在** `cdp-pipe.js:3-49` 的 46 条 allowlist 内 —— 属**扩面**，
 *   需 lead + 维护者知情后才可实现；本测试只锁**往返次数**这一可观测性质，不锁实现细节
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'
import { CDP_METHOD_ALLOWLIST } from '../../src/cdp-pipe.js'

function countingCdp(n) {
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

test('B1 N-1 20 个元素的快照不应产生 40+ 次 CDP 往返', async () => {
  const cdp = countingCdp(20)
  await captureSnapshot(cdp, sessionOf(), { store: false })
  assert.ok(cdp.calls.length <= 6,
    `期望常数级往返（批量），实得 ${cdp.calls.length} 次（当前 O(2n)）`)
})

test('B1 N-1 反证记录：DOMSnapshot 目前确实不在 allowlist（实现前须先扩面）', () => {
  assert.equal(CDP_METHOD_ALLOWLIST.has('DOMSnapshot.captureSnapshot'), false,
    '若本断言变红，说明 allowlist 已被改动 —— 那必须是 lead/维护者批准过的扩面')
})

test('B1 反向样本：批量后仍要产出可用的节点集合', async () => {
  const snap = await captureSnapshot(countingCdp(3), sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 3)
  assert.ok(snap.nodes.every(n => n.bounds && n.role), '几何与角色不得因批量而丢失')
})
