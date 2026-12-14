/**
 * Swift 清扫规则移植 · 红绿杆（任务：SWIFT-PORT-20261213）
 *
 * 证据源（全部只读引用，判据形状抄自本盘已破译件，不抄未破译的部分）：
 *   · 九元组调度顺序 = 本仓之外的逆向台账 §②（参照件安装包直读直读，已直证）
 *       [0]associateTitle [1]flattenIntoSelectableAncestor [2]pruneNonDescriptive [3]pruneEmptyDisabled
 *       [4]mergeSingleItemGroups [5]flattenRedundantHierarchy [6]flattenRepetitiveStaticText
 *       [7]flattenLinksIntoMarkdown [8]mergeTextOnlySiblings
 *     ⚑ 该顺序**推翻**了 driver-scheduling §5 的 R 级猜测（"标题关联最后收口"）——本件按 O 级顺序钉杆。
 *   · 四标签语义 transformed/replaced/removed/unchanged = 上游研究台账/上游研究终稿 §2-2（指令级 指令级返回值）
 *   · `.replaced` 会递归重启遍历 = 同上 §2-3
 *   · 规则2 在 fullTree 上下文**不剪枝** = 上游研究报告 产品结论
 *     （DSH 的 getFullAXTree 快照语义等价 fullTree ⇒ 规则2 必须"不抄成剪枝"，见 S-NEG-1）
 *
 * 本文件同时含 F2P（新行为）与反向样本（既有事实不得变）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AgentBrowserHost } from '../src/service.js'
import { captureSnapshot } from '../src/snapshot.js'
import { MAX_SNAPSHOT_CANDIDATES, MAX_SNAPSHOT_CHARS, MAX_SNAPSHOT_NODES } from '../src/protocol.js'

// ───────────────────────── 夹具：形状照 CDP Accessibility.getFullAXTree 的 AXNode ─────────────────────────
// 关键点：AXNode 带 nodeId / childIds / parentId / ignored / role / name / value / properties / backendDOMNodeId。
// 现有各杆的夹具**不带 nodeId/childIds**（平铺列表）——那是"投影不出来"的退化形状，
// 本轮的降载必须在那种形状下**整条不生效**（见 S-NEG-1），否则就是在改别人的杆。
function node(spec) {
  return {
    nodeId: spec.id,
    ignored: spec.ignored ?? false,
    role: { value: spec.role ?? 'generic' },
    ...(spec.name === undefined ? {} : { name: { value: spec.name } }),
    ...(spec.description === undefined ? {} : { description: { value: spec.description } }),
    ...(spec.value === undefined ? {} : { value: { value: spec.value } }),
    properties: (spec.props ?? []).map(([name, value]) => ({ name, value: { type: typeof value, value } })),
    childIds: spec.children ?? [],
    ...(spec.parent === undefined ? {} : { parentId: spec.parent }),
    backendDOMNodeId: spec.backendNodeId,
  }
}

/**
 * @param nodes 已带 id 的 AXNode 数组
 * @param boxes backendDOMNodeId → [x,y,w,h]（缺省 20x20）
 */
function fakeCdp(nodes, { boxes = new Map(), describe = new Map() } = {}) {
  const calls = []
  return {
    calls,
    send: async (method, params) => {
      calls.push(method)
      if (method === 'Accessibility.getFullAXTree') return { nodes }
      // F-05（修复轮）口径：规则8 的成员必须**可证可见**才允许并入——缺省这里给"有属性且非隐藏"，
      // 代表一个挂在正常元素上的可见文本。真 Chromium 的 StaticText 指向 #text（describeNode
      // 回来 attributes:null/[]），那种成员整段不并（见 swift-port-fixes-20261214.test.mjs 的红杆）。
      if (method === 'DOM.describeNode') return describe.get(params.backendNodeId) ?? { node: { attributes: ['data-fixture', '1'] } }
      const box = boxes.get(params.backendNodeId) ?? [0, 0, 20, 20]
      const [x, y, w, h] = box
      return { model: { content: [x, y, x + w, y, x + w, y + h, x, y + h] } }
    },
  }
}

function sessionOf(over = {}) {
  return {
    cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
    status: { origin: 'https://example.test', url: 'https://example.test/page', title: 'T' },
    snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
    frameOrigins: new Map(), clients: new Set(), activeNavigation: null, ...over,
  }
}

const roleOf = snap => snap.nodes.map(n => `${n.role}:${n.name ?? ''}`).join('|')

