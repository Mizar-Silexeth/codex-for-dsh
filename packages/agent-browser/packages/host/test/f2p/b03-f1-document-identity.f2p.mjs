/**
 * F2P 红测 | 行为契约 B3 | 矩阵行 F-1 失效判据
 * 预期解冻后行为：文档身份（loaderId）变更即 stale，即使 revision/fence 未变
 * 现状：`snapshot.js:264-277` 已比对 6 字段（snapshotId/revision/fence/sessionId/targetId/generation）
 *       ⇒ **陈旧动作本就挡得住**；真差额只剩「身份里没有文档维度」。本包复审已据此把该条从 Top-5 撤下
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { requireSnapshot } from '../../src/snapshot.js'
import { ERROR_CODES } from '../../src/errors.js'

function sessionOf(over = {}) {
  const base = {
    snapshotId: 'snap-1', revision: 3, fence: 2, sessionId: 's1', targetId: 't1', generation: 1,
    documentId: 'doc-A', expiresAt: Number.MAX_SAFE_INTEGER, ...over,
  }
  return { sessionId: 's1', targetId: 't1', generation: 1, snapshot: base }
}
const argsOf = (over = {}) => ({
  snapshotId: 'snap-1', revision: 3, fence: 2, sessionId: 's1', targetId: 't1', generation: 1, documentId: 'doc-A', ...over,
})

test('B3 F-1 文档身份变更必须判 stale', () => {
  assert.throws(() => requireSnapshot(sessionOf(), argsOf({ documentId: 'doc-B' }), 1000),
    (e) => e?.code === ERROR_CODES.STALE_SNAPSHOT, '换文档后旧快照不得可用')
})

test('B3 反向样本：现有 6 字段校验一条都不能松', () => {
  for (const bad of [{ revision: 4 }, { fence: 9 }, { targetId: 'other' }, { generation: 7 }, { snapshotId: 'x' }]) {
    assert.throws(() => requireSnapshot(sessionOf(), argsOf(bad), 1000),
      (e) => e?.code === ERROR_CODES.STALE_SNAPSHOT, `字段 ${JSON.stringify(bad)} 应仍被拒`)
  }
})

test('B3 反向样本：TTL 兜底必须保留（并集，不是替换）', () => {
  assert.throws(() => requireSnapshot(sessionOf({ expiresAt: 5 }), argsOf(), 1000),
    (e) => e?.code === ERROR_CODES.STALE_SNAPSHOT, '30 s TTL 仍须生效，不能因为加了 documentId 就取消')
})
