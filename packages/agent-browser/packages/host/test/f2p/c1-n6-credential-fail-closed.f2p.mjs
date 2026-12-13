/**
 * F2P 红测 | 行为契约 C1 | 矩阵行 N-6 脱敏默认方向
 * 预期解冻后行为：可编辑但**认不出用途**的字段按凭据处理（fail-closed）
 * 现状：`snapshot.js:48-60` `isCredentialField` 不匹配正则即 return false（fail-open）
 * ⚑ 判定权在维护者（代价 = 模型可见信息变少），故归 C 组；本测试只把「该往哪边倒」钉成可执行断言
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'

const mk = (attrs, value) => ({
  send: async (method) => method === 'Accessibility.getFullAXTree'
    ? { nodes: [{ role: { value: 'textbox' }, name: { value: '参考编号' }, value: value === undefined ? undefined : { value }, ignored: false, backendDOMNodeId: 1 }] }
    : method === 'DOM.describeNode' ? { node: { attributes: attrs } } : { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } },
})

function sessionOf(over = {}) {
  return {
    cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
    status: { origin: 'https://example.test', url: 'https://example.test/page', title: 'T' },
    snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
    frameOrigins: new Map(), clients: new Set(), activeNavigation: null, ...over,
  }
}

test('C1 N-6 用途不明的可编辑字段应按凭据处理', async () => {
  const snap = await captureSnapshot(mk(['type', 'text'], 'XK-9f2§qL'), sessionOf(), { store: false })
  assert.equal(snap.nodes[0].credential, true, '未知即凭据；当前为 fail-open')
})

test('C1 反向样本：明显密码字段现在就已脱敏，不得退化', async () => {
  const snap = await captureSnapshot(mk(['type', 'password'], 'hunter2'), sessionOf(), { store: false })
  assert.equal(snap.nodes[0].credential, true)
  assert.equal(snap.nodes[0].name, '<redacted>')
  assert.equal(snap.nodes[0].value, undefined)
})

test('C1 反向样本：不可编辑的展示节点不得被顺手当凭据', async () => {
  const cdp = {
    send: async (method) => method === 'Accessibility.getFullAXTree'
      ? { nodes: [{ role: { value: 'StaticText' }, name: { value: '总价 128 元' }, ignored: false, backendDOMNodeId: 2 }] }
      : method === 'DOM.describeNode' ? { node: { attributes: [] } } : { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } },
  }
  const snap = await captureSnapshot(cdp, sessionOf(), { store: false })
  assert.equal(snap.nodes[0].credential, false, '非可编辑字段不该进凭据通道，否则快照可读性被无谓削掉')
})