// ─────────────────────────────── S-01 · 规则3 pruneEmptyDisabledElements ───────────────────────────────
// 判定式（上游研究报告的规则结论 + 上游研究终稿的属性名一节 的属性名）：
//   if (isEnabled) keep  →  只删 **disabled** 的；
//   if (isFocused) keep；if (children 非空) keep；if (hasDescriptiveAttributes) keep；否则 removed(tag2)。
test('S-01 无描述、无子、disabled 的叶子必须被剪掉（规则3）', async () => {
  const nodes = [
    node({ id: '1', role: 'button', name: '保存', backendNodeId: 10 }),
    node({ id: '2', role: 'button', backendNodeId: 20, props: [['disabled', true]] }),
  ]
  const cdpCallsForPrune = fakeCdp(nodes)
  const snap = await captureSnapshot(cdpCallsForPrune, sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 1, `空 disabled 叶子未被剪掉：${JSON.stringify(snap.nodes)}`)
  assert.equal(snap.nodes[0].name, '保存')
  assert.ok(snap.reduction.removedEmptyDisabled >= 1, '降载计数未记录 规则3 的删除数')
  // 这条同时钉住"降载真的省了 CDP 往返"：接手态每节点 2 次（describe+box），
  // 被确认删掉的节点只剩 1 次（只为核属性发的 describe）⇒ 总调用数必须低于 2n。
  assert.ok(cdpCallsForPrune.calls.filter(c => c === 'DOM.getBoxModel').length === 1,
    '被剪掉的节点仍被逐节点要了几何（那降载就没省到往返）')
})

test('S-01 反向样本：disabled **但带名字**的控件必须留下（规则3 的描述闸）', async () => {
  const nodes = [
    node({ id: '1', role: 'button', backendNodeId: 11, props: [['disabled', true]] }),
    node({ id: '2', role: 'button', name: '提交（暂不可用）', backendNodeId: 12, props: [['disabled', true]] }),
  ]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 1, `带描述的 disabled 控件被误删：${roleOf(snap)}`)
  assert.equal(snap.nodes[0].name, '提交（暂不可用）')
})

test('S-01 反向样本：**未 disabled** 的空叶子不得被 规则3 剪掉', async () => {
  // 上游研究终稿的属性名一节：= isEnabled，guard A 命中(=1) 即 unchanged ⇒ 这道闸只管"禁用且空"。
  const nodes = [node({ id: '1', role: 'button', backendNodeId: 21, props: [['focusable', true]] })]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 1, '未禁用的节点被误删（等于把 规则3 抄成了"删所有空节点"）')
})

// ─────────────────────────────── S-02 · 规则4 mergeSingleItemGroups ───────────────────────────────
// 规则4 判定式（上游研究报告 §1）：role==group ∧ 非 selectable ∧ 非 focused
//   ∧ 无描述 ∧ children.count==1 → 独子**上提替换**父节点，出口 出口 `.replaced`。
test('S-02 只裹一个控件的空 group 必须被独子替换（规则4 · .replaced）', async () => {
  const nodes = [
    node({ id: '1', role: 'group', backendNodeId: 30, children: ['2'] }),
    node({ id: '2', role: 'button', name: '确定', parent: '1', backendNodeId: 31 }),
  ]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 1, `单子组未被压平：${roleOf(snap)}`)
  assert.equal(snap.nodes[0].role, 'button')
  assert.equal(snap.nodes[0].name, '确定')
  assert.equal(snap.nodes[0].bounds.width, 20, '上提后几何必须取独子的（父 group 的框不得冒充）')
  assert.ok(snap.reduction.replacedSingleItemGroups >= 1, '降载计数未记录 规则4 的替换数')
})

test('S-02 反向样本：group 带描述时不得替换（描述闸）', async () => {
  const nodes = [
    node({ id: '1', role: 'group', name: '收货地址', backendNodeId: 40, children: ['2'] }),
    node({ id: '2', role: 'button', name: '编辑', parent: '1', backendNodeId: 41 }),
  ]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 2, `有描述的组被拆了：${roleOf(snap)}`)
})

test('S-02 反向样本：group 有两个孩子时不得替换（独子闸）', async () => {
  const nodes = [
    node({ id: '1', role: 'group', backendNodeId: 50, children: ['2', '3'] }),
    node({ id: '2', role: 'button', name: '是', parent: '1', backendNodeId: 51 }),
    node({ id: '3', role: 'button', name: '否', parent: '1', backendNodeId: 52 }),
  ]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 3, `双子组被误并：${roleOf(snap)}`)
})

test('S-02 反向样本：可聚焦的组不得被替换（isSelectable 闸，抄 规则4 guard A）', async () => {
  const nodes = [
    node({ id: '1', role: 'group', backendNodeId: 60, children: ['2'], props: [['focusable', true]] }),
    node({ id: '2', role: 'button', name: '唯一', parent: '1', backendNodeId: 61 }),
  ]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 2, `可聚焦组被压平（会丢一个可点目标）：${roleOf(snap)}`)
})

