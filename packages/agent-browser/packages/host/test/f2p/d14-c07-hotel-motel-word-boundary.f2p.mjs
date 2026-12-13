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

test('C-07 ★红：独立词 hotel / motel 不得被当成电话字段（钉本机生产的一个真缺陷）', async () => {
  // ⚑ 第 107 轮新增。本机 DSH 生产件在 16:14:42 被打上了 patch B，但落的是**旧坏版**：
  //   词表里 tel 的边界写成 `[\\w-]`（连续两个反斜杠）。在 JS 正则字面量里那等于字符类 `[w-]`，
  //   于是判定从「前后不得是单词字符」退化成「前后不得是 w 或 -」⇒
  //   `hotel` / `motel` 这类**独立词本身含 tel** 的字段会被误当电话凭据（node 读生产串实测：三条全 true）。
  //   ⇒ 而 C-06 用的 `motel-booking` / `hotel-list`（tel 后紧跟 `-`，`-` 恰在退化后的类里）不报错，
  //     所以我原来的反向样本**抓不到这个真缺陷**。这根杆补的就是这个洞。
  //   ⇒ 修好（单反斜杠）后本杆应转绿，届时请把它转正进 DSH 正式测试树。
  for (const id of ['hotel', 'motel']) {
    const { leaked } = await leaky(['type', 'text', 'id', id])
    assert.equal(leaked, true,
      `id=${id} 的值被抹掉了 ⇒ 脱敏词表的词边界退化成 [w-]，把独立词 ${id} 当成电话字段`
      + '（生产落地形态见 artifacts/PRODUCTION-SENTINEL.json）')
  }
})
