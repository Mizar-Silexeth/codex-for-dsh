/**
 * F2P 草案杆 e04（差量闸 · 基线不可信就弃置）｜任务号 P0-20261213-④
 *
 * 参照件那一侧的形状（`台账` M-403 / M-404）：捕获一被判旧 ⇒ **丢世代 + 丢元素号表**，
 * 且重试环里 `disableDiffing: 用户要求 || 尝试次数 > 0` ⇒ **第二次强制全量**。
 * 判词是"宁贵不假"：宁可再花一整棵全量，也不发一份可能错位的增量。
 *
 * DSH 基线现状（23:15 冻结件）：`invalidateSnapshot()` 已经连同清掉 `session.snapshotRender`
 * （这一半已由并行会话补上），但基线身份**只比 generation**——
 * 同一 generation 内文档换了（主帧换了 / 基线不是当前那张快照）时，
 * 仍会拿旧页当可比基线 ⇒ 差分行会给出"看着合理但是假的"结论。本杆钉的就是这一档。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'

const axNode = (i, tag = '') => ({
  role: { value: 'button' }, name: { value: `b${i}${tag}` },
  ignored: false, backendDOMNodeId: 3000 + i,
})
const fakeCdp = list => ({
  send: async method => {
    if (method === 'Accessibility.getFullAXTree') return { nodes: list }
    if (method === 'DOM.describeNode') return { node: { attributes: [] } }
    return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } }
  },
})
const sessionOf = (frame = 'F1') => ({
  cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
  mainFrameId: frame,
  status: { origin: 'https://base.test', url: 'https://base.test/p', title: 'T' },
  snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
  frameOrigins: new Map(), clients: new Set(), activeNavigation: null,
})

test('E04 同 generation 但文档身份变了 ⇒ 必须判 document-changed 并交全量', async () => {
  const session = sessionOf('F1')
  await captureSnapshot(fakeCdp([axNode(1), axNode(2), axNode(3)]), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  // 主帧换了（等价于文档被换掉），但 generation 没动、基线也没人清
  session.mainFrameId = 'F2'
  const second = await captureSnapshot(fakeCdp([axNode(1), axNode(2), axNode(3)]), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  assert.equal(second.difference.available, false,
    '文档身份不可比时不得发差分：这是"宁可交全量也不交错位结构"的那条腿')
  assert.equal(second.difference.reason, 'document-changed')
  assert.ok(second.nodes.every(n => n.name !== undefined), '判不可用 ⇒ 全量文本必须照给')
})

test('E04 基线不是当前那张快照（被人换掉/已失效）⇒ 必须 no-base，不许沿用', async () => {
  const session = sessionOf()
  await captureSnapshot(fakeCdp([axNode(1), axNode(2)]), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  // 模拟"另一条路径换了当前快照但没走 invalidateSnapshot"：基线指向一张已经不存在的快照
  session.snapshot = { ...session.snapshot, snapshotId: 'a-forgotten-snapshot' }
  const second = await captureSnapshot(fakeCdp([axNode(1), axNode(2)]), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  assert.equal(second.difference.available, false)
  assert.equal(second.difference.reason, 'no-base',
    '基线失效的诚实写法是"没有基线"，不是拿旧账硬算一个 changed')
})

test('E04 P2P：跨 generation 与首拍两档既有行为不得回退', async () => {
  const fresh = sessionOf()
  const first = await captureSnapshot(fakeCdp([axNode(1)]), fresh, { store: false, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  assert.equal(first.difference.reason, 'no-base')
  assert.equal(first.difference.available, false)

  const session = sessionOf()
  await captureSnapshot(fakeCdp([axNode(1)]), session, { store: true, snapshotDiff: { gateMode: 'byte' } })
  const reconnected = { ...session, generation: 9, snapshot: { ...session.snapshot, generation: 9 } }
  const second = await captureSnapshot(fakeCdp([axNode(2)]), reconnected, { store: false, snapshotDiff: { gateMode: 'byte' } })
  assert.equal(second.difference.reason, 'generation-changed')
  assert.equal(second.difference.available, false)
})

test('E04 弃基线之后第一拍必须回到全量并重建基线（第二次不许还报 document-changed）', async () => {
  // 夹具放大到 60 枚（每枚带长名）：两枚的小树省不到 1000 B 地板，会被字节闸正当拦下，
  // 那时 reason 是 below-byte-floor 而不是 changed ⇒ 本杆要验的是"基线有没有重建"，别让夹具尺寸替它答错卷。
  const wide = n => Array.from({ length: n }, (_, i) => ({
    role: { value: 'button' }, name: { value: `wide-${i}-${'w'.repeat(40)}` },
    ignored: false, backendDOMNodeId: 3500 + i,
  }))
  const session = sessionOf('F1')
  await captureSnapshot(fakeCdp(wide(60)), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  session.mainFrameId = 'F2'
  const dropped = await captureSnapshot(fakeCdp(wide(60)), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  assert.equal(dropped.difference.reason, 'document-changed')
  assert.ok(dropped.nodes.every(n => typeof n.name === 'string'), '弃基线那一拍必须交全量')
  const recovered = await captureSnapshot(fakeCdp(wide(61)), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  assert.ok(['changed', 'unchanged'].includes(recovered.difference.reason),
    `弃基线后必须重建，下一拍应可比（实测 reason=${recovered.difference.reason}）`)
})
