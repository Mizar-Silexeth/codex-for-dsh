/**
 * F2P 红测 | 行为契约 A14 | 矩阵行 R-6 参数形状二次拒绝
 *   同方法按参数不同待遇不同：`Fetch.continueResponse/fulfillRequest` 带 binaryResponseHeaders 拒；
 *   `Network.enable` 带 enableDurableMessages:true 拒；`Network.configureDurableMessages` 带 maxTotalBufferSize 拒
 * 预期解冻后行为：导出参数级判定谓词，方法白名单通过但参数命中危险形状仍拒
 * 现状：`cdp-pipe.js:93` 只看方法名
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import * as cdpPipe from '../../src/cdp-pipe.js'

test('A14 R-6 应存在参数级判定谓词', () => {
  assert.equal(typeof cdpPipe.isCdpParamsAllowed, 'function',
    '需要 isCdpParamsAllowed(method, params)')
})

test('A14 R-6 危险参数形状必须被拒', (t, done) => {
  if (typeof cdpPipe.isCdpParamsAllowed !== 'function') return done(new Error('谓词未实现'))
  assert.equal(cdpPipe.isCdpParamsAllowed('Fetch.continueResponse', { binaryResponseHeaders: 'x' }), false)
  assert.equal(cdpPipe.isCdpParamsAllowed('Network.enable', { enableDurableMessages: true }), false)
  done()
})

test('A14 反向样本：allowlist 与方法级判定不受影响', () => {
  assert.equal(cdpPipe.CDP_METHOD_ALLOWLIST.has('Fetch.continueRequest'), true)
  assert.equal(cdpPipe.CDP_METHOD_ALLOWLIST.has('Page.captureScreenshot'), true)
  assert.equal(cdpPipe.CDP_METHOD_ALLOWLIST.has('Runtime.callFunctionOn'), false)
  assert.equal(cdpPipe.CDP_METHOD_ALLOWLIST.has('Page.addScriptToEvaluateOnNewDocument'), true,
    '注：DSH 自用注入脚本能力（WebRTC guard）；A14 不得顺手把它禁掉，只能限制参数形状')
})
