/**
 * F2P 草案杆 e05（差量闸 · append-only / 空差有效 / 不可用不交残片）｜任务号 P0-20261213-④
 *
 * 三条来自参照件的纪律，逐条钉住：
 *   · **append-only**：差分化只能"新拍少发"，**绝不回写历史工具结果**——
 *     回写等于改会话前缀中段，缓存整段作废（本机事故二的正面形状）。
 *   · **空差 = 交白卷 = 有效结论**（`unchanged`，available=true），不许被写成"算不出来"；
 *     参照件那侧还配套一句文案："报无变化就别在没有中间动作时再调"——协议与文案必须咬合。
 *   · **降级交全量，不交残片**：闸判不可用时，差分行不得单独交付（available=false ⇒ 全量 nodes 照给）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'

const axNode = (i, tag = '') => ({
  role: { value: 'button' }, name: { value: `b${i}${tag}` },
  ignored: false, backendDOMNodeId: 4000 + i,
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
  status: { origin: 'https://aop.test', url: 'https://aop.test/p', title: 'T' },
  snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
  frameOrigins: new Map(), clients: new Set(), activeNavigation: null,
})
const wire = value => JSON.stringify(value)

test('E05 append-only：后一拍绝不回写前一次的交付对象', async () => {
  const session = sessionOf()
  const list = Array.from({ length: 20 }, (_, i) => axNode(i + 1))
  const first = await captureSnapshot(fakeCdp(list), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  const firstFrozen = wire(first)

  const changed = list.slice()
  changed[2] = axNode(3, '-CHANGED')
  await captureSnapshot(fakeCdp(changed), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  await captureSnapshot(fakeCdp(changed), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })

  assert.equal(wire(first), firstFrozen,
    '历史交付对象被后续拍改动 ⇒ 前缀中段变化，缓存整段作废；差分化必须只作用于新拍')
})

test('E05 空差是有效结论：unchanged ⇒ available=true 且 lines 为空', async () => {
  const session = sessionOf()
  const list = Array.from({ length: 12 }, (_, i) => axNode(i + 1))
  await captureSnapshot(fakeCdp(list), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  const second = await captureSnapshot(fakeCdp(list), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  assert.equal(second.difference.available, true, '空差不许被写成"算不出来"')
  assert.equal(second.difference.reason, 'unchanged')
  assert.deepEqual(second.difference.lines, [], '交白卷 = 空数组，不是缺字段')
  assert.equal(second.difference.delivered, true, '空差时全量文本最该省：骨架 + 空白卷即可')
  assert.ok(second.nodes.every(n => n.name === undefined))
})

test('E05 反向样本：闸判不可用时绝不单独交差分行（不交残片）', async () => {
  const session = sessionOf()
  // 小树：省不到地板 ⇒ available=false ⇒ 必须仍是全量文本，且 delivered 不为 true
  await captureSnapshot(fakeCdp([axNode(1), axNode(2)]), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  const second = await captureSnapshot(fakeCdp([axNode(1), axNode(2, 'X')]), session, { store: true, snapshotDiff: { gateMode: 'byte' }, delta: { enabled: true } })
  assert.equal(second.difference.available, false)
  assert.notEqual(second.difference.delivered, true, '不可用时不得标 delivered')
  assert.ok(second.nodes.every(n => typeof n.name === 'string' && n.name.length > 0),
    '不可用 ⇒ 全量文本照给；只给 lines 而不给文本就是交残片')
})

test('E05 P2P：差分行整体关闭（differenceLines:false / disabled）时，既有全量路径逐字节不变', async () => {
  const session = sessionOf()
  const list = Array.from({ length: 6 }, (_, i) => axNode(i + 1))
  const off = await captureSnapshot(fakeCdp(list), session, { store: true, snapshotDiff: { disabled: true } })
  assert.equal(off.difference.available, false)
  assert.equal(off.difference.reason, 'disabled')
  assert.ok(off.nodes.every(n => typeof n.name === 'string'))
  const second = await captureSnapshot(fakeCdp(list), session, { store: true, snapshotDiff: { disabled: true }, delta: { enabled: true } })
  assert.notEqual(second.difference.delivered, true, '关掉差分行这件事之后，delta 交付不得偷偷生效')
})