// ─────────────────────────────── S-03 · 规则5 flattenRedundantHierarchy ───────────────────────────────
// 规则5（上游研究报告 §1）：无描述 ∧ 孩子非空 ∧ **孩子 role 与父同型** → 把同型子
//   的孩子们 splice 上来；成功 出口 `.transformed`（原地，不重启遍历）。
test('S-03 同型嵌套（list>list）必须压掉冗余一层（规则5）', async () => {
  const nodes = [
    node({ id: '1', role: 'list', backendNodeId: 70, children: ['2'] }),
    node({ id: '2', role: 'list', name: '', parent: '1', backendNodeId: 71, children: ['3'] }),
    node({ id: '3', role: 'listitem', name: '第一项', parent: '2', backendNodeId: 72 }),
  ]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  const lists = snap.nodes.filter(n => n.role === 'list')
  assert.equal(lists.length, 1, `冗余层级未压平（两层 list 都在）：${roleOf(snap)}`)
  assert.ok(snap.nodes.some(n => n.name === '第一项'), '压平时把孩子弄丢了')
  assert.ok(snap.reduction.flattenedRedundantHierarchy >= 1, '降载计数未记录 规则5 的压平数')
})

// ─────────────────────────────── S-04 · 规则8 mergeTextOnlySiblings ───────────────────────────────
// 规则8（上游研究报告 §1）：组自身 非 selectable ∧ 非 focusable，孩子 ≥2，
//   取"相邻、可取文本、trim 后非空"的**极大连续段**，段长 >1 才合并 → 一段并成一个节点（出口 ）。
test('S-04 段落被切成多个相邻 StaticText 时必须并成一行（规则8）', async () => {
  const parts = ['DSH', '把一', '段话', '拆成', '了', '五块']
  const nodes = [
    node({ id: '1', role: 'paragraph', backendNodeId: 80, children: parts.map((_, i) => String(i + 2)) }),
    ...parts.map((text, i) => node({
      id: String(i + 2), role: 'StaticText', name: text, parent: '1', backendNodeId: 81 + i,
    })),
  ]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  const texts = snap.nodes.filter(n => n.role === 'StaticText')
  assert.equal(texts.length, 1, `相邻文本段没合并（${texts.length} 段）：${texts.map(t => t.name).join(' / ')}`)
  assert.equal(
    texts[0].name,
    parts.join(' '),
    '合并结果必须按顺序保留**全部**文本（信息一条不少）',
  )
  assert.ok(snap.reduction.mergedTextSiblingRuns >= 1, '降载计数未记录 规则8 的合并段数')
})

test('S-04 ★硬约束：合并不得丢字（超出单节点上限时**另起一段**，不是截断丢弃）', async () => {
  // tools 侧 name 上限 160（packages/tools/src/validation.ts）；一段长文拆成 4 块、每块 60 字。
  const block = 'x'.repeat(60)
  const nodes = [
    node({ id: '1', role: 'paragraph', backendNodeId: 90, children: ['2', '3', '4', '5'] }),
    ...[2, 3, 4, 5].map(i => node({
      id: String(i), role: 'StaticText', name: `${i}${block}`, parent: '1', backendNodeId: 90 + i,
    })),
  ]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  const kept = snap.nodes.filter(n => n.role === 'StaticText').map(n => n.name).join(' ')
  for (const i of [2, 3, 4, 5]) {
    assert.ok(kept.includes(`${i}${block.slice(0, 30)}`), `第 ${i} 块的开头被丢了`)
  }
  assert.ok(snap.nodes.length <= 3, `4 块至少该并掉一块：实得 ${snap.nodes.length} 个文本节点`)
})

test('S-04 反向样本：被交互控件隔开的文本段不得跨隔合并', async () => {
  const nodes = [
    node({ id: '1', role: 'paragraph', backendNodeId: 100, children: ['2', '3', '4'] }),
    node({ id: '2', role: 'StaticText', name: '前', parent: '1', backendNodeId: 101 }),
    node({ id: '3', role: 'link', name: '链接', parent: '1', backendNodeId: 102 }),
    node({ id: '4', role: 'StaticText', name: '后', parent: '1', backendNodeId: 103 }),
  ]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  assert.deepEqual(
    snap.nodes.filter(n => n.role === 'StaticText').map(n => n.name),
    ['前', '后'],
    '跨过 link 合并会把两段无关文字黏成一句（读屏语义错）',
  )
})

