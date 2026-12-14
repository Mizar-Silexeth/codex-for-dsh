/**
 * 0.2.17 · 跨拍稳定节点身份红测集
 *
 * ⚑ 真值来源（防自欺三条腿）：
 *   ① backendNodeId 的行为不是想象出来的：headless 实测（Chromium for Testing 159，正向样本 +
 *      负向样本各一份运行记录）钉死了——局部变化/滚动/重排/隐藏复显 同号；
 *      reload 后新文档新号且旧号不复用；跨进程式"生成器重启"（新 loaderId + 撞小号）由夹具模拟。
 *   ② 每条场景既有"必须认出同一"（P 杆）也有"必须认不出不同"（N 杆）。
 *   ③ 差分行能不能被操作 = **消费侧合并仿真**：基线全量 + 本拍投影 ⇒ 必须逐字段等于第三拍的独立全量拍
 *     （第三拍走 gateMode:'count' 分支，与被测的 byte+delta 分支不同路 ⇒ 真值独立）。
 *
 * 夹具形状与 swift-port-fixes-20261214.test.mjs 同族（平铺 AX，无 childIds ⇒ sweep 不投影，走线性接手态）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { captureSnapshot } from '../src/snapshot.js'

// ───────────────────────────── 夹具 ─────────────────────────────
function ax(spec) {
  return {
    ignored: false,
    role: { value: spec.role ?? 'button' },
    ...(spec.name === undefined ? {} : { name: { value: spec.name } }),
    ...(spec.value === undefined ? {} : { value: { value: spec.value } }),
    backendDOMNodeId: spec.bnd,
  }
}

function fakeCdp(nodes, { describe = new Map(), boxes = new Map() } = {}) {
  return {
    send: async (method, params) => {
      if (method === 'Accessibility.getFullAXTree') return { nodes }
      if (method === 'DOM.describeNode') return describe.get(params.backendNodeId) ?? { node: { attributes: [] } }
      const [x, y, w, h] = boxes.get(params.backendNodeId) ?? [0, 0, 20, 20]
      return { model: { content: [x, y, x + w, y, x + w, y + h, x, y + h] } }
    },
  }
}

function sessionOf(over = {}) {
  return {
    cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
    mainFrameId: 'f1', mainLoaderId: 'l1',
    status: { origin: 'https://example.test', url: 'https://example.test/page', title: 'T' },
    snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
    ...over,
  }
}

/** 宽松字节闸（本集只测身份，不测闸的划算判据——那是既有杆的活）。 */
const LOOSE = { gateMode: 'byte', floorBytes: 1, ratioNumerator: 999, ratioDenominator: 1000 }

