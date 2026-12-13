/**
 * F2P 红测 | 行为契约 A8 | 矩阵行 C-9 截图可缺省
 *
 * ⚑⚑ 本文件的适用面被**反向样本纠正过一次**（务必读）：
 *   初稿我写成「预检自身失败 ⇒ 记录标记并继续截图」——
 *   跑反向样本时发现 DSH 的 `assertNoVisibleCredentials`（snapshot.js:228-244）
 *   抛的是 `Screenshot blocked because sensitive fields could not be ruled out`，
 *   即**故意 fail-closed**：连"排除不掉"都当有凭据处理。
 *   照初稿实现等于把这条安全线拆成可用性优先 —— **错的方向**。
 *   收窄后的对齐目标："截图可缺省"只适用于**辅助/审批缩略图**，
 *   主截图路径必须保持 fail-closed；两者应通过**不同错误码**区分，而不是共用一次抛出。
 *
 * 预期解冻后行为：预检不可用与检出凭据返回**可区分的错误码**，
 *   让辅助截图路径可选择缺省，主截图路径仍阻断。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { assertNoVisibleCredentials } from '../../src/snapshot.js'

function sessionOf(over = {}) {
  return {
    cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
    status: { origin: 'https://example.test', url: 'https://example.test/p', title: 'T' },
    snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
    frameOrigins: new Map(), clients: new Set(), ...over,
  }
}

test('A8 C-9 预检不可用与检出凭据必须是可区分的错误码', async () => {
  const broken = { send: async () => { throw new Error('AX 往返超时') } }
  const dirty = {
    send: async (method) => method === 'Accessibility.getFullAXTree'
      ? { nodes: [{ role: { value: 'textbox' }, name: { value: 'password' }, ignored: false, backendDOMNodeId: 1 }] }
      : { node: { attributes: ['type', 'password'] }, model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } },
  }
  const e1 = await assertNoVisibleCredentials(broken, sessionOf(), {}).then(() => null, (e) => e)
  const e2 = await assertNoVisibleCredentials(dirty, sessionOf(), {}).then(() => null, (e) => e)
  assert.ok(e1 && e2, '两条路径都必须仍然失败（不得放宽成成功）')
  assert.notEqual(e1.code, e2.code,
    '但必须给出可区分错误码，否则辅助截图路径无法安全地选择缺省')
})

test('A8 反向样本：检出可见凭据必须继续阻断主截图', async () => {
  const dirty = {
    send: async (method) => method === 'Accessibility.getFullAXTree'
      ? { nodes: [{ role: { value: 'textbox' }, name: { value: 'password' }, ignored: false, backendDOMNodeId: 1 }] }
      : { node: { attributes: ['type', 'password'] }, model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } },
  }
  await assert.rejects(() => assertNoVisibleCredentials(dirty, sessionOf(), {}),
    /sensitive fields|blocked/i, '安全线：检出凭据不得因本改造而放行')
})

test('A8 反向样本：干净页面预检必须通过', async () => {
  const clean = {
    send: async (method) => method === 'Accessibility.getFullAXTree'
      ? { nodes: [{ role: { value: 'button' }, name: { value: '提交' }, ignored: false, backendDOMNodeId: 1 }] }
      : { node: { attributes: ['type', 'button'] }, model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } },
  }
  await assertNoVisibleCredentials(clean, sessionOf(), {})
})
