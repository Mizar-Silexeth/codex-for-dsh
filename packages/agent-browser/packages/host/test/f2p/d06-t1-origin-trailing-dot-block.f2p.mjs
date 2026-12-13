/**
 * trailing-dot-origin-red-rod.test.mjs — 尾点绕过（第 107 轮改钉"不变式"）
 *
 * ⚑ 第 107 轮的重写理由（重要，别改回去）：
 *   本机 DSH 生产件在 16:14:42 已被打上 patch A′（`originOf` 与 `validateNavigationUrl` 各一处
 *   `hostname.endsWith('.')` ⇒ 显式拒绝）。于是这三根杆的性质从**红杆（钉缺陷存在）**变成了
 *   **绿杆（钉回归：不许再被绕过）**。
 *   但我原版把断言写死成两种"修法特征"，那是错的：
 *     · 原版 T1 只认错误码 `NAVIGATION_BLOCKED` ⇒ 而落地实现抛 `ORIGIN_DENIED`（"形态本身非法"），
 *       绕过其实已关、杆却仍红 ⇒ **为错误的原因红**。
 *     · 原版 T3 断言 `originOf(带尾点) === originOf(正常)`（即"归一化"）⇒ 而落地选的是"显式拒绝"，
 *       `originOf(带尾点) === null`。两种修法都合法（我 patch 注释里写了为什么不选归一：归一会
 *       顺带改掉同文件下方"审批 origin 相符判定"的语义）。
 *   ⇒ 所以现在的钉法是**不变式**：
 *       ① 「带尾点」绝不可被当成一条与 blocked origin 无关的通路（不得放行）；
 *       ② 拒绝时把**错误码原样记下来**，让"用哪种修法"这件事可见而非被锁死；
 *       ③ 反向样本：无关 origin 仍须正常放行（防"把所有长得像的都挡掉"式骗绿）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { originOf, validateNavigationUrl, isPrivateNetworkUrl } from '../../src/protocol.js'

const HOST = 'https://blocked.test'             // 配置里被挡的 origin（正常写法）
const HOST_DOT = 'https://blocked.test./p'      // 同一个站，主机名带 DNS 根尾点

function probe(url, blocked = [HOST]) {
  try { validateNavigationUrl(url, blocked, { blockPrivateNetwork: true }); return { threw: false } }
  catch (e) { return { threw: true, code: e?.code ?? e?.constructor?.name ?? 'unknown', message: String(e?.message ?? '') } }
}

test('T1 带尾点绝不可绕过 blocked origin（钉不变式：只问放没放，不锁错误码）', () => {
  const dot = probe(HOST_DOT)
  assert.equal(dot.threw, true,
    '★ 回归：带尾点的同一站被当作另一条通路放行了（blockedOrigins 用 origin 串相等比较，'
    + 'URL 规范又不吃根尾点）⇒ 必须恢复拒绝，无论用哪个错误码')
  // 把"用哪种修法"显式记录下来，而不是锁死某一种
  console.log(`     （修法记录）带尾点被拒时的错误码 = ${dot.code}`)
  assert.match(dot.code, /ORIGIN_DENIED|NAVIGATION_BLOCKED|ORIGIN/i,
    `拒绝码异常（${dot.code}）⇒ 不是"origin 类拒绝"，可能改成了别的路径，请复核`)
})