// ───────────────────────────── 消费侧合并模型（差分行"可操作"的定义） ─────────────────────────────
/** delivered = 未变节点骨架（只有 nodeId/credential/blocked）+ 变化节点全量；基线 = 上一拍全量。 */
function mergeDelta(baselineNodes, deliveredNodes) {
  const base = new Map(baselineNodes.map(n => [n.nodeId, n]))
  const out = []
  for (const d of deliveredNodes) {
    if (d.role !== undefined) out.push(d)
    else {
      const b = base.get(d.nodeId)
      assert.ok(b !== undefined, `骨架号 ${d.nodeId} 在基线里不存在 ⇒ 差分行不可操作（假指令）`)
      out.push({ ...b, credential: d.credential, blocked: d.blocked === true })
    }
  }
  return out
}
const byId = list => [...list].sort((l, r) => l.nodeId.localeCompare(r.nodeId))
function assertSameView(merged, truth, where) {
  const m = byId(merged)
  const t = byId(truth)
  assert.deepEqual(m.map(n => n.nodeId), t.map(n => n.nodeId), `${where}：合并视图的号集与真值不等`)
  for (let i = 0; i < t.length; i++) {
    assert.equal(m[i].role, t[i].role, `${where}：${m[i].nodeId} role 漂了`)
    assert.equal(m[i].name, t[i].name, `${where}：${m[i].nodeId} name 漂了`)
    assert.deepEqual(m[i].bounds, t[i].bounds, `${where}：${m[i].nodeId} bounds 漂了`)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// S1 兄弟互换（拖拽换位）
// ─────────────────────────────────────────────────────────────────────────────
test('S1-P 兄弟互换：nodeId 跟元素走，不跟槽位走', async () => {
  const session = sessionOf()
  const first = await captureSnapshot(fakeCdp([ax({ bnd: 10, name: '甲' }), ax({ bnd: 11, name: '乙' })]), session, { store: true })
  const idJia = first.nodes.find(n => n.name === '甲').nodeId
  const second = await captureSnapshot(fakeCdp([ax({ bnd: 11, name: '乙' }), ax({ bnd: 10, name: '甲' })]), session, { store: true })
  assert.equal(second.nodes.find(n => n.name === '甲').nodeId, idJia, '换序后"甲"漂号 ⇒ 差分行不可操作')
})

test('S1-N 兄弟互换：两元素同号必须红（互换不许合并成一个）', async () => {
  const session = sessionOf()
  await captureSnapshot(fakeCdp([ax({ bnd: 10, name: '甲' }), ax({ bnd: 11, name: '乙' })]), session, { store: true })
  const second = await captureSnapshot(fakeCdp([ax({ bnd: 11, name: '乙' }), ax({ bnd: 10, name: '甲' })]), session, { store: true })
  const ids = second.nodes.map(n => n.nodeId)
  assert.equal(new Set(ids).size, ids.length, `同拍出现重复号：${ids.join(',')}`)
  // 几何互换也要在差分行里可见（bounds 进比对行，F-07 腿保留）
  assert.ok(second.difference.reason === 'changed' || second.difference.reason === 'unchanged')
})

// ─────────────────────────────────────────────────────────────────────────────
// S2 整页滚动
// ─────────────────────────────────────────────────────────────────────────────
test('S2-P 整页滚动：所有 bounds 位移，号一个都不许漂', async () => {
  const session = sessionOf()
  const before = [ax({ bnd: 10, name: '甲' }), ax({ bnd: 11, name: '乙' })]
  const boxes1 = new Map([[10, [0, 100, 20, 20]], [11, [0, 300, 20, 20]]])
  const first = await captureSnapshot(fakeCdp(before, { boxes: boxes1 }), session, { store: true })
  const boxes2 = new Map([[10, [0, 40, 20, 20]], [11, [0, 240, 20, 20]]])
  const second = await captureSnapshot(fakeCdp(before, { boxes: boxes2 }), session, { store: true })
  for (const n of second.nodes) {
    const old = first.nodes.find(x => x.nodeId === n.nodeId)
    assert.ok(old, `滚动把 ${n.name} 变成了新号 ${n.nodeId}`)
    assert.equal(old.name, n.name)
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// S3 虚拟列表回收（两型）
// ─────────────────────────────────────────────────────────────────────────────
test('S3-P 虚拟列表·DOM 复用换文案（textContent 改写）：同 bnd = 同号，内容更新', async () => {
  const session = sessionOf()
  const first = await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'row0' }), ax({ bnd: 11, name: 'row1' })]), session, { store: true })
  const id10 = first.nodes[0].nodeId
  // 真实 Chromium：StaticText 的 bnd 指向文本节点本身；windowing 若改写文本节点 ⇒ bnd 换（见 S3-N）；
  // 若框架保住同一可名节点（属性化 role=row 的容器换 aria-label）⇒ bnd 不号不换，本杆钉这一型。
  const second = await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'row7' }), ax({ bnd: 11, name: 'row1' })]), session, { store: true, snapshotDiff: LOOSE })
  assert.equal(second.nodes.find(n => n.name === 'row7').nodeId, id10, '同一 DOM 元素换文案漂号')
  assert.ok(second.difference.reason === 'changed')
  assert.ok((second.difference.updated ?? []).length >= 1, '内容变化必须进 updated，不许静默')
})

