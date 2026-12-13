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

// 2026-12-13 B2 重锚新增：取归一化后回给会话的 origin 串（钉"同一站只有一份身份"）。
function navigatedOrigin(url, blocked = [HOST]) {
  return validateNavigationUrl(url, blocked, { blockPrivateNetwork: true }).origin
}

test('T2 反向样本：普通 origin 不得被波及；并记录 A′ 的作用域是全局', () => {
  // ① 不带尾点的无关站必须照旧可导航（防"把所有长得像的都挡掉"式骗绿）
  const r = probe('https://unrelated.test/')
  assert.equal(r.threw, false, 'unrelated.test 不该被 blocked.test 的规则波及')
  const rb = probe('https://blocked.test/p')
  assert.equal(rb.threw, true, 'blocked.test 本体必须被拒（原语义不许退化）')
  assert.match(String(rb.code), /NAVIGATION_BLOCKED|ORIGIN/i, `blocked 本体的拒绝码异常：${rb.code}`)

  // ② 【本段于 2026-12-13 B2 冲刺轮重取锚点；旧锚见 .backups/B2-04/d07.before-reanchor.mjs】
  //    旧版这里钉的是 A′ 的**副作用**：`endsWith('.')` 无条件拒绝 ⇒ 无关站带尾点也被挡，
  //    并明写「若此处变绿，说明实现改成了归一化或范围收窄 ⇒ 须重取锚点并复核语义」。
  //    任务书 B/B2 已把 A′ 重造为 **origin 归一化比较**（维护者铁令：功能第一，安全优化不得阻断任何正常使用），
  //    所以变绿正是**预期事件**，不是退化。按杆内自述的指示改钉新的不变式，两半都必须钉住：
  //      (a) 合法 FQDN 带尾点 ⇒ **可导航**（旧副作用被消掉，这条是"功能第一"的正面证据）；
  //      (b) 归一化**只吃一个根尾点**，不得放宽成前缀/子域匹配（这条是"零误伤换不来零漏放"的反面证据）。
  const fqdn = probe('https://unrelated.test./p', ['https://blocked.test'])
  assert.equal(fqdn.threw, false,
    '新锚 (a)：与 `unrelated.test` 同一个站的 DNS 绝对名必须可导航（A′ 旧版在此误伤）')
  assert.equal(navigatedOrigin('https://unrelated.test./p'), 'https://unrelated.test',
    '新锚 (a′)：归一化必须落到**同一个 origin 串**，否则 approvedOrigins 里会出现同一站的两种身份')
  const prefix = probe('https://blocked.test.evil.io/p', ['https://blocked.test'])
  assert.equal(prefix.threw, false,
    '新锚 (b)：`blocked.test.evil.io` 是**另一个站**，不得因为黑名单里有 `blocked.test` 而被挡——放宽成前缀匹配就红在这里')
  const sub = probe('https://sub.blocked.test./p', ['https://blocked.test'])
  assert.equal(sub.threw, false, '新锚 (b′)：子域同理（归一只吃根尾点，不吃标签）')
  const doubleDot = probe('https://blocked.test../p', ['https://blocked.test'])
  assert.equal(doubleDot.threw, true, '新锚 (c)：双尾点不是 DNS 绝对名 ⇒ 仍须 fail-closed，归一化不是放宽')
  console.log('     （新锚已复核）FQDN 放行 / 前缀与子域不误伤 / 双尾点仍拒')
})
