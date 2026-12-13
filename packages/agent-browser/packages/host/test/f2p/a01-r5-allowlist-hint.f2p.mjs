/**
 * F2P 红测（冻结期只写测试，不改实现）
 * 对应行为契约 A1 | 矩阵行 R-5
 * 预期解冻后行为：allowlist 拒绝消息里带「该用哪个正当 API」（拒绝消息带替代指引）
 * 现状：`cdp-pipe.js:93-95` 只回 'CDP method is not allowed'，无替代指引
 * 运行：node --test packages/host/test/f2p/  （npm test 的 glob 是 test/*.test.mjs，不收集本文件）
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import * as cdpPipe from '../../src/cdp-pipe.js'

test('A1 R-5 拒绝消息应携带替代 API 指引', () => {
  // 预期实现：导出方法→替代文案的劝导表（命名由实现方定，这里锁定一个契约名）
  assert.ok('CDP_METHOD_REDIRECT_HINTS' in cdpPipe,
    '应导出 CDP_METHOD_REDIRECT_HINTS，使拒绝消息能指向正当 API')
  const hints = cdpPipe.CDP_METHOD_REDIRECT_HINTS
  assert.match(hints['Network.getAllCookies'], /Network\.getCookies/,
    'getAllCookies 应指向显式 URL 的 getCookies')
})

test('A1 反向样本：allowlist 的既有事实不得被顺带改动', () => {
  // 这两条现在就该过：它们证明红测打的是「缺指引」，不是「allowlist 松了」
  assert.equal(cdpPipe.CDP_METHOD_ALLOWLIST.has('Network.getAllCookies'), false,
    'getAllCookies 必须仍在 allowlist 之外')
  assert.equal(cdpPipe.CDP_METHOD_ALLOWLIST.has('Input.dispatchMouseEvent'), true,
    '可信输入方法必须仍在 allowlist 内')
  assert.equal(cdpPipe.CDP_METHOD_ALLOWLIST.has('DOMSnapshot.captureSnapshot'), false,
    'B1 未做之前，DOMSnapshot 不得因本改动被放进 allowlist')
})