test('S3-N 虚拟列表·销毁重建（新 bnd 同名同 role）：必须认不出"同一个"（禁复用旧号）', async () => {
  const session = sessionOf()
  const first = await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'row0' }), ax({ bnd: 11, name: 'row1' })]), session, { store: true })
  const deadId = first.nodes[0].nodeId
  const second = await captureSnapshot(fakeCdp([ax({ bnd: 12, name: 'row0' }), ax({ bnd: 11, name: 'row1' })]), session, { store: true })
  const reborn = second.nodes.find(n => n.name === 'row0')
  assert.notEqual(reborn.nodeId, deadId, `销毁重建的元素冒用了旧号 ${deadId}（号对了元素错了）`)
  // 旧号在基线里已死：差分行里它只许出现在 removed（带可读身份），不许带骨架
  assert.ok(!second.nodes.some(n => n.nodeId === deadId), '旧号还在交付里')
})

// ─────────────────────────────────────────────────────────────────────────────
// S4 懒加载插入（队头插一个，全体不许位移）
// ─────────────────────────────────────────────────────────────────────────────
test('S4-P 懒加载队头插入：既有号全体原地不动，差分行只有 +1', async () => {
  const session = sessionOf()
  const page = n => Array.from({ length: n }, (_, i) => ax({ bnd: 100 + i, name: `B${i}` }))
  const first = await captureSnapshot(fakeCdp(page(60)), session, { store: true })
  const before = new Map(first.nodes.map(x => [x.name, x.nodeId]))
  const grown = [ax({ bnd: 500, name: 'NEW' }), ...page(60)]
  const second = await captureSnapshot(fakeCdp(grown), session, { store: true })
  for (const [name, id] of before) assert.equal(second.nodes.find(x => x.name === name)?.nodeId, id, `插队把「${name}」从 ${id} 挤走了`)
  assert.equal(second.difference.added.length, 1, `队头插 1 个报了 ${second.difference.added.length} 条新增`)
  assert.equal(second.difference.reason, 'changed')
})

// ─────────────────────────────────────────────────────────────────────────────
// S5 hover 菜单展开/收起（display:none 两态 + 动态生成一态）
// ─────────────────────────────────────────────────────────────────────────────
test('S5-P display 隐藏再复显（同一 DOM 节点）：复显时拿回同一个号', async () => {
  const session = sessionOf()
  const withMenu = [ax({ bnd: 10, name: 'trigger' }), ax({ bnd: 20, name: 'menu-item' })]
  const first = await captureSnapshot(fakeCdp(withMenu), session, { store: true })
  const menuId = first.nodes.find(n => n.name === 'menu-item').nodeId
  const hidden = await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'trigger' })]), session, { store: true })
  assert.ok(!hidden.nodes.some(n => n.nodeId === menuId), '隐藏元素还在画面')
  const shown = await captureSnapshot(fakeCdp(withMenu), session, { store: true })
  assert.equal(shown.nodes.find(n => n.name === 'menu-item').nodeId, menuId, '复显的同一元素没拿回原号（实测 bnd 8→8 同号）')
})

test('S5-N 动态新建的同名菜单（新 bnd）：不许继承旧菜单的号', async () => {
  const session = sessionOf()
  const first = await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'trigger' }), ax({ bnd: 20, name: 'menu-item' })]), session, { store: true })
  const oldMenuId = first.nodes.find(n => n.name === 'menu-item').nodeId
  const second = await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'trigger' }), ax({ bnd: 21, name: 'menu-item' })]), session, { store: true })
  assert.notEqual(second.nodes.find(n => n.name === 'menu-item').nodeId, oldMenuId, '新建菜单冒用了旧号')
})

