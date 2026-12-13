/**
 * F2P 红测 | 行为契约 A7 | 矩阵行 C-8 超时分档
 * 预期解冻后行为：视口截图走短超时档；带 clip / 全页走长档；两档为独立常量而非同一 timeout
 * 现状：`service.js:1445-1452` 单一 `Page.captureScreenshot`，超时不分档
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import * as protocol from '../../src/protocol.js'

test('A7 C-8 截图应有独立于导航的分档超时常量', () => {
  assert.ok('SCREENSHOT_TIMEOUT_MS' in protocol, '应导出视口截图短档超时常量')
  assert.ok('SCREENSHOT_EXTENDED_TIMEOUT_MS' in protocol, '应导出带 clip/全页的长档超时常量')
  assert.ok(protocol.SCREENSHOT_TIMEOUT_MS < protocol.SCREENSHOT_EXTENDED_TIMEOUT_MS,
    '最快路径（纯视口）应拿最短预算——即 device 且无裁剪且非全页的最短路径')
})

test('A7 反向样本：既有超时常量与阈值不得被动到', () => {
  assert.equal(protocol.SNAPSHOT_TTL_MS, 30_000)
  assert.equal(typeof protocol.NAVIGATION_TIMEOUT_MS, 'number')
  assert.equal(protocol.MAX_TEXT_INPUT_CHARS > 0, true)
})
