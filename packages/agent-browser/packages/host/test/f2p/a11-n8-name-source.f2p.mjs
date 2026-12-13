/**
 * F2P 红测 | 行为契约 A11 | 矩阵行 N-8 名称可信度
 * 预期解冻后行为：输出 `nameSource ∈ {contents,placeholder,relatedElement,value,attribute}`
 * 现状：`snapshot.js:113` 只取 `ax.name?.value`，**来源信息被丢弃**（AX 节点里本就带 sources）
 * 收益：模型可区分「按钮上真写着保存」与「只有 placeholder 是保存」——直接减少误点
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'

const cdp = (nodes) => ({
  send: async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes }
    if (method === 'DOM.describeNode') return { node: { attributes: ['placeholder', '保存'] } }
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

test('A11 N-8 placeholder 名称应标明来源', async () => {
  const placeholderOnly = {
    role: { value: 'textbox' }, name: { value: '保存' }, ignored: false, backendDOMNodeId: 11,
    name_ignored: undefined,
    sources: [{ type: 'placeholder', value: { value: '保存' }, superseded: false }],
  }
  const snap = await captureSnapshot(cdp([{ ...placeholderOnly, name: { value: '保存', sources: placeholderOnly.sources } }]),
    session, { store: false })
  assert.equal(snap.nodes[0].nameSource, 'placeholder',
    '应输出 nameSource（当前完全没有这个字段）')
})

test('A11 反向样本：无 sources 时不得凭空造来源', async () => {
  const plain = { role: { value: 'button' }, name: { value: '提交' }, ignored: false, backendDOMNodeId: 12 }
  const snap = await captureSnapshot(cdp([plain]), sessionOf(), { store: false })
  assert.equal(snap.nodes[0].name, '提交')
  assert.ok(snap.nodes[0].nameSource === undefined || snap.nodes[0].nameSource === null,
    '缺来源信息时必须留空，不得默认 contents')
})