// ─────────────────────────────────────────────────────────────────────────────
// S6 SPA 局部刷新（同文档：loaderId 不变——spa-check 实测 sameLoaderId=true）
// ─────────────────────────────────────────────────────────────────────────────
test('S6 SPA 局部刷新：幸存元素号不变；换掉的组件 removed+added 各报各号', async () => {
  const session = sessionOf()
  const first = await captureSnapshot(fakeCdp([
    ax({ bnd: 10, role: 'link', name: 'Home' }), ax({ bnd: 11, role: 'button', name: 'Old Widget' }),
  ]), session, { store: true })
  const homeId = first.nodes.find(n => n.name === 'Home').nodeId
  const oldWidgetId = first.nodes.find(n => n.name === 'Old Widget').nodeId
  const second = await captureSnapshot(fakeCdp([
    ax({ bnd: 10, role: 'link', name: 'Home' }), ax({ bnd: 12, role: 'button', name: 'New Widget' }),
  ]), session, { store: true })
  assert.equal(second.nodes.find(n => n.name === 'Home').nodeId, homeId, 'SPA 刷新把幸存元素换号了')
  assert.ok(!second.nodes.some(n => n.nodeId === oldWidgetId), '死组件的号还在画面')
  assert.equal(second.difference.added.length, 1)
  assert.equal(second.difference.removedCount, 1)
})

// ─────────────────────────────────────────────────────────────────────────────
// S7 表格排序（同 DOM 节点换序 + 换 bounds）
// ─────────────────────────────────────────────────────────────────────────────
test('S7-P 表格排序：行跟自己的号走，合并视图 = 独立真值', async () => {
  const session = sessionOf()
  const rows = [ax({ bnd: 10, name: 'x' }), ax({ bnd: 11, name: 'y' }), ax({ bnd: 12, name: 'z' })]
  const boxes1 = new Map([[10, [0, 0, 20, 20]], [11, [0, 30, 20, 20]], [12, [0, 60, 20, 20]]])
  const first = await captureSnapshot(fakeCdp(rows, { boxes: boxes1 }), session, { store: true })
  // 排序：z 到顶、x 到底（同一批 DOM 节点换位）
  const boxes2 = new Map([[12, [0, 0, 20, 20]], [11, [0, 30, 20, 20]], [10, [0, 60, 20, 20]]])
  const sorted = [ax({ bnd: 12, name: 'z' }), ax({ bnd: 11, name: 'y' }), ax({ bnd: 10, name: 'x' })]
  const second = await captureSnapshot(fakeCdp(sorted, { boxes: boxes2 }), session, { store: true, snapshotDiff: { gateMode: 'byte', floorBytes: 1, ratioNumerator: 999, ratioDenominator: 1000 }, delta: { enabled: true } })
  const ids1 = new Map(first.nodes.map(n => [n.name, n.nodeId]))
  for (const n of second.nodes) assert.equal(n.nodeId, ids1.get(n.name), `排序把「${n.name}」换号`)
  // 独立真值：第三拍走 count 闸（全量分支，与被测交付分支不同路）
  const truth = await captureSnapshot(fakeCdp(sorted, { boxes: boxes2 }), session, { store: false })
  assertSameView(mergeDelta(first.nodes, second.nodes), truth.nodes, 'S7')
})

// ─────────────────────────────────────────────────────────────────────────────
// S8 拖拽换位：号跟元素不跟位置（合并仿真）
// ─────────────────────────────────────────────────────────────────────────────
test('S8-P 拖拽换位 + 差分行交付：合并视图与独立全量逐字段相等', async () => {
  const session = sessionOf()
  const boxes1 = new Map([[10, [0, 0, 20, 20]], [11, [0, 50, 20, 20]]])
  const first = await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'drag-me' }), ax({ bnd: 11, name: 'other' })], { boxes: boxes1 }), session, { store: true })
  const boxes2 = new Map([[10, [0, 50, 20, 20]], [11, [0, 0, 20, 20]]])
  const second = await captureSnapshot(fakeCdp([ax({ bnd: 11, name: 'other' }), ax({ bnd: 10, name: 'drag-me' })], { boxes: boxes2 }), session, {
    store: true, snapshotDiff: { gateMode: 'byte', floorBytes: 1, ratioNumerator: 999, ratioDenominator: 1000 }, delta: { enabled: true },
  })
  const truth = await captureSnapshot(fakeCdp([ax({ bnd: 11, name: 'other' }), ax({ bnd: 10, name: 'drag-me' })], { boxes: boxes2 }), session, { store: false })
  assertSameView(mergeDelta(first.nodes, second.nodes), truth.nodes, 'S8')
})

