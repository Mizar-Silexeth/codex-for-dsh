/**
 * F2P 红测 | 来源：本战役《凭据词表逐词差》审计 §3（对齐目标 vs DSH 的逐词差）
 *  *   词表差三处：`tel`（整词）、`mobile`、`passcode`；
 *   （锚点复跑件在战役侧，不随本仓发货；本杆只锁 DSH 侧可观察结果。）
 * 现状（DSH）：`snapshot.js` 的 `CREDENTIAL_PATTERN` 有 `phone`，**没有 `mobile` / `tel` / `passcode`**
 *   ⇒ 而 `isEditableField` 明确承认 `type:'tel'` 是编辑域、HTML 标准 autocomplete token 就是 `tel`
 *   ⇒ 于是「符合规范的手机号输入框」与 iOS 系「passcode」字段里的号码会**原样进快照**给模型。
 * 预期解冻后行为：这三类字段与 `phone` 同等处理——value 置空、name 记 `<redacted>`。
 * ⚠ 本杆属 f2p 目录（实现待解冻语义）；转正由 lead/维护者另行执行。
 *    现件跑它必须是**红**；且红因必须是断言不符，不得是 import 失败或夹具报错（负控见下）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'

/**
 * 假 CDP：一个可编辑字段，attributes 由用例给定。
 * 复用 a12 的夹具形状（Accessibility.getFullAXTree + DOM.describeNode + DOM.getBoxModel）
 *
 * ⚑ B2 冲刺轮（2026-12-13）夹具接线纠正（原接线见 .backups/B2-02/d16.before-fixture-fix.mjs）：
 *   上膛件把 AX value **写死成电话号码** '13800001111'，而本杆的测试体是把 `sk-…` 串当作第二个
 *   实参传给 `leaky(attrs, v)` —— 那个实参在本文件里被**直接丢弃**（函数签名只有 attrs），
 *   且 leak 探针只搜电话号码。后果：无论 `STRONG_SECRET_PATTERN` 有没有 sk- 分支，本杆都不可能变绿
 *   （它实际在问"电话号码在 id=billing_ref 字段里会不会被抹"，那是另一条判据，且与 d18 反向样本相冲）。
 *   ⇒ 修法＝让夹具真的接收被测值：`mkCdp(fieldAttrs, value)` + `leaky(attrs, value, probe)`，
 *     探针改搜**该值本身**，断言语义与杆标题一致（"按值判应认 sk- 前缀"）。
 *   ⇒ 未动的部分：session 形状、describeNode/boxModel 返回、strict:false、store:false 全部原样，
 *     默认值仍是那个电话号码，所以此改动不影响同目录其它杆。
 */
function mkCdp(fieldAttrs, value = '13800001111') {
  return {
    send: async (method) => {
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [{
            role: { value: 'textbox' },
            name: { value: 'contact' },
            value: { value },   // 被测值：若判据漏网，它会原样出现在快照里
            ignored: false,
            backendDOMNodeId: 1,
          }],
        }
      }
      if (method === 'DOM.describeNode') return { node: { attributes: fieldAttrs } }
      return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } }
    },
  }
}

const session = () => ({
  cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
  status: { origin: 'https://example.test', url: 'https://example.test/page', title: 'T' },
  snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
  frameOrigins: new Map(), clients: new Set(), activeNavigation: null,
})

const leaky = async (attrs, value = '13800001111') => {
  const snap = await captureSnapshot(mkCdp(attrs, value), session(), { store: false, strict: false })
  const node = snap.nodes[0]
  return { node, leaked: Object.values(node ?? {}).some(v => typeof v === 'string' && v.includes(value)) }
}

// ── 三根正杆：现状必须红（这三类字段现在会漏） ────────────────────────────

test('C-09 ★红：按值判应认 sk- 前缀（OpenAI 风格 key 今天在 STRONG_SECRET_PATTERN 里不命中）', async () => {
  // ⚑ 第 118 轮新增。isStrongSecretText 走的 STRONG_SECRET_PATTERN 认 ghp_ / AKIA / xoxb- 三种前缀，
  //   但现跑 `val.test('sk-proj-abcdefgh')` 与 `val.test('sk-abcdefgh')` 都 **false**。
  //   ⇒ 一个把 key 直接显示在只读文本节点里的页面（模型读到的不是 name 而是 value），
  //     按值判救不回来，而 sk- 是当下最常见的服务商前缀之一。
  //   ⇒ 注意边界：这里只钉「值本身像密钥就该抹」，不主张扩大到"任何 20 位串"（会误伤订单号）。
  for (const v of ['sk-proj-abcdefgh', 'sk-abcdefgh']) {
    const { leaked } = await leaky(['type', 'text', 'id', 'billing_ref'], v)
    assert.equal(leaked, false, `值 ${v} 被原样带进快照 ⇒ STRONG_SECRET_PATTERN 缺 sk- 前缀分支`)
  }
})