test('S-04 安全面 ★合并成员里有**隐藏元素**时，隐藏文字不得被搬进可见快照', async () => {
  // 这条钉的是"为什么合并要等到 DOM 属性回来之后才落地"：只看 AX 树时三个 StaticText 都像同层正文，
  // 但其中一个挂在 display:none 的容器上（接手态会把它当隐藏元素丢掉）。若照 Codex 的形状直接并，
  // 那段本来不可见的文字就会**因为合并而变得可见** —— 这是安全退化，不是省 token。
  const nodes = [
    node({ id: '1', role: 'paragraph', backendNodeId: 300, children: ['2', '3', '4'] }),
    node({ id: '2', role: 'StaticText', name: '看得见的开头', parent: '1', backendNodeId: 301 }),
    node({ id: '3', role: 'StaticText', name: '藏在隐藏区的话', parent: '1', backendNodeId: 302 }),
    node({ id: '4', role: 'StaticText', name: '看得见的结尾', parent: '1', backendNodeId: 303 }),
  ]
  const describe = new Map([[302, { node: { attributes: ['style', 'display:none'] } }]])
  const snap = await captureSnapshot(fakeCdp(nodes, { describe }), sessionOf(), { store: false })
  const merged = snap.nodes.filter(n => n.role === 'StaticText').map(n => n.name).join(' ')
  assert.ok(merged.includes('看得见的开头') && merged.includes('看得见的结尾'), `可见文字被弄丢：${merged}`)
  assert.ok(!merged.includes('藏在隐藏区的话'), '隐藏元素的文字被合并搬进了可见快照')
  assert.equal(snap.truncation.dropped.hidden, 1, '隐藏成员必须记进 dropped.hidden（不能悄悄少给）')
})

// 一个"形状像服务商 key"的串（分段拼出来，避免本仓把长串当真空密钥处理）。
// 选它是因为 src/snapshot.js 的 STRONG_SECRET_PATTERN 里有 `\bsk-[A-Za-z0-9_-]{8,}\b` 这一支（d16/C-09 的成果）。
const SECRET_LIKE = ['sk', '-', 'ant-api', 'Ab3dEf6GhI9K'].join('')

test('S-04 安全面 ★段里出现密钥形时**不并段**且原样文本不得出现在快照里', async () => {
  // 合并的动机是省行数，但把"配置片段"和"一串 key"黏成一行会带来两种坏结果之一：
  //   ① 整行被脱敏 ⇒ 正常文字也读不见了；② 只按第一个成员判凭据 ⇒ key 原文漏出。
  // 本件的取舍是：**含密钥形的成员根本不进合并段**，它自己走接手态的凭据判定（更严，不误伤好文字）。
  const nodes = [
    node({ id: '1', role: 'paragraph', backendNodeId: 310, children: ['2', '3'] }),
    node({ id: '2', role: 'StaticText', name: '配置片段', parent: '1', backendNodeId: 311 }),
    node({ id: '3', role: 'StaticText', name: SECRET_LIKE, parent: '1', backendNodeId: 312 }),
  ]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  const texts = snap.nodes.filter(n => n.role === 'StaticText')
  assert.equal(texts.length, 2, '含密钥形的成员被并进了正常段（本条要求它单独走凭据判定）')
  assert.ok(!JSON.stringify(snap.nodes).includes(SECRET_LIKE), '密钥形原文出现在快照里（凭据面被绕过）')
  const leaked = texts.find(node => node.credential !== true && (node.name ?? '').includes('配置片段') === false)
  assert.equal(leaked, undefined, '除"配置片段"外还输出了别的文本段')
})

// ─────────────────────── S-NEG · 未破译/不该抄的部分：显式钉"不抄" ───────────────────────
test('S-NEG-1 ★规则2 在 fullTree 语义下**不得**剪枝（抄反了会删掉一切无名字节点）', async () => {
  // 上游研究台账 产品结论：prune 条件第一式是 contextType != 0，
  // raw 0 极可能是 fullTree ⇒ fullTree 上下文不剪。DSH 快照正是全树抓取。
  const nodes = [
    node({ id: '1', role: 'button', backendNodeId: 110, props: [['focusable', true]] }),
    node({ id: '2', role: 'link', backendNodeId: 111 }),
  ]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 2, `未禁用、未判空的节点被剪 ⇒ 规则2 被误抄进 fullTree 路径`)
})

test('S-NEG-2 凭据/文件输入永不被降载触碰（安全面优先于省 token）', async () => {
  const nodes = [
    node({ id: '1', role: 'button', backendNodeId: 120, props: [['disabled', true]] }),
    node({ id: '2', role: 'textbox', backendNodeId: 121 }),
  ]
  const describe = new Map([
    [120, { node: { attributes: ['type', 'password'] } }],
    [121, { node: { attributes: ['type', 'file'] } }],
  ])
  const snap = await captureSnapshot(fakeCdp(nodes, { describe }), sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 2, `凭据/文件字段被降载删掉了（模型将看不见它）：${roleOf(snap)}`)
  assert.equal(snap.nodes[0].credential, true)
  assert.equal(snap.nodes[1].blocked, true)
})