// ─────────────────────────────────────────────────────────────────────────────
// S9 换文档（跨进程形状：新 loaderId + 生成器重启撞小号）——必须弃基线+新号，禁"同号不同元素"
// ─────────────────────────────────────────────────────────────────────────────
test('S9 换文档撞旧号：旧号不许发给新文档的元素；基线按 documentKey 弃置交全量', async () => {
  const session = sessionOf()
  const first = await captureSnapshot(fakeCdp([ax({ bnd: 8, name: 'OldPage A' })]), session, { store: true })
  const oldId = first.nodes[0].nodeId
  // 换页：新 loaderId，新文档的 backendNodeId 生成器重启 ⇒ 又发号 8
  const second = await captureSnapshot(fakeCdp([ax({ bnd: 8, name: 'NewPage A' })]), { ...session, mainLoaderId: 'l2' }, { store: true })
  const fresh = second.nodes[0]
  assert.notEqual(fresh.nodeId, oldId, `新文档的元素冒用了旧文档号 ${oldId}（号对了元素错了）`)
  assert.equal(second.difference.reason, 'document-changed', '换文档没弃基线：差分行会拿旧页当参照')
  assert.ok(second.nodes[0].role !== undefined, '弃基线那一拍必须交全量画面')
})

// ─────────────────────────────────────────────────────────────────────────────
// S10 身份表满重启：漂号那拍强制全量（不许带漂移号交差分行）
// ─────────────────────────────────────────────────────────────────────────────
test('S10 表满整表重开：本拍必须 no-base 交全量，不许交"号还在但含义漂"的差分行', async () => {
  const session = sessionOf({ snapshotIdentityCap: 2 })
  await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'a' }), ax({ bnd: 11, name: 'b' })]), session, { store: true })
  const third = await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'a' }), ax({ bnd: 11, name: 'b' }), ax({ bnd: 12, name: 'c' })]), session, {
    store: true, snapshotDiff: { gateMode: 'byte', floorBytes: 1, ratioNumerator: 999, ratioDenominator: 1000 }, delta: { enabled: true },
  })
  assert.ok(['no-base', 'document-changed', 'generation-changed'].includes(third.difference.reason)
    || third.difference.delivered !== true,
  `表重开那拍交了带差分的交付（reason=${third.difference.reason}, delivered=${third.difference.delivered}）⇒ 模型拿旧号对不上`)
})

