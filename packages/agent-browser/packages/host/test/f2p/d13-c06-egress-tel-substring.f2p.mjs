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

test('C-06 反向：tel 只作子串出现（motel/given-name）不得被当电话字段拦下', async () => {
  // ⚑ 第 87 轮新增：上一版的反向样本写的是 name="tell me more"（含独立词 tell ⇒ 正确被拦），
  //   我的期望错了（战役侧票 K-71）。真该测的是子串出现、前后都是单词字符那种。
  for (const [attrs, why] of [
    [['type','text','id','motel-booking'], 'id=motel-booking（含子串 motel，tel 前后都是单词字符）'],
    [['type','text','id','hotel-list'], 'id=hotel-list（含子串 hotel，tel 前后都是单词字符）'],
    [['type','text','autocomplete','given-name'], 'autocomplete=given-name（真名，不该当电话）'],
    [['type','text','name','q'], 'name=q 搜索框（值必可见）'],
  ]) {
    const {leaked, node} = await leaky(attrs)
    // 过拦的表征：值被抹掉（leaked=false）
    if (!leaked) throw new Error(`${why}：被过拦成凭据（值已被抹）——CREDENTIAL_PATTERN 的边界把子串也吞了`)
    assert.equal(leaked, true, `${why}：值应照旧可见，不该被过拦成凭据`)
  }
})