test('S-NEG-3 退化载荷（无 nodeId/childIds 的平铺 AX 列表）：降载整条不生效，行为与接手态逐字同', async () => {
  // 既有各杆（a12/a13/b01/b02/d 系…）的夹具都是平铺列表 ⇒ 投影不出父子关系。
  // 此时若让"降载"参与，等于给别人的杆制造未知红。必须显式 no-op 并**如实报告**。
  const flat = Array.from({ length: 6 }, (_, i) => ({
    role: { value: 'button' }, name: { value: `b${i}` }, ignored: false, backendDOMNodeId: i + 1,
  }))
  const snap = await captureSnapshot(fakeCdp(flat), sessionOf(), { store: false })
  assert.equal(snap.nodes.length, 6, '平铺夹具被降载动了（会波及全部既有杆的分母）')
  assert.equal(snap.reduction.applied, false, 'applied 必须如实报 false（没投影就没降载）')
  assert.equal(snap.reduction.reason, 'unprojectable-tree')
})

// ─────────────────────────────── S-05 · 截断可观测性 ───────────────────────────────
// 接手态只有一个 `truncated` 布尔，把"候选切片/节点数上限/字符上限"三种原因压成同一个 true。
// Codex 的差分级联（differenceLines 超预算→交全量而**不是交残片**）说明：降级原因必须可判读。
test('S-05 截断必须给出可判读的原因（不再是裸布尔）', async () => {
  const flat = Array.from({ length: MAX_SNAPSHOT_CANDIDATES + 5 }, (_, i) => ({
    role: { value: 'button' }, name: { value: `b${i}` }, ignored: false, backendDOMNodeId: i + 1,
  }))
  const snap = await captureSnapshot(fakeCdp(flat), sessionOf(), { store: false })
  assert.equal(snap.truncated, true, '超候选上限仍必须标 truncated（既有语义不变）')
  assert.equal(snap.truncation.reason, 'candidates', `原因应为 candidates，实得 ${JSON.stringify(snap.truncation)}`)
  assert.equal(snap.truncation.limits.candidates, MAX_SNAPSHOT_CANDIDATES)
  assert.equal(snap.truncation.limits.nodes, MAX_SNAPSHOT_NODES)
  assert.equal(snap.truncation.limits.characters, MAX_SNAPSHOT_CHARS)
  assert.ok(snap.truncation.candidatesTotal > MAX_SNAPSHOT_CANDIDATES)
})

test('S-05 反向样本：未截断时 truncation.reason 必须是 null（不许留空串/undefined 让调用方猜）', async () => {
  const nodes = [node({ id: '1', role: 'button', name: 'ok', backendNodeId: 1 })]
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  assert.equal(snap.truncated, false)
  assert.equal(snap.truncation.reason, null)
})

test('S-05 节点数上限触发的原因必须与候选上限区分开', async () => {
  // 数量刚好过候选窗、但每个都带名字 ⇒ 会在 MAX_SNAPSHOT_NODES 处收口，而不是 candidates。
  const nodes = Array.from({ length: MAX_SNAPSHOT_NODES + 3 }, (_, i) => ({
    nodeId: `n${i}`, role: { value: 'button' }, name: { value: `b${i}` }, ignored: false, backendDOMNodeId: i + 1,
  }))
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  assert.equal(snap.truncated, true)
  assert.equal(snap.truncation.reason, 'nodes', `应为 nodes 上限，实得 ${snap.truncation.reason}`)
  assert.equal(snap.nodes.length, MAX_SNAPSHOT_NODES)
})

// ─────────────────────────────── S-06 · differenceLines 增量 diff ───────────────────────────────
// 判定式（上游研究报告的差分行一节）：
//   渲染快照 → 与 prior 差分 → **空差即交白卷**；**预算超限交全量而不是交残片**（返回 nil）。
test('S-06 同一页连拍两次：差为空必须显式报 unchanged', async () => {
  const nodes = [
    node({ id: '1', role: 'button', name: '保存', backendNodeId: 200 }),
    node({ id: '2', role: 'button', name: '取消', backendNodeId: 201 }),
  ]
  const cdp = fakeCdp(nodes)
  const session = sessionOf()
  await captureSnapshot(cdp, session, { store: true })
  const second = await captureSnapshot(cdp, session, { store: false })
  // Codex 的空差是 `[]`（交白卷）= **有效**结论，不是"算不出来"；只有超预算/no-base 才是不可用。
  assert.equal(second.difference.available, true)
  assert.equal(second.difference.reason, 'unchanged')
  assert.deepEqual(second.difference.lines, [], '空差必须交白卷：差分行列表必须为空')
  assert.equal(second.difference.baseSnapshotId, session.snapshot?.snapshotId ?? second.snapshotId)
})