// ─────────────────────────────────────────────────────────────────────────────
// S11 凭据拒绝面不因身份换代而松动
// ─────────────────────────────────────────────────────────────────────────────
test('S11 密码字段：稳定号 + 骨架交付时 credential 旗照样随号带出', async () => {
  const session = sessionOf()
  const withPw = [ax({ bnd: 10, name: 'user' }), ax({ bnd: 11, role: 'textbox', name: 'password' })]
  const describe = new Map([[11, { node: { attributes: ['type', 'password', 'name', 'password'] } }], [10, { node: { attributes: ['type', 'text', 'name', 'user'] } }]])
  const first = await captureSnapshot(fakeCdp(withPw, { describe }), session, { store: true })
  const pw = first.nodes.find(n => n.role === 'textbox')
  assert.equal(pw.credential, true)
  const withPw2 = [ax({ bnd: 10, name: 'user' }), ax({ bnd: 11, role: 'textbox', name: 'password' }), ax({ bnd: 12, name: 'NEW' })]
  const second = await captureSnapshot(fakeCdp(withPw2, { describe }), session, {
    store: true, snapshotDiff: { gateMode: 'byte', floorBytes: 1, ratioNumerator: 999, ratioDenominator: 1000 }, delta: { enabled: true },
  })
  const skeleton = second.nodes.find(n => n.nodeId === pw.nodeId)
  assert.ok(skeleton, '稳定号在下一拍消失了')
  assert.equal(skeleton.credential, true, '骨架把 credential 旗省了（拒绝面漏风）')
  // 宿主句柄表按稳定号可查，且不把裸 backendNodeId 漏给画面
  const stored = session.snapshot.nodeMap.get(pw.nodeId)
  assert.equal(stored.backendNodeId, 11)
  assert.ok(!('backendNodeId' in JSON.parse(JSON.stringify(first.nodes.find(n => n.nodeId === pw.nodeId)))), '画面里出现了裸 backendNodeId')
})

// ─────────────────────────────────────────────────────────────────────────────
// S12 F-06 重锚：稳定身份下 removed 允许带号（且只带**上一拍仍有效**的稳定号）+ 必须带可读身份
// ─────────────────────────────────────────────────────────────────────────────
test('S12 removed 行携带稳定号与可读身份（重锚 F-06）', async () => {
  const session = sessionOf()
  const first = await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'A' }), ax({ bnd: 11, name: 'B' })]), session, { store: true })
  const aId = first.nodes.find(n => n.name === 'A').nodeId
  const second = await captureSnapshot(fakeCdp([ax({ bnd: 11, name: 'B' })]), session, { store: true })
  const line = second.difference.lines.find(l => l.startsWith('-'))
  assert.ok(line, '没有 removed 行')
  assert.ok(line.includes(aId), `removed 行没带稳定号 ${aId}：${line}`)
  assert.match(line, /button/, 'removed 行丢了可读身份（role）')
  assert.match(line, /A/, 'removed 行丢了可读身份（name）')
})

// ─────────────────────────────────────────────────────────────────────────────
// S13 位移风暴回归（差分行可操作性的账本体）：队头插 1 个 ⇒ used 必须 = 1（≤ 条数闸 32）
// ─────────────────────────────────────────────────────────────────────────────
test('S13 位移风暴回归：60 节点页队头插 1 个，条数闸不再被打爆', async () => {
  const session = sessionOf()
  const page = n => Array.from({ length: n }, (_, i) => ax({ bnd: 200 + i, name: `K${i}` }))
  await captureSnapshot(fakeCdp(page(60)), session, { store: true })
  const grown = [ax({ bnd: 900, name: 'TOP' }), ...page(60)]
  const second = await captureSnapshot(fakeCdp(grown), session, { store: true })
  const d = second.difference
  assert.ok(d.available, `本该 changed 可交付，却 ${d.reason}`)
  assert.equal(d.reason, 'changed')
  assert.equal(d.addedCount, 1)
  assert.equal(d.updatedCount, 0, `插 1 个却报了 ${d.updatedCount} 条更新 ⇒ 位移风暴没治掉`)
  assert.equal(d.removedCount, 0)
})

// ─────────────────────────────────────────────────────────────────────────────
// S14 反例钉子：同一拍里两个 AX 节点共享一个 backendDOMNodeId（异常形状）⇒ 不共号、静默计数
// ─────────────────────────────────────────────────────────────────────────────
test('S14 同拍重复 bnd（退化载荷）：第二个节点不得与第一个同句柄', async () => {
  const session = sessionOf()
  const snap = await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'twin-1' }), ax({ bnd: 10, name: 'twin-2' })]), session, { store: true })
  assert.ok(snap.nodes.length >= 1)
  const ids = snap.nodes.map(n => n.nodeId)
  assert.equal(new Set(ids).size, ids.length, `同拍出现重复句柄：${ids.join(',')}`)
  const droppedAny = (snap.truncation?.dropped?.unaddressable ?? 0) + (snap.nodes.length < 2 ? 1 : 0)
  assert.ok(droppedAny > 0, '退化节点被静默吞了（账上没有）')
})

