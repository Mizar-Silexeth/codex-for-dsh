/**
 * F2P 草案杆 e06（差量闸 · 影子实测：先量收益，不改行为）｜任务号 P0-20261213-②
 *
 * 参照件那侧最值钱的一条方法论不是某个具体优化，而是**影子短路**：
 *   收益预估先进账、**不进返回路径**；四条件里那条"没有任何未了结子帧"更说明
 *   ——**页面还在动的时候不配给收益预估**。（`台账` M-604）
 *
 * 本杆把同一招用在字节闸上：`gateMode:'shadow'` 时
 *   · 交付判决**必须与条数闸逐字相同**（默认行为零变更 ⇒ 不可能把用户拖慢）；
 *   · 但字节账必须落在 `difference.bytes` 上，且 `difference.shadow` 里
 *     要写明"若按字节闸会怎么判"——这就是维护者真正需要的那批数据（`OP-03`）。
 *
 * 现跑状态：基线（23:15）上**必红**（`bytes`/`shadow` 均不存在）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'

const axNode = (i, name) => ({
  role: { value: 'button' }, name: { value: name ?? `label-${i}-${'m'.repeat(30)}` },
  ignored: false, backendDOMNodeId: 5000 + i,
})
const fakeCdp = list => ({
  send: async method => {
    if (method === 'Accessibility.getFullAXTree') return { nodes: list }
    if (method === 'DOM.describeNode') return { node: { attributes: [] } }
    return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } }
  },
})
const sessionOf = () => ({
  cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
  mainFrameId: 'F1',
  status: { origin: 'https://shadow.test', url: 'https://shadow.test/p', title: 'T' },
  snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
  frameOrigins: new Map(), clients: new Set(), activeNavigation: null,
})
const shoot = (session, list, snapshotDiff, delta = { enabled: true }) =>
  captureSnapshot(fakeCdp(list), session, { store: true, snapshotDiff, delta })
const wire = value => JSON.stringify(value)

test('E06 影子：交付判决与条数闸逐字相同，但字节账与"本会怎么判"必须在场', async () => {
  const base = Array.from({ length: 200 }, (_, i) => axNode(i + 1))
  const changed = base.slice()
  for (let i = 0; i < 33; i += 1) changed[i] = axNode(i + 1, `W${i}${'n'.repeat(24)}`)

  // 同一输入，两条独立会话分别走 count 与 shadow ⇒ 交付必须逐字相同
  const countSession = sessionOf()
  await shoot(countSession, base, { gateMode: 'count' })
  const byCount = await shoot(countSession, changed, { gateMode: 'count' })

  const shadowSession = sessionOf()
  await shoot(shadowSession, base, { gateMode: 'shadow' })
  const byShadow = await shoot(shadowSession, changed, { gateMode: 'shadow' })

  assert.equal(byShadow.difference.reason, byCount.difference.reason,
    '影子模式不得改变判决：它是账，不是闸')
  assert.equal(wire(byShadow.nodes.map(n => n.nodeId)), wire(byCount.nodes.map(n => n.nodeId)))
  assert.ok(byShadow.nodes.every(n => typeof n.name === 'string' && n.name.length > 0),
    '影子模式下仍交全量（收益只记账，不兑现）')

  assert.ok(byShadow.difference.bytes, '影子必须留字节账（否则 OP-03 永远拿不到数）')
  assert.ok(byShadow.difference.bytes.full > 0 && byShadow.difference.bytes.diff > 0)
  assert.equal(byShadow.difference.shadow.mode, 'shadow')
  assert.equal(byShadow.difference.shadow.wouldDeliver, true,
    '这一档正是本件实测到的"条数闸多付 35,486 B"的那一档：字节闸会说该走差分')
  assert.equal(byShadow.difference.shadow.wouldReason, 'changed')
  assert.equal(byShadow.difference.delivered, undefined, '影子不许顺手把交付改掉')
})

test('E06 影子的反向：条数闸放行而字节闸会否决时，仍按条数交付、并把"会否决"记下来', async () => {
  const tiny = [axNode(1), axNode(2), axNode(3)]
  const session = sessionOf()
  await shoot(session, tiny, { gateMode: 'shadow' })
  const changed = tiny.slice()
  changed[1] = axNode(2, 'ONLY-ONE-TWEAK')
  const second = await shoot(session, changed, { gateMode: 'shadow' })
  assert.equal(second.difference.available, true, '条数闸判可用 ⇒ 影子必须照它交付')
  assert.equal(second.difference.reason, 'changed')
  assert.equal(second.difference.shadow.wouldDeliver, false,
    `省不够地板时字节闸会说"不"（实测 saved=${second.difference.bytes.saved}）`)
  assert.equal(second.difference.shadow.wouldReason, 'below-byte-floor')
  assert.ok(second.nodes.every(n => typeof n.name === 'string'), '影子模式仍交全量文本')
})

test('E06 影子不写盘外溢：shadow/bytes 只在 difference 内，Host 出参键集合不得因此变宽', async () => {
  const session = sessionOf()
  const first = await shoot(session, Array.from({ length: 5 }, (_, i) => axNode(i + 1)), { gateMode: 'shadow' })
  const keys = Object.keys(first).sort()
  const baselineKeys = ['createdAt', 'difference', 'expiresAt', 'fence', 'generation', 'nodes', 'origin',
    'reduction', 'revision', 'sessionId', 'snapshotId', 'targetId', 'title', 'truncated', 'truncation', 'url']
  assert.deepEqual(keys, baselineKeys, '新增观测必须塞进已存在的 difference 对象，别再开顶层键（e01 那条契约教训）')
})