test('S-06 第二次多了按钮 → 报告新增的当前 nodeId 集合', async () => {
  const base = [node({ id: '1', role: 'button', name: '保存', backendNodeId: 210 })]
  const session = sessionOf()
  await captureSnapshot(fakeCdp(base), session, { store: true })
  const withMore = [
    node({ id: '1', role: 'button', name: '保存', backendNodeId: 210 }),
    node({ id: '2', role: 'button', name: '新到的', backendNodeId: 211 }),
  ]
  const second = await captureSnapshot(fakeCdp(withMore), session, { store: false })
  assert.equal(second.difference.reason, 'changed')
  assert.equal(second.difference.addedCount, 1)
  assert.equal(second.difference.removedCount, 0)
  assert.equal(second.difference.added.length, 1)
})

test('S-06 ★诚实降级：变更行数超预算 ⇒ 交全量、不交残片（available=false + budget-exceeded）', async () => {
  const session = sessionOf()
  await captureSnapshot(fakeCdp([node({ id: '1', role: 'button', name: '旧', backendNodeId: 220 })]), session, { store: true })
  const many = Array.from({ length: 400 }, (_, i) => ({
    nodeId: `n${i}`, role: { value: 'button' }, name: { value: `新${i}` }, ignored: false, backendDOMNodeId: 300 + i,
  }))
  const second = await captureSnapshot(fakeCdp(many), session, { store: false })
  assert.equal(second.difference.available, false, '超预算时不得把残片当差分行交给调用方')
  assert.equal(second.difference.reason, 'budget-exceeded')
  // F-11 修复：旧杆是 `assert.equal(budget.limit, budget.limit)` 恒真（什么都没钉）。
  // budget 在 count 路径下是**无条件在场**的降级凭据（超预算必须给出"限/用"两个数才可判读）。
  assert.ok(second.difference.budget && Number.isInteger(second.difference.budget.limit) && Number.isInteger(second.difference.budget.used),
    'budget 降级凭据必须存在且为整数')
  assert.ok(second.difference.budget.used > second.difference.budget.limit,
    `既然判 budget-exceeded，used 必须真超 limit（used=${second.difference.budget.used} limit=${second.difference.budget.limit}）`)
  assert.ok(second.nodes.length > 0, '全量 nodes 必须照常给出（这是"不交残片"的实体）')
})

test('S-06 无基线（首拍）必须显式报 no-base，不得当作 unchanged', async () => {
  const snap = await captureSnapshot(
    fakeCdp([node({ id: '1', role: 'button', name: 'a', backendNodeId: 230 })]), sessionOf(), { store: false },
  )
  assert.equal(snap.difference.available, false)
  assert.equal(snap.difference.reason, 'no-base')
})

test('S-06 反向样本：跨 generation（重连/换目标）不得拿旧代快照当基线', async () => {
  const session = sessionOf()
  await captureSnapshot(fakeCdp([node({ id: '1', role: 'button', name: 'a', backendNodeId: 240 })]), session, { store: true })
  const second = await captureSnapshot(
    fakeCdp([node({ id: '2', role: 'button', name: 'b', backendNodeId: 241 })]),
    { ...session, generation: 9, snapshot: { ...session.snapshot, generation: 9 } },
    { store: false },
  )
  assert.equal(second.difference.reason, 'generation-changed')
  assert.equal(second.difference.available, false)
})


// ─────────────────── S-07 · 装载链另一半：走 AgentBrowserHost（不是只测纯函数） ───────────────────
// 本战役定过案：运行时真身是 src/*.js 上的 AgentBrowserHost。只测 captureSnapshot 纯函数，
// 会漏掉"配置没接线 / 基线没随导航清"这一整类缺陷，所以这条走完整服务面。
class TreeCdp {
  constructor(nodes) {
    this.nodes = nodes
    this.targetSequence = 0
    this.contextSequence = 0
    this.cdpSequence = 0
    this.url = 'about:blank'
    this.title = ''
  }

