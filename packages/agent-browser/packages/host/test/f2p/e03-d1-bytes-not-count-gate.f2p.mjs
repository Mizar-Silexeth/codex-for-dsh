/**
 * F2P 草案杆 e03（差量闸 · 按渲染字节的双闸，替代"变更条数"闸）｜任务号 P0-20261213-②
 *
 * 本件实测到的第二号问题：现件那条 `DIFFERENCE_LINE_BUDGET = 32` 数的是**变更条数**，
 * 而更新在渲染里被折成**一行** `~N` ⇒ 预算统计的对象与它想约束的体积不是同一个东西。
 * 硬后果（22:3x 真跑）：200 节点改 33 处 ⇒ 现件判 `budget-exceeded` 交 35,493 B 全量；
 * 同一例按参照件的字节双闸只发约 7 B 差分行 ⇒ **多付 35,486 B，且错在最该省的"大页面小改动"那一档**。
 *
 * ⚑ 两个常数必须分开命名，且不许混来源：
 *   · 地板 1000 B 与比率 7/10 = **本仓逆向台账在合成树上的实测标定值**（source: internal-ledger，
 *     账在 本仓逆向台账 §S4·M-401），
 *     形状可借，**但 DSH 自己的真页分布尚未标定** ⇒ 必须可配置、必须先影子实测。
 *     （参照件侧的阈值语义是**未关账项**：上游研究终稿的阈值一节 已把“600 行”这一猜测值打回 ⇒ 不许贴 reference-calibrated。）
 *   · 条数 32 = **DSH 自定工程数**（source: dsh-engineering），本件已声明它不是参照件常数，
 *     换成字节闸后它退成兼容路径，**不许被读成"Codex 的数"**。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'
import { byteGateVerdict } from '../../src/sweep.js'
import { DIFFERENCE_BYTE_GATE, DIFFERENCE_COUNT_BUDGET } from '../../src/protocol.js'

const axNode = (i, name) => ({
  role: { value: 'button' }, name: { value: name ?? `label-${i}-${'y'.repeat(28)}` },
  ignored: false, backendDOMNodeId: 2000 + i,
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
  status: { origin: 'https://gate.test', url: 'https://gate.test/p', title: 'T' },
  snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
  frameOrigins: new Map(), clients: new Set(), activeNavigation: null,
})
const shoot = async (session, list, snapshotDiff, delta = { enabled: true }) =>
  captureSnapshot(fakeCdp(list), session, { store: true, snapshotDiff, delta })

test('E03 组 A：小树改几处，省不到地板 ⇒ 必须判 below-byte-floor 并交全量', async () => {
  const session = sessionOf()
  const base = Array.from({ length: 4 }, (_, i) => axNode(i + 1))
  await shoot(session, base, { gateMode: 'byte' })
  const next = base.slice()
  next[0] = axNode(1, 'aa')
  const second = await shoot(session, next, { gateMode: 'byte' })
  assert.equal(second.difference.available, false, '省不够地板时不得走差分化交付')
  assert.equal(second.difference.reason, 'below-byte-floor')
  assert.ok(second.nodes[0].name !== undefined, '判不可用时必须照常给全量（不交残片）')
  assert.ok(second.difference.bytes.saved < DIFFERENCE_BYTE_GATE.floorBytes)
})

test('E03 组 B-真：大页面小改动（33/200）在字节闸下应放行、在条数闸下应回全量', async () => {
  const mk = () => Array.from({ length: 200 }, (_, i) => axNode(i + 1))
  const changed = () => { const list = mk(); for (let i = 0; i < 33; i += 1) list[i] = axNode(i + 1, `Z${i}${'q'.repeat(24)}`); return list }

  const countSession = sessionOf()
  await shoot(countSession, mk(), { gateMode: 'count' })
  const byCount = await shoot(countSession, changed(), { gateMode: 'count' })
  assert.equal(byCount.difference.reason, 'budget-exceeded')
  assert.equal(byCount.difference.delivered, undefined)

  const byteSession = sessionOf()
  await shoot(byteSession, mk(), { gateMode: 'byte' })
  const byByte = await shoot(byteSession, changed(), { gateMode: 'byte' })
  assert.equal(byByte.difference.available, true, '字节闸必须放行这一档（省的是全量减投影）')
  assert.equal(byByte.difference.reason, 'changed')
  assert.equal(byByte.difference.delivered, true)
  assert.ok(byByte.difference.bytes.saved > 1000,
    `省额必须过地板（实测 saved=${byByte.difference.bytes.saved}）`)
  assert.ok(byByte.difference.bytes.ratioMilli <= 700,
    `比率必须不超帽（实测 ‰=${byByte.difference.bytes.ratioMilli}）`)
  assert.ok(Buffer.byteLength(JSON.stringify(byByte.nodes), 'utf8')
    < Buffer.byteLength(JSON.stringify(byCount.nodes), 'utf8') * 0.5,
    '同一改动：字节闸下的交付体积必须显著小于条数闸下交的全量')
})

test('E03 组 C：大页面大改动（180/200）比率超帽 ⇒ over-byte-ratio 并交全量', async () => {
  const session = sessionOf()
  await shoot(session, Array.from({ length: 200 }, (_, i) => axNode(i + 1)), { gateMode: 'byte' })
  const heavy = Array.from({ length: 200 }, (_, i) => axNode(i + 1, i < 180 ? `HEAVY${i}${'k'.repeat(20)}` : undefined))
  const second = await shoot(session, heavy, { gateMode: 'byte' })
  assert.equal(second.difference.available, false, '改得太狠时差分化不划算，必须回全量')
  assert.ok(['over-byte-ratio', 'below-byte-floor'].includes(second.difference.reason),
    `大改必须被两条字节闸之一拦下（实测 ${second.difference.reason}）`)
  assert.ok(second.difference.bytes.ratioMilli > 700 || second.difference.bytes.saved < 1000,
    '判决必须与字节账自洽：说"不划算"就得有对应的数')
  assert.ok(second.nodes.filter(n => n.name !== undefined).length > 100, '判不可用 ⇒ 全量文本照给')
})

test('E03 比率腿直测：省够地板但比率超帽 ⇒ 必须是 over-byte-ratio（纯函数，不靠夹具碰运气）', () => {
  // 全量 100k、差分 85k ⇒ 省 15k 过地板(1000) ✅，比率 0.85 破帽(0.70) ❌ ⇒ 只能由比率闸解释
  const verdict = byteGateVerdict({ full: 100_000, diff: 85_000, saved: 15_000, ratioMilli: 850 }, {})
  assert.equal(verdict.available, false)
  assert.equal(verdict.reason, 'over-byte-ratio',
    '比率腿若永不触发，双闸就退化成单闸——本件实测到的正是"只有一条腿在动"的形态')
  // 反向：省不够地板时，不得被比率腿抢答（地板先判）
  assert.equal(byteGateVerdict({ full: 4_000, diff: 3_600, saved: 400, ratioMilli: 900 }, {}).reason, 'below-byte-floor')
  // 两闸皆过 ⇒ 放行
  assert.equal(byteGateVerdict({ full: 40_000, diff: 8_000, saved: 32_000, ratioMilli: 200 }, {}).available, true)
})

test('E03 常数诚实性：地板/比率标为内部台账标定，条数标为 DSH 自定，且都可配置', async () => {
  assert.equal(DIFFERENCE_BYTE_GATE.source, 'internal-ledger',
    '地板与比率出自本仓逆向台账（§S4·M-401，合成树实测标定）；参照件侧阈值未关账，不许贴"参照件标定"的签')
  assert.equal(DIFFERENCE_COUNT_BUDGET.source, 'dsh-engineering',
    '32 是 DSH 自定的工程数，标错来源=把它读成"Codex 的常数"')
  assert.equal(DIFFERENCE_BYTE_GATE.floorBytes, 1000)
  assert.equal(DIFFERENCE_BYTE_GATE.ratioNumerator, 7)
  assert.equal(DIFFERENCE_BYTE_GATE.ratioDenominator, 10)

  // 可配置性：把地板抬到不可能达标 ⇒ 必须退回全量（证明阈值不是硬编码在算式里）
  const session = sessionOf()
  await shoot(session, Array.from({ length: 60 }, (_, i) => axNode(i + 1)), { gateMode: 'byte' })
  const next = Array.from({ length: 60 }, (_, i) => axNode(i + 1, i === 5 ? 'TWEAK' : undefined))
  const raised = await shoot(session, next, { gateMode: 'byte', floorBytes: 5_000_000 })
  assert.equal(raised.difference.reason, 'below-byte-floor', '地板可调 ⇒ 调到天上就必须判不可用')
  assert.ok(raised.nodes.filter(n => n.name !== undefined).length > 0)
})
