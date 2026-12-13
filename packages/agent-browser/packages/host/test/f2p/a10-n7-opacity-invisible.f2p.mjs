/**
 * F2P 红测 | 行为契约 A10 | 矩阵行 N-7 不可见继承
 * 预期解冻后行为：opacity:0 的节点要么被剔除，要么带 `opacityZero:true` 且不输出 id/className 等元信息
 * 现状：`snapshot.js:28-36` `isHidden` 只认 aria-hidden / type=hidden / display:none / visibility:hidden
 *       —— **不含 opacity**，且 `DOM.describeNode{depth:0}` 未取 computedStyle，故 opacity 根本拿不到
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'

function cdp(nodes, styles = {}) {
  const seen = []
  return {
    seen,
    send: async (method, params) => {
      seen.push({ method, params })
      if (method === 'Accessibility.getFullAXTree') return { nodes }
      if (method === 'DOM.describeNode') {
        const n = nodes.find(x => x.backendDOMNodeId === params.backendNodeId)
        const st = styles[params.backendNodeId] ?? {}
          return { node: { attributes: n?.attributes ?? [], ...(st.computedStyle ?? st.computedStyles ? { computedStyles: st.computedStyle ?? st.computedStyles } : {}) } }  // 修桩：styles 收进 node.computedStyles（CDP 真形）
      }
      return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } }
    },
  }
}
const node = { role: { value: 'button' }, name: { value: '提交' }, ignored: false, backendDOMNodeId: 7, attributes: ['id', 'go'] }

function sessionOf(over = {}) {
  return {
    cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
    status: { origin: 'https://example.test', url: 'https://example.test/page', title: 'T' },
    snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
    frameOrigins: new Map(), clients: new Set(), activeNavigation: null, ...over,
  }
}

test('A10 N-7 opacity:0 的节点不得作为可见元素输出', async () => {
  const snap = await captureSnapshot(cdp([node], { 7: { computedStyle: [{ name: 'opacity', value: '0' }] } }),
    sessionOf(), { store: false })  // 修 T012 测试件缺陷：session 未定义（红测期 assert 先抛未暴露）
  const listed = snap.nodes.find(n => n.name === '提交')
  assert.ok(listed === undefined || listed.opacityZero === true,
    '应显式标记不可见（或剔除）；当前会原样列出')
  if (listed?.opacityZero) assert.ok(!('id' in listed) || listed.id === undefined, '不可见节点还应屏蔽 dom 元信息')
})

test('A10 反向样本：既有隐藏判定仍生效', async () => {
  const hidden = { ...node, attributes: ['style', 'visibility:hidden', 'id', 'go'] }
  const snap = await captureSnapshot(cdp([hidden]), sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 0, 'visibility:hidden 必须继续被剔除（isHidden 现有语义不得退化）')
})

test('A10 反向样本：正常可见节点不受影响', async () => {
  const snap = await captureSnapshot(cdp([node]), sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 1)
  assert.equal(snap.nodes[0].name, '提交')
})
