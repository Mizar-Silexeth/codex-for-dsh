/**
 * F2P 红测 | 行为契约 B4 | 矩阵行 F-2 计数器结构
 * 预期解冻后行为：快照同时暴露「文档身份」与「导航计数」，使「换页」可与「同页 DOM 变动」区分
 * 现状：`snapshot.js:126-150` 输出里没有文档身份；`service.js:1491-1492` 只记 `frameTree.frame.id`，不记 loaderId
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'

const cdp = {
  send: async (method) => method === 'Accessibility.getFullAXTree'
    ? { nodes: [{ role: { value: 'button' }, name: { value: 'ok' }, ignored: false, backendDOMNodeId: 1 }] }
    : method === 'DOM.describeNode' ? { node: { attributes: [] } } : { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } },
}

function sessionOf(over = {}) {
  return {
    cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
    status: { origin: 'https://example.test', url: 'https://example.test/page', title: 'T' },
    snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
    frameOrigins: new Map(), clients: new Set(), activeNavigation: null, ...over,
  }
}

test('B4 F-2 快照应携带文档身份与导航计数', async () => {
  const snap = await captureSnapshot(cdp, sessionOf(), { store: false })
  assert.ok(typeof snap.documentId === 'string' && snap.documentId.length > 0,
    '需有 documentId（本包由 frameId+loaderId 组成）')
  assert.equal(typeof snap.navigationRevision, 'number', '需有独立于 revision 的导航计数')
})

test('B4 反向样本：既有快照字段不得被改名或删除', async () => {
  const snap = await captureSnapshot(cdp, sessionOf(), { store: false })
  for (const k of ['nodes', 'snapshotId', 'truncated']) assert.ok(k in snap, `字段 ${k} 必须保留`)
})