  async send(method, params = {}, sessionId) {
    void sessionId
    if (method === 'Target.createBrowserContext') return { browserContextId: `context-${++this.contextSequence}` }
    if (method === 'Target.createTarget') return { targetId: `target-${++this.targetSequence}` }
    if (method === 'Target.attachToTarget') return { sessionId: `cdp-${++this.cdpSequence}` }
    if (method === 'Target.getTargetInfo') return { targetInfo: { url: this.url, title: this.title } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: this.url } } }
    if (method === 'Page.navigate') {
      this.url = params.url
      this.title = 'Tree'
      queueMicrotask(() => this.onLoad?.())
      return { frameId: 'main' }
    }
    if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1 }] }
    if (method === 'Accessibility.getFullAXTree') return { nodes: this.nodes }
    if (method === 'DOM.describeNode') return { node: { attributes: [] } }
    if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 10, 0, 10, 20, 0, 20] } }
    return {}
  }
}

async function serviceFixture(t, nodes, config = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-swift-'))
  const cdp = new TreeCdp(nodes)
  const agent = { id: 'session-swift-1' }
  const host = new AgentBrowserHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: { assetRootDir: root, navigationTimeoutMs: 200, browserProcessScope: 'shared', ...config },
    browser: { cdp, async close() {}, async start() {} },
    logger: { warn() {} },
  })
  await host.init()
  t.after(async () => {
    await host.dispose().catch(() => {})
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  })
  return { host, agent, cdp }
}

test('S-07 走服务面：首拍 no-base、同页第二拍 unchanged、失效后基线必须清（装载链全通）', async t => {
  const nodes = [
    node({ id: '1', role: 'button', name: '保存', backendNodeId: 500 }),
    node({ id: '2', role: 'group', backendNodeId: 501, children: ['3'] }),
    node({ id: '3', role: 'button', name: '嵌套', parent: '2', backendNodeId: 502 }),
  ]
  const { host, agent } = await serviceFixture(t, nodes)
  await host.open(agent)
  const first = await host.snapshot(agent)
  assert.equal(first.difference.reason, 'no-base', `首拍必须无基线，实得 ${first.difference.reason}`)
  const second = await host.snapshot(agent)
  assert.equal(second.difference.reason, 'unchanged')
  // 服务面也要真的吃到降载：id=2 的空 group 被独子顶替 ⇒ 接手态的 3 个节点里少掉那个空组
  assert.equal(second.reduction.applied, true)
  // 接手态这页有 3 个节点（含一个只裹按钮的空 group）；服务面吃到降载后应是 2 个（空组没了，按钮留）
  assert.equal(second.nodes.length, 2, `服务面降载形状不符：${roleOf(second)}`)
  assert.equal(first.nodes.length, 2, `首拍形状已该是降载后的：${roleOf(first)}`)
  // 失效（导航/输入都会走这里）之后，基线必须清空 —— 否则下一拍会拿旧页当基线
  const session = host.sessions.get(agent.id)
  host.invalidateSnapshot(session)
  assert.equal(session.snapshotRender, undefined, 'invalidateSnapshot 没清差分行基线')
  const afterInvalidate = await host.snapshot(agent)
  assert.equal(afterInvalidate.difference.reason, 'no-base')
})

test('S-07 反向样本：snapshotReduction:false 时逐字回到接手态（配置开关真的接线到服务面）', async t => {
  const nodes = [
    node({ id: '1', role: 'group', name: '外层', backendNodeId: 600, children: ['2'] }),
    node({ id: '2', role: 'group', backendNodeId: 601, children: ['3'] }),
    node({ id: '3', role: 'button', name: '嵌套', parent: '2', backendNodeId: 602 }),
  ]
  const { host, agent } = await serviceFixture(t, nodes, { snapshotReduction: false })
  await host.open(agent)
  const snapshot = await host.snapshot(agent)
  assert.equal(snapshot.nodes.length, 3, '关掉开关后仍被降载（回退不生效）')
  assert.equal(snapshot.reduction.applied, false)
  assert.equal(snapshot.reduction.reason, 'disabled-by-config')
  assert.deepEqual(snapshot.reduction.runOrder, [], '关掉开关还报执行序列 = 假账')
})

test('S-07 反向样本：差分行预算非法值必须被构造期拒（不留到运行时猜）', async t => {
  await assert.rejects(
    serviceFixture(t, [], { differenceLineBudget: 0 }),
    (error) => error?.code === 'INVALID_ARGUMENT' && /differenceLineBudget/u.test(String(error?.message)),
  )
})

