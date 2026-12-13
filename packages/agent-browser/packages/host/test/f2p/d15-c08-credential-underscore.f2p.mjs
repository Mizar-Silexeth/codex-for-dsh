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
 * 复用 a12 的夹具形状（Accessibility.getFullAXTree + DOM.describeNode + DOM.getBoxModel）。
 */
function mkCdp(fieldAttrs) {
  return {
    send: async (method) => {
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [{
            role: { value: 'textbox' },
            name: { value: 'contact' },
            value: { value: '13800001111' },   // 被测号码：若判据漏网，它会原样出现在快照里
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

const leaky = async (attrs) => {
  const snap = await captureSnapshot(mkCdp(attrs), session(), { store: false, strict: false })
  const node = snap.nodes[0]
  return { node, leaked: Object.values(node ?? {}).some(v => typeof v === 'string' && v.includes('13800001111')) }
}

// ── 三根正杆：现状必须红（这三类字段现在会漏） ────────────────────────────

test('C-08 ★红：下划线写法的凭据字段名必须视同凭据（DSH 词表只认 [- ] 不认 _）', async () => {
  // ⚑ 第 118 轮新增（CP-2 铲平时挖出的真缺口）。DSH 的 CREDENTIAL_PATTERN 里，多词凭据名一律写成
  //   `api[- ]?key` / `private[- ]?key` / `two[- ]?factor` 这种「连字符或空格」形式，**没有下划线分支**；
  //   而 HTML 表单里最常见的恰恰是下划线：现跑 `name.test(...)` 的结果是
  //     api_key / access_key / private_key / client_key / auth_key ⇒ **5 个全漏**
  //     api-key / api key / apikey ⇒ 3 个全中
  //   ⇒ 也就是说同一个字段只要把 name 从 api-key 写成 api_key，值就直接进快照。
  //   修法是一处字符类：`[- ]?` → `[-_ ]?`（同时覆盖 `two_factor`）。
  for (const nm of ['api_key', 'access_key', 'private_key', 'client_key', 'auth_key']) {
    const { leaked } = await leaky(['type', 'text', 'name', nm])
    assert.equal(leaked, false, `name=${nm} 的值照旧进了快照 ⇒ 词表缺下划线分支（值可能正是密钥本身）`)
  }
})
