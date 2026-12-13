/**
 * F2P 红测 | 来源：任务书 B/B2「A′ 尾点补丁重造」——把**无条件拒绝**改为 **origin 归一化比较**
 *
 * 为什么需要这组杆（不是把 d06~d09 改绿就算完）：
 *   d06~d09 钉的是「尾点不得成为绕过通路」这条**不变式**，A′ 的无条件拒绝满足它；
 *   但无条件拒绝同时**误伤了合法 FQDN**（DNS 绝对名，内网 AD 站点常写 `https://ad.corp./`），
 *   这条代价由 d07 T2 的 ② 如实记录在案，却没有一根杆**要求**它被消掉。
 *   ⇒ 本文件补的就是那根「要求」：先证旧行为红（好 FQDN 被挡），再证新行为绿。
 *
 * 口径（与 d07 T2 ② 的原文一致）：
 *   「正确改法是把这行改成『尾点写法与正常写法算成同一个 origin』（即归一化）并同步审批那处比较，
 *    **而不是放宽成前缀匹配**。」
 *   ⇒ 所以本文件一半的杆是**防放宽**的：`x.com.evil.io` 绝不能因为 `x.com` 被挡而被挡/放行错。
 *
 * ⚠ 纪律：红因必须是断言不符，不得是 import 失败或夹具报错。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import * as protocol from '../../src/protocol.js'

// ⚑ 本杆**故意**不用 `import { normalizeHostname }`：那会让红因变成 SyntaxError（模块没有该导出），
//   而纪律要求红因必须是断言不符。 ⇒ 静态只用现件已有的两个符号，新符号经命名空间取，
//   缺件由 N-6 那条断言自己红出来。
const { originOf, validateNavigationUrl } = protocol

const BLOCKED = 'https://blocked.test'
const probe = (url, blocked = [BLOCKED]) => {
  try {
    validateNavigationUrl(url, blocked, { blockPrivateNetwork: true })
    return { threw: false }
  } catch (error) {
    return { threw: true, code: error?.code ?? 'unknown', message: String(error?.message ?? '') }
  }
}
const navigated = (url, blocked = [BLOCKED]) =>
  validateNavigationUrl(url, blocked, { blockPrivateNetwork: true })

// ── ① 旧行为必须红：合法 FQDN（与正常写法同一个站）不得被误伤 ──────────────
test('N-1 合法 FQDN 带根尾点必须可导航（A′ 旧版在此为红：无条件拒绝 ⇒ 误伤）', () => {
  const plain = probe('https://unrelated.test/p')
  assert.equal(plain.threw, false, '前置：不带尾点的无关站本来就可导航')
  const fqdn = probe('https://unrelated.test./p')
  assert.equal(fqdn.threw, false,
    `★ 旧行为红在此：A′ 用 \`hostname.endsWith('.')\` 无条件拒绝，把与 \`unrelated.test\` 同一个站、`
    + `只是写成 DNS 绝对名的 URL 也挡了（实测 code=${fqdn.code}）。`
    + '维护者铁令「功能第一、安全优化不得阻断任何正常使用」⇒ 必须改成归一化比较')
})

// ── ② 新行为必须绿：归一化之后，绕过通路仍然关闭 ──────────────────────────
test('N-2 blocked origin 写成尾点形仍必须被拒（归一化不得把绕过放开）', () => {
  const r = probe('https://blocked.test./p')
  assert.equal(r.threw, true, '带尾点的被挡站必须仍被挡：归一化后 `x.com.` 与 `x.com` 算同一个 origin')
  assert.match(r.code, /NAVIGATION_BLOCKED|ORIGIN/i, `拒绝码应为 origin 类，实得 ${r.code}`)
  assert.equal(r.code, 'NAVIGATION_BLOCKED',
    '归一化之后它已经是「同一个 origin 命中黑名单」，不是「形态非法」⇒ 错误码应为 NAVIGATION_BLOCKED')
})

// ── ③ 归一化必须只吃**一个**根尾点，且不得退化成前缀匹配 ───────────────────
test('N-3 防放宽：`x.com.evil.io` 不得因为黑名单里有 `x.com` 而被挡', () => {
  const r = probe('https://blocked.test.evil.io/p')
  assert.equal(r.threw, false,
    '黑名单里有 `blocked.test` ⇒ `blocked.test.evil.io` 是**另一个站**；若此处变红，说明比较被放宽成前缀匹配')
  const sub = probe('https://sub.blocked.test./p')
  assert.equal(sub.threw, false, '子域同理：`sub.blocked.test.` ≠ `blocked.test.`（归一化只吃根尾点）')
})

test('N-4 非法尾点形态必须继续 fail-closed（归一化不等于放宽）', () => {
  for (const [url, why] of [
    ['https://./p', '仅根点做主机名（hostname === "."）⇒ 不是任何站，必须拒'],
    ['https://blocked.test../p', '两个尾点不是 DNS 绝对名，归一化只允许吃一个 ⇒ 必须拒，不得当成 `blocked.test`'],
  ]) {
    const r = probe(url)
    assert.equal(r.threw, true, `${url}（${why}）被放行`)
  }
})

// ── ④ 审批面必须同步：tokenOrigin 的尾点写法与导航 origin 算同一个 ──────────
test('N-5 originOf 必须对尾点与非尾点给出同一个 origin 串（审批 tokenOrigin 与 actionHash 同源的尺）', () => {
  assert.equal(originOf('https://unrelated.test./p'), originOf('https://unrelated.test/p'),
    '两者不同 ⇒ `validateApprovalToken` 里 `originOf(tokenOrigin) !== origin` 会把「用户批的是这个站、URL 写成 FQDN」判成 APPROVAL_MISMATCH')
  assert.equal(originOf('https://blocked.test.'), BLOCKED, '归一化后的 origin 串必须与配置里的正常写法逐字相等')
})

test('N-6 normalizeHostname 的边界：只剥一个根尾点；剥空或仍有尾点 ⇒ null（调用方须 fail-closed）', () => {
  const normalizeHostname = protocol.normalizeHostname
  assert.equal(typeof normalizeHostname, 'function',
    '★ 旧行为红在此：src 侧尚无 normalizeHostname（A′ 旧版只有两处 `endsWith(".")` 内联判断，没有单一尺）')
  assert.equal(normalizeHostname('x.com.'), 'x.com')
  assert.equal(normalizeHostname('x.com'), 'x.com')
  assert.equal(normalizeHostname('X.COM.'), 'x.com', '主机名大小写不敏感，应与 URL 的规范化一致')
  assert.equal(normalizeHostname('.'), null, '只剩空主机名 ⇒ 非法')
  assert.equal(normalizeHostname('x.com..'), null, '双尾点 ⇒ 非法（不许连剥两次把它变成合法）')
  assert.equal(normalizeHostname('[::1]'), '[::1]', 'IPv6 带括号形不得被动')
  assert.equal(normalizeHostname(''), null)
})

// ── ⑦ 反向样本：既有事实不得被顺带改掉 ─────────────────────────────────────
test('N-7 反向样本：IPv4 尾点仍按私网挡；正常写法行为不变', () => {
  // URL 规范会把 `127.0.0.1.` 解析回 127.0.0.1（第 85 轮实测），所以这条靠的是私网闸门而不是尾点分支。
  const r = probe('https://127.0.0.1./', [])
  assert.equal(r.threw, true, '127.0.0.1 带尾点仍必须是私网拒绝')
  const p = probe('https://ok.test/p', [])
  assert.equal(p.threw, false, '公开站正常写法仍放行')
  assert.equal(navigated('https://ok.test/p').origin, 'https://ok.test')
  assert.equal(navigated('https://ok.test./p').origin, 'https://ok.test',
    'FQDN 写法归一化后，返回给会话的 origin 必须是正常写法 ⇒ approvedOrigins 里只有一份身份')
})

test('N-8 反向样本：d06~d09 的不变式在本轮重造后必须仍绿（重造不是把尾点杆拆掉）', () => {
  assert.equal(probe('https://blocked.test./p').threw, true, 'T1 不变式：尾点不得成为与 blocked origin 无关的通路')
  assert.equal(originOf('https://blocked.test..') === originOf(BLOCKED), false,
    'T4 精神：既不算归一也不算拒绝的第三种状态不得出现（双尾点不许被算成 blocked origin）')
})