test('S-08 真实形状页面：降载只吃噪音，可点目标一个不少（不误伤的定量证明）', async () => {
  // 结构照 scripts/measure-snapshot-sweep.mjs 里那页真 Chromium 的形状：
  // 25 个"只裹一个 span 的 group" + 嵌套同型 list + 被内联元素切碎的段落 + 两个禁用的空按钮 + 表单面。
  const nodes = [node({ id: 'root', role: 'RootWebArea', name: '页面', backendNodeId: 1000, children: [] })]
  const root = nodes[0]
  const push = (ax) => { nodes.push(ax); root.childIds.push(ax.nodeId) }
  push(node({ id: 'd1', role: 'button', parent: 'root', backendNodeId: 1001, props: [['disabled', true]] }))
  push(node({ id: 'd2', role: 'button', parent: 'root', backendNodeId: 1002, props: [['disabled', true]] }))
  push(node({ id: 'g0', role: 'group', parent: 'root', backendNodeId: 1010, children: ['g1'] }))
  push(node({ id: 'g1', role: 'group', parent: 'g0', backendNodeId: 1011, children: ['ok'] }))
  push(node({ id: 'ok', role: 'button', name: '唯一按钮', parent: 'g1', backendNodeId: 1012 }))
  for (let i = 0; i < 25; i += 1) {
    push(node({ id: `w${i}`, role: 'group', parent: 'root', backendNodeId: 1100 + i, children: [`s${i}`] }))
    nodes.push(node({ id: `s${i}`, role: 'StaticText', name: `第 ${i} 块`, parent: `w${i}`, backendNodeId: 1200 + i }))
  }
  const snap = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  const kept = snap.nodes.map(n => `${n.role}:${n.name ?? ''}`)
  // ① 省下来的必须全是噪音：25 个空 wrapper + 2 个空 wrapper group 不出现
  assert.ok(!kept.includes('group:'), `空 wrapper group 还在：${kept.filter(k => k === 'group:').length} 个`)
  // ② 可点目标一个不少
  assert.ok(kept.includes('button:唯一按钮'), '深层嵌套里的按钮被降载吃掉了')
  assert.equal(snap.nodes.filter(n => n.role === 'button').length, 1, '可点按钮数目变了')
  // ③ 文本一条不少。⚑ 这里必然出现"并成一行"：25 个 wrapper 被 规则4 顶掉之后，
  //    它们的独子 StaticText 就成了**同层相邻段**，正是 规则8 的合并对象（Codex 也是这个次序）。
  //    所以断言不是"每块各一个节点"，而是"**每一块的字都还在**"——那才是"不丢信息"的真判据。
  const allText = snap.nodes.filter(n => n.role === 'StaticText').map(n => n.name).join(' | ')
  for (let i = 0; i < 25; i += 1) assert.ok(allText.includes(`第 ${i} 块`), `第 ${i} 块文本丢了`)
  // ④ 定量：候选分母 = 56（1 root + 2 空禁用按钮 + g0/g1 + 唯一按钮 + 25 wrapper + 25 文本）
  assert.equal(snap.reduction.eligibleBefore, 56, `候选分母不符：${snap.reduction.eligibleBefore}`)
  assert.ok(snap.reduction.eligibleAfter < snap.reduction.eligibleBefore, '降载没省任何节点（等于白搭一条链）')
  // 账要平：**两阶段**（sweep 标记 → snapshot.js 属性确认后删），所以恒等式是
  //   发出数 = 清扫幸存 − 规则3 确认删除 − 隐藏/几何丢弃（本夹具里没有后者）。
  assert.equal(
    snap.nodes.length,
    snap.reduction.eligibleAfter - snap.reduction.removedEmptyDisabled,
    `两阶段的账不平：发出 ${snap.nodes.length} / 幸存 ${snap.reduction.eligibleAfter} / 确认删 ${snap.reduction.removedEmptyDisabled}`,
  )
  assert.ok(snap.reduction.replacedSingleItemGroups >= 26, `规则4 应处理 25 个单子组 + g0/g1，实得 ${snap.reduction.replacedSingleItemGroups}`)
  assert.ok(snap.reduction.mergedTextSiblingRuns >= 1, '规则8 没记录它合并的相邻段（账不全）')
})

test('S-08 反向样本：同样这页关掉降载后必须一个节点都不少（省下的确是降载省的）', async () => {
  const nodes = [
    node({ id: 'root', role: 'RootWebArea', name: '页面', backendNodeId: 2000, children: ['w'] }),
    node({ id: 'w', role: 'group', parent: 'root', backendNodeId: 2001, children: ['s'] }),
    node({ id: 's', role: 'StaticText', name: '一块', parent: 'w', backendNodeId: 2002 }),
  ]
  const swept = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false })
  const plain = await captureSnapshot(fakeCdp(nodes), sessionOf(), { store: false, reduce: false })
  assert.equal(plain.nodes.length, 3, '关掉降载仍少发了节点')
  assert.equal(swept.nodes.length, 2, `降载应少发一个空 wrapper：实得 ${swept.nodes.length}`)
})
