/**
 * F2P（tools 侧）· 0.2.14 Swift 清扫移植的**契约半边**
 *
 * 为什么要单独一套 tools 杆：Host 一条腿改了不算生效——`validateSnapshot()` 用 exactKeys 白名单，
 * Host 新加的顶层键若不在白名单里，整次快照会被判 `Unknown field` 直接失败（0.2.13 册 §4.3 定过案：
 * **只进产物不进装载链的修复不会生效**，这里是它的对偶：**只进 Host 不进契约的字段会当场炸**）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { AGENT_BROWSER_ERROR_CODES } from '../src/errors.js'
import { validateSnapshot } from '../src/validation.js'

const BASE = {
  snapshotId: 's-1',
  sessionId: 'session-1',
  targetId: 'target-1',
  generation: 1,
  revision: 3,
  fence: 2,
  url: 'https://example.test/page',
  title: 'Page',
  nodes: [{ nodeId: 'n1', role: 'button', name: 'Continue', credential: false }],
  truncated: false,
}

test('0.2.14 · 快照契约接得住降载三件（truncation / reduction / difference）', () => {
  const snapshot = validateSnapshot({
    ...BASE,
    truncation: {
      reason: null,
      limits: { candidates: 1000, nodes: 200, characters: 20000 },
      candidatesTotal: 12,
      considered: 12,
      preSweepTotal: 40,
      dropped: { hidden: 1, geometry: 0, candidateWindow: 0, nodeCap: 0, charCap: 0, prunedBySweep: 26 },
    },
    reduction: {
      applied: true,
      reason: 'swept',
      eligibleBefore: 40,
      eligibleAfter: 13,
      markedEmptyDisabled: 26,
      removedEmptyDisabled: 26,
      rescuedEmptyDisabled: 0,
      replacedSingleItemGroups: 3,
      replacedRestarts: 1,
      flattenedRedundantHierarchy: 2,
      mergedTextSiblingRuns: 4,
      mergedTextMembers: 9,
      unmergedTextRuns: 0,
      runOrder: ['pruneEmptyDisabledElements', 'mergeSingleItemGroups', 'flattenRedundantHierarchy', 'mergeTextOnlySiblings'],
    },
    difference: {
      available: true,
      reason: 'changed',
      lines: ['+n2', '-n1', '~3'],
      added: ['n2'],
      removed: ['n1'],
      addedCount: 1,
      removedCount: 1,
      updatedCount: 3,
      baseSnapshotId: 's-0',
      budget: { limit: 32, used: 5 },
    },
  }) as unknown as Record<string, any>
  assert.equal(snapshot.truncation.reason, null)
  assert.equal(snapshot.reduction.eligibleAfter, 13)
  assert.deepEqual(snapshot.difference.lines, ['+n2', '-n1', '~3'])
})

test('0.2.14 · 反向样本：不带这三件的旧 Host 快照必须照常通过（不逼调用方升级）', () => {
  const snapshot = validateSnapshot(BASE) as unknown as Record<string, any>
  assert.equal(snapshot.truncation, undefined)
  assert.equal(snapshot.reduction, undefined)
  assert.equal(snapshot.difference, undefined)
})

test('0.2.14 · fail-closed：降载三件的畸形形状必须被拒，不能"看着像就收"', () => {
  const cases: Array<[string, unknown]> = [
    ['truncation 不是对象', { ...BASE, truncation: 'none' }],
    ['truncation.reason 非字符串', { ...BASE, truncation: { reason: 5 } }],
    ['truncation.limits 缺键', { ...BASE, truncation: { limits: { nodes: 200 } } }],
    ['reduction 不是对象', { ...BASE, reduction: 1 }],
    ['reduction.applied 非布尔', { ...BASE, reduction: { applied: 'true' } }],
    ['reduction.runOrder 含非字符串', { ...BASE, reduction: { applied: true, runOrder: [1] } }],
    ['difference 不是对象', { ...BASE, difference: [] }],
    ['difference.available 非布尔', { ...BASE, difference: { available: 'yes', reason: 'changed' } }],
    ['difference 缺 available', { ...BASE, difference: { reason: 'changed' } }],
    ['difference.reason 缺失', { ...BASE, difference: { available: false } }],
    ['difference.lines 含非字符串', { ...BASE, difference: { lines: [7] } }],
  ]
  for (const [label, value] of cases) {
    assert.throws(() => validateSnapshot(value), { code: AGENT_BROWSER_ERROR_CODES.INVALID }, `${label} 应当被拒`)
  }
})

test('0.2.14 · 尺寸闸：差分行/降载清单都不许长成第二个快照（防"可观测性"反过来吃掉 token）', () => {
  const huge = validateSnapshot({
    ...BASE,
    difference: { available: true, reason: 'changed', lines: Array.from({ length: 500 }, (_, i) => `+n${i}`) },
  }) as unknown as Record<string, any>
  assert.ok(huge.difference.lines.length <= 128, `差分行必须截一道（实得 ${huge.difference.lines.length}）`)
  assert.equal(huge.difference.truncated, true, '截过时必须可判读，不能静默少给')
})

test('0.2.15 · F-07 修复：updated 被 128 尺寸闸截过时也必须标 truncated（静默少给=假账）', () => {
  // 审查 §④：`updated` 同样走 stringList 的 128 闸，但 truncated 判据此前只看了 lines/added/removed
  // 三项 ⇒ updated 被截时**不标** truncated，正与本件自己写的"截过必须可判读"纪律相反。
  const many = Array.from({ length: 200 }, (_, i) => `n${i + 1}`)
  const result = validateSnapshot({
    ...BASE,
    difference: { available: true, reason: 'changed', lines: [], added: [], removed: [], updated: many },
  }) as unknown as Record<string, any>
  assert.ok(result.difference.updated.length <= 128, `updated 必须截一道（实得 ${result.difference.updated.length}）`)
  assert.equal(result.difference.truncated, true, 'updated 被截必须计入 truncated 判据，不许静默少给')
})