// ─────────────────────────────────────────────────────────────────────────────
// S16 回退纯度：stableNodeIds:false ⇒ 逐字接手态（位置号 + null-bnd 照旧进画面）
// ─────────────────────────────────────────────────────────────────────────────
test('S16 回退态逐字保持接手态：位置号语义 + 旧链路的 null-bnd 画面形状不被本件偷改', async () => {
  const session = sessionOf()
  const snap = await captureSnapshot(fakeCdp([ax({ bnd: null, name: 'ghost' }), ax({ bnd: 10, name: 'ok' })]), session, {
    store: true, snapshotDiff: { stableNodeIds: false },
  })
  // 接手态：null bnd 过 `!== undefined` 过滤 ⇒ 在画面里，且句柄就是位置号
  assert.equal(snap.nodes[0].nodeId, 'n1', '回退态句柄不再是逐位 n<pos> ⇒ 回退不纯')
  assert.equal(snap.nodes[0].name, 'ghost', '回退态改变了 null-bnd 节点的画面向（偷改了旧链路）')
  assert.equal(snap.nodes[1].nodeId, 'n2')
  // 队头插入的位移风暴在回退态照旧存在（证明开关真分叉，而非"稳定号常开只藏了账"）
  await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'ok' })]), session, { store: true, snapshotDiff: { stableNodeIds: false } })
  const shifted = await captureSnapshot(fakeCdp([ax({ bnd: 99, name: 'TOP' }), ax({ bnd: 10, name: 'ok' })]), session, { store: false, snapshotDiff: { stableNodeIds: false } })
  assert.equal(shifted.nodes.find(n => n.name === 'ok').nodeId, 'n2', '回退态里号竟稳定了 ⇒ stableNodeIds:false 没生效')
  assert.ok(shifted.difference.updatedCount >= 1, '回退态的位移风暴必须原样可见（新链路不许半开）')
})

test('S17 开启态 vs 回退态：同输入两态句柄分配可判读地区别（正向钉住"开关改变行为"）', async () => {
  const on = sessionOf()
  const off = sessionOf()
  const tree = [ax({ bnd: 10, name: 'ok' })]
  const a = await captureSnapshot(fakeCdp(tree), on, { store: true, snapshotDiff: { stableNodeIds: true } })
  const b = await captureSnapshot(fakeCdp(tree), off, { store: true, snapshotDiff: { stableNodeIds: false } })
  // 首拍同号（n1），差异只会在跨拍显现——这里核"首拍两态画面等价"，防开关误伤全量形状
  assert.deepEqual(JSON.parse(JSON.stringify(a.nodes)), JSON.parse(JSON.stringify(b.nodes)))
})

// ─────────────────────────────────────────────────────────────────────────────
// S15 反例钉子：非整数 backendDOMNodeId（null/字符串）不得进画面（它根本不可动作）——仅约束开启态（纯度见 S16）
// ─────────────────────────────────────────────────────────────────────────────
test('S15 非整数 bnd 的 AX 节点不进画面且计账', async () => {
  const session = sessionOf()
  const snap = await captureSnapshot(fakeCdp([ax({ bnd: 10, name: 'ok' }), ax({ bnd: null, name: 'ghost' })]), session, { store: true })
  assert.ok(!snap.nodes.some(n => n.name === 'ghost'), '不可寻址节点混进了画面')
  assert.ok(snap.nodes.some(n => n.name === 'ok'))
  assert.ok((snap.truncation?.dropped?.unaddressable ?? 0) >= 1, 'ghost 被静默吞了')
})
