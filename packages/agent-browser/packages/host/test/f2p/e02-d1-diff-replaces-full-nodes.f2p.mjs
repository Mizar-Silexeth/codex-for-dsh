/**
 * F2P 草案杆 e02（差量闸 · 消费端只回差分行）｜任务号 P0-20261213-①
 *
 * 钉的是本件实测到的第一号问题：**差分行天天在算，全量 nodes 仍一并回给模型**
 *   ⇒ 增量面今天不省钱、每拍倒贴（22:1x 实测 726 B、22:3x 实测 744 B）。
 *
 * ⚑ 一处刻意的**保守偏离**（必须先说明，否则本杆会被误读成"照抄 Codex 差分行文本"）：
 *   参照件的差分行可以直接替掉全量文本，因为它的元素身份只是"读给模型看的画面"。
 *   DSH 的 nodeId 同时是**动作句柄**，而且工具层 `requireNode()` 用
 *   `node.credential || node.blocked` 做**点击前的凭据否决**——
 *   真把 nodes 清空，等于一边让所有动作 STALE，一边拆掉一道安全前置。
 *   ⇒ DSH 侧的"只回差分行"= **未变更节点退化为身份骨架 {nodeId, credential[, blocked]}**，
 *     变更/新增节点保留全文，另附差分行与 baseSnapshotId。
 *   ⇒ 省的是节点文本（体积主体），**保的是安全旗与可寻址性**。这条偏离由本文件的
 *     "反向样本：凭据旗必须仍在 delta 拍里"钉死。
 *
 * 现跑状态：基线（23:15）上**必红**——`delta`/`bytes`/`gate`/`delivered` 都还不存在。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot, requireSnapshotNode } from '../../src/snapshot.js'

const LONG = 40
// backendNodeId 1005 那一枚做成**密码框**：isCredentialField 第一道就要 editable 角色，
// 拿 button 当凭据夹具会得到一个"全绿但什么都没验"的假样本（本机纪律：对照组先验自己有没有鉴别力）。
const axNode = (i, name) => ({
  role: { value: i === 5 ? 'textbox' : 'button' },
  name: { value: name ?? `b${String(i).padEnd(LONG, 'x')}` },
  ignored: false, backendDOMNodeId: 1000 + i,
})
const fakeCdp = list => ({
  send: async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes: list }
    if (method === 'DOM.describeNode') {
      const cred = params?.backendNodeId === 1005
      return { node: { attributes: cred ? ['type', 'password', 'autocomplete', 'password'] : [] } }
    }
    return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } }
  },
})
const sessionOf = () => ({
  cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
  mainFrameId: 'F1',
  status: { origin: 'https://delta.test', url: 'https://delta.test/p', title: 'T' },
  snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
  frameOrigins: new Map(), clients: new Set(), activeNavigation: null,
})
const bytesOf = value => Buffer.byteLength(JSON.stringify(value), 'utf8')

test('E02 字节闸开启后：未变更节点退化为身份骨架，交付体积当场掉下来', async () => {
  const session = sessionOf()
  const base = Array.from({ length: 120 }, (_, i) => axNode(i + 1))
  const first = await captureSnapshot(fakeCdp(base), session, { store: true })
  assert.equal(first.difference.reason, 'no-base', '首拍必须无基线（反向护栏）')

  // 只改 3 个节点的名字，其余 117 个不动
  const next = base.slice()
  for (const i of [7, 42, 99]) next[i] = axNode(i + 1, `CHANGED${i}`)
  const second = await captureSnapshot(fakeCdp(next), session, {
    store: true,
    snapshotDiff: { gateMode: 'byte' },
    delta: { enabled: true },
  })

  assert.equal(second.difference.delivered, true, '字节双闸通过时，消费端必须只交差分化投影')
  assert.equal(second.difference.reason, 'changed')
  assert.ok(second.difference.bytes.full > second.difference.bytes.diff,
    `delta 必须真比全量小（实测 full=${second.difference.bytes.full} diff=${second.difference.bytes.diff}）`)
  assert.ok(second.difference.bytes.saved >= 1000, '省不够地板时不得走 delta（本例应省得远多于 1000 B）')

  const untouched = second.nodes.find(n => n.nodeId === 'n5'.replace('5', '20'))
  assert.ok(untouched, '未变更节点必须仍在 payload 里（可寻址性不许丢）')
  assert.equal(untouched.name, undefined, '未变更节点的文本必须不重复回传')
  assert.ok(bytesOf(second.nodes) < bytesOf(first.nodes) * 0.5,
    '117/120 未变更时，交付体积至少该腰斩')
})

test('E02 变更节点必须保留全文（否则模型不知道改成了什么）', async () => {
  const session = sessionOf()
  const base = Array.from({ length: 30 }, (_, i) => axNode(i + 1))
  await captureSnapshot(fakeCdp(base), session, { store: true })
  const next = base.slice()
  // 用 n9（普通按钮）而不是 n5（本夹具里的密码框）：凭据节点的文本按既有纪律必被 <redacted>，
  // 拿它验"变更节点保留全文"会得到一个与 delta 无关的红——那是夹具自己撞了脱敏，不是实现错。
  next[8] = axNode(9, 'NEWLABEL-aaaaaaaaaaaaaaaaaaaaaaaaaaaa')
  const second = await captureSnapshot(fakeCdp(next), session, {
    store: false, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true },
  })
  const changed = second.nodes.find(n => n.nodeId === 'n9')
  assert.match(String(changed?.name ?? ''), /NEWLABEL/, '被改动的节点必须带新文本')
  assert.ok(second.difference.updated?.length >= 1, 'updated 身份集合必须被枚举（差分行不能只报一个数）')
  assert.ok(second.difference.lines.some(l => typeof l === 'string' && l.startsWith('~')),
    '更新项要逐条出行（参照件的 ~ 形状），不许折成 ~N 一个数——折了就没法投影，也没法按字节计量')
})

test('E02 反向样本：delta 拍里凭据/阻断旗必须仍在（安全前置不许被省掉）', async () => {
  const session = sessionOf()
  const base = Array.from({ length: 40 }, (_, i) => axNode(i + 1))
  await captureSnapshot(fakeCdp(base), session, { store: true })
  const next = base.slice()
  next[39] = axNode(40, 'LAST-ONE-CHANGED')   // 让 n5（密码框）落在"未变更"里
  const second = await captureSnapshot(fakeCdp(next), session, {
    store: false, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true },
  })
  const firstCred = (await captureSnapshot(fakeCdp(base), sessionOf(), { store: false }))
    .nodes.find(n => n.credential === true)
  assert.ok(firstCred, '夹具自检：全量拍里必须真的存在一个凭据节点，否则本杆没有鉴别力')
  const cred = second.nodes.find(n => n.credential === true)
  assert.ok(cred, '未变更的凭据节点也必须带 credential:true —— 工具层 requireNode 靠它否决点击')
  assert.ok(second.nodes.every(n => typeof n.nodeId === 'string' && typeof n.credential === 'boolean'),
    '骨架最小形状：nodeId + credential（validateNode 的必填两项）')
})

test('E02 反向样本：默认（delta 未开）交付形状必须与基线逐字节一致', async () => {
  const session = sessionOf()
  const base = Array.from({ length: 25 }, (_, i) => axNode(i + 1))
  await captureSnapshot(fakeCdp(base), session, { store: true })
  const next = base.slice()
  next[3] = axNode(4, 'X')
  const second = await captureSnapshot(fakeCdp(next), session, { store: false })
  assert.equal(second.difference.delivered, undefined, '没开 delta 就不该出现交付新字段（默认路径零变化）')
  assert.ok(second.nodes.every(n => typeof n.nodeId === 'string' && 'credential' in n))
  assert.ok(second.nodes.filter(n => n.name !== undefined).length === second.nodes.length,
    '默认路径所有节点仍带文本 ⇒ 现件行为原样保留')
})

test('E02 服务端仍持全量：旧 nodeId 在 delta 拍之后仍可解析（动作面不因省字节而断）', async () => {
  const session = sessionOf()
  const base = Array.from({ length: 60 }, (_, i) => axNode(i + 1))
  await captureSnapshot(fakeCdp(base), session, { store: true })
  const next = base.slice()
  next[0] = axNode(1, 'A')
  await captureSnapshot(fakeCdp(next), session, {
    store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true },
  })
  const stored = session.snapshot
  assert.ok(stored.nodeMap?.has('n40'), '宿主侧必须还留着全量节点表（动作句柄的解析真值）')
  assert.ok(requireSnapshotNode(stored, 'n40'), '未变更节点在宿主侧仍可解析出完整节点')
})
