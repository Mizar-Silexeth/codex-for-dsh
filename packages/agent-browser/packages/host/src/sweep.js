/**
 * sweep.js · Codex「网页清扫九道」到 DSH agent-browser 的适配层
 * （任务：SWIFT-PORT-20261213；证据锚逐条标在下面，路径见 docs/SWIFT-PORT-20261213.md §1）
 *
 * 证据锚（只读引用）：
 *   本仓之外的逆向台账（不随包分发）
 *     §② 九元组调度顺序 = 参照件安装包 盘上 `调度表`（count=9 / 值 [0..8]）—— **已直证**
 *        （顺带把 driver-scheduling §5 的 R 级猜测「标题关联最后收口」否掉：associateTitle 排**第一**）
 *     §① guard keypath 属性名：isSelectable / isFocused / isFocusable /
 *        isEnabled / description / value —— **已直证**（本件字段映射的直接依据）
 *     §④ ChangeO 四 case：出口 none / 出口 insert / 出口 update / 出口 remove —— **已直证**
 *   本仓之外的逆向台账（不随包分发）
 *     上游研究终稿 §2-2：Result tag 0=transformed 1=replaced 2=removed 3=unchanged（指令级 指令级返回值）
 *     上游研究终稿 §2-3：`.replaced` **递归重启同一趟遍历**；`.transformed` 原地继续
 *     规则3 / 规则4 / 规则5 / 规则8 的 上游研究报告 §1：四道闸门原文
 *     上游研究报告的差分行一节：differenceLines 闸门骨架（空差=交白卷；超预算=交全量而**不交残片**）
 *
 * ⚑ **抄的是判据形状，不是数据结构，也不是安全默认。** Codex 走 macOS AXUIElement（TransformedUIElement），
 *   DSH 走 CDP `Accessibility.getFullAXTree` 的 AXNode；字段名与谓词必须逐条映射，映射不到的地方
 *   一律显式标 divergence。更要紧的是：DSH 的节点同时是**动作句柄**（nodeId → click/type 的目标），
 *   而"这是不是凭据字段"要等 `DOM.describeNode` 回来才知道。所以本层有两条硬规矩：
 *     ① **删除类判据只标记，不落地**——真删由 snapshot.js 在拿到 DOM 属性之后确认（fail-closed）；
 *     ② **结构类判据绕开动作句柄**——可交互 / 可写角色一律不进合并与压平。
 *   这两条都比 Codex 保守，是刻意的：f2p README §7 记过同源教训——"Codex 的可缺省只适用于它的调用面"。
 */

import { DIFFERENCE_BYTE_GATE } from './protocol.js'

/**
 * 九道调度顺序（= 上游研究终稿的调度顺序一节 的 O 级九元组，一条不乱）。
 * `active:false` 的桩**位置照占**：这样执行序列与 Codex 序列能逐位对账，
 * 而不是把没抄的悄悄删掉、剩下四道冒充九道。
 */
export const SNAPSHOT_PIPELINE = Object.freeze([
  {
    name: 'associateTitleUIElements',
    active: false,
    note: 'Codex 规则0 做标题→控件关联。DSH 的 name 由 CDP 自己算（AXName 已含 labelledby 合成），无独立标题腿，抄了是空转。',
  },
  {
    name: 'flattenIntoSelectableAncestor',
    active: false,
    note: 'Codex 规则1 的 promote 腿依赖"后代 AX value 可用且 typeCode!=2"，而 typeCode 语义仅 高置信（上游研究终稿 §③ 未关）；两个 abort guard 属性名属取证未足。不猜。',
  },
  {
    name: 'pruneNonDescriptiveSubtrees',
    active: false,
    note: 'Codex 规则2 判定式第一式是 `contextType != 0`；raw 0 极可能 = fullTree ⇒ **这道在 fullTree 上下文本来就不剪**（上游研究报告 产品结论）。DSH 快照语义等价 fullTree ⇒ 抄成剪枝就是拿没破译的开关当已知，会删掉一切无名无值的可点目标。',
  },
  { name: 'pruneEmptyDisabledElements', active: true, note: '四条闸门全是 O 级属性名（isEnabled / isFocused / children / hasDescriptiveAttributes）。DSH 侧改成"标记 + 属性确认后删"。' },
  { name: 'mergeSingleItemGroups', active: true, note: '出口 出口 `.replaced` ⇒ 照抄"重启遍历"（有界）。附加闸"独子 kind<2"的字段名未关账 ⇒ **不抄该闸**（宁少并一层）。' },
  { name: 'flattenRedundantHierarchy', active: true, note: '同型比较 + splice；出口 出口 `.transformed`（原地，不重启）——与 规则4 的分界就在这两个 tag 上。' },
  {
    name: 'flattenRepetitiveStaticText',
    active: false,
    note: 'Codex 规则6 的匹配方向是"子文本包含父文本"（与 规则8 的"相邻同型段"相反）。方向不同的两道同时开会互相吃节点，需真实页面样本单验，本轮不开。',
  },
  {
    name: 'flattenLinksIntoMarkdownText',
    active: false,
    note: 'Codex 规则7 把 link 降级成 staticText + markdown 串。DSH 的 nodeId 是动作句柄：改 role 会让 click 目标从 link 漂到合成节点上，属**行为变更**不是降载，需维护者拍板。',
  },
  {
    name: 'mergeTextOnlySiblings',
    active: true,
    note: 'guard B 用 规则8 自己的 isFocusable（早期稿曾误照抄 规则3 的 isFocused，后按复核结论改回 isFocusable）。合并**可被属性否决**：任一并入成员是隐藏/凭据面 ⇒ 整段不并（不许把隐藏文字搬进可见快照）。',
  },
])

/** 真实执行序列（只有 active 的进得去），顺序与 SNAPSHOT_PIPELINE 逐位一致。 */
export const ACTIVE_PIPELINE_ORDER = Object.freeze(
  SNAPSHOT_PIPELINE.filter(stage => stage.active).map(stage => stage.name),
)

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch',
  'slider', 'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
  'tab', 'listbox', 'treeitem', 'row', 'columnheader', 'rowheader', 'webarea',
])
/**
 * **文本/可写面**角色。单列出来是因为 DSH 的凭据判定与文件输入屏蔽全挂在这一组上：
 * 一个被禁用的 password 字段也必须让模型看得见（以 `<redacted>` 形式），
 * 否则等于把"此处有登录表单"这条安全事实从画面里抹掉。
 */
const TEXT_SURFACE_ROLES = new Set(['textbox', 'searchbox', 'textarea', 'spinbutton', 'combobox'])
// CDP 的角色写法混杂（'StaticText' 驼峰、'button' 小写），所以集合里两种形都放，比较用 roleOf(小写)。
const TEXT_ROLES = new Set(['statext', 'statictext'])
const DESCRIPTIVE_ROLES = new Set(['image'])
const MAX_ANCESTOR_HOPS = 64
const MAX_REPLACED_PASSES = 8
/** 合并文本段的上限 = tools 侧单节点 name 上限（packages/tools/src/validation.ts 的 160）。 */
export const TEXT_SEGMENT_CHARS = 160

function trimmedText(value) {
  if (value === undefined || value === null) return ''
  return String(value).replace(/\s+/gu, ' ').trim()
}

function roleOf(ax) {
  return String(ax?.role?.value ?? 'generic').toLowerCase()
}

function ownText(ax) {
  return trimmedText(ax?.name?.value)
}

function propertyValue(ax, name) {
  const properties = ax?.properties
  if (!Array.isArray(properties)) return undefined
  for (const property of properties) {
    if (property?.name === name) return property?.value?.value
  }
  return undefined
}

function truthyProperty(ax, name) {
  const value = propertyValue(ax, name)
  return value === true || value === 'true' || value === 1
}

/**
 * F-12（审查 F-05）· `editable` 在真 CDP 里是 **token** 不是布尔：
 * 实测 contenteditable div ⇒ `editable:"plaintext"`、其内 StaticText ⇒ `editable:"richtext"`。
 * 接手态 `truthyProperty` 只认 true/'true'/1 ⇒ 这条腿**永不命中**，"可写面绕开结构变换"
 * 被削弱成"只有 role 命中时成立"。判据改成 token 语义：非空、且不是 'false'/'undefined' 字面。
 * 布尔/数字形照旧兼容。
 */
export function isEditableSurface(ax) {
  const value = propertyValue(ax, 'editable')
  if (value === undefined || value === null) return false
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  const text = String(value).trim().toLowerCase()
  return text.length > 0 && text !== 'false' && text !== 'undefined' && text !== '0'
}

/**
 * `hasDescriptiveAttributes`（规则3 用泛型版 `泛型描述性判定`，规则4/5 用具体版 `具体描述性判定`）。
 * 具体版原文：description / value / title / placeholderValue 任一非空 ∨ role == image。
 * CDP 映射：name←AXName（已合成 title/labelledby）、description←AXDescription、value←AXValue。
 * ⚑ placeholder 在 CDP 里不单独给（被算进 name 或不出现）⇒ 本件不假装能判这一条腿。
 */
export function hasDescriptiveAttributes(ax) {
  if (ownText(ax)) return true
  if (trimmedText(ax?.description?.value)) return true
  if (trimmedText(ax?.value?.value)) return true
  if (DESCRIPTIVE_ROLES.has(roleOf(ax))) return true
  return false
}

/** 可点/可写面 ⇒ 结构类变换（合并、压平、单子组替换）一律绕开。 */
export function isActionHandle(ax) {
  if (INTERACTIVE_ROLES.has(roleOf(ax))) return true
  if (TEXT_SURFACE_ROLES.has(roleOf(ax))) return true
  if (truthyProperty(ax, 'focusable')) return true
  if (isEditableSurface(ax)) return true
  if (truthyProperty(ax, 'settable')) return true
  if (truthyProperty(ax, 'multiline')) return true
  return false
}

function rawRole(ax) {
  return String(ax?.role?.value ?? 'generic')
}

/**
 * ⚑ 判据必须与 `snapshot.js` 里那条既有过滤器**逐字相同**（含大小写：SKIP_ROLES 里是
 * 'InlineTextBox' 这种驼峰写法）。这里若擅自"归一化大小写"，投影口径就和过滤口径不一致，
 * 后果是**投影把某节点当祖先挂着、过滤却把它扔掉** ⇒ 静默丢节点。那是最难查的一类假绿。
 */
function isEligible(ax, skipRoles) {
  return !ax?.ignored && ax?.backendDOMNodeId !== undefined && !skipRoles.has(rawRole(ax))
}

/**
 * 投影成"只剩会进快照的语义"的树：
 *  - 只留 eligible 节点（ignored / SKIP_ROLES 的中间层本来就不进快照，若还当它是父亲，
 *    规则4/规则5/规则8 的"同层相邻"判据会整片失真）；
 *  - 隔着被丢弃的中间层把祖孙接成父子；
 *  - 兄弟顺序按 childIds 的真实顺序（"相邻"是 规则8 的判据本体，不能按数组到达顺序猜）。
 *
 * @returns {{projected:false}|{projected:true, items:Map<string,object>, roots:object[]}}
 */
export function projectAXTree(axNodes, { skipRoles }) {
  const nodes = Array.isArray(axNodes) ? axNodes : []
  const byId = new Map()
  for (const ax of nodes) {
    if (typeof ax?.nodeId === 'string' && ax.nodeId.length > 0) byId.set(ax.nodeId, ax)
  }
  // 投影前提：每个节点都得有 nodeId，否则连不上边。既有各杆的夹具是**平铺列表**（无 nodeId），
  // 那种形状下整条降载不生效并显式报 applied:false（红绿杆钉住：不许波及既有分母）。
  if (nodes.length === 0 || byId.size !== nodes.length) return { projected: false }
  const parentOf = new Map()
  for (const ax of nodes) {
    if (!Array.isArray(ax.childIds)) continue
    for (const childId of ax.childIds) {
      if (childId === ax.nodeId) continue // 自环不算父子
      if (!parentOf.has(childId)) parentOf.set(childId, ax.nodeId)
    }
  }
  const items = new Map()
  let index = 0
  for (const ax of nodes) {
    if (!isEligible(ax, skipRoles)) continue
    items.set(ax.nodeId, { id: ax.nodeId, ax, children: [], parent: null, index: index++ })
  }
  const nearestEligibleAncestor = (ax) => {
    const seen = new Set([ax.nodeId])
    let cursorId = typeof ax.parentId === 'string' ? ax.parentId : parentOf.get(ax.nodeId)
    for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cursorId !== undefined; hop += 1) {
      if (seen.has(cursorId)) return null // 环 ⇒ 当它是根（宁可不降载）
      seen.add(cursorId)
      if (items.has(cursorId)) return cursorId
      const next = byId.get(cursorId)
      cursorId = typeof next?.parentId === 'string' ? next.parentId : parentOf.get(cursorId)
    }
    return null
  }
  const roots = []
  for (const item of items.values()) {
    const ancestorId = nearestEligibleAncestor(item.ax)
    const parent = ancestorId === null || ancestorId === undefined ? null : items.get(ancestorId)
    if (parent === null || parent === undefined || parent === item) {
      item.parent = null
      roots.push(item)
      continue
    }
    item.parent = parent
    parent.children.push(item)
  }
  for (const item of items.values()) item.children.sort((a, b) => a.index - b.index)
  roots.sort((a, b) => a.index - b.index)
  return { projected: true, items, roots }
}

function detach(item) {
  const parent = item.parent
  if (parent === null || parent === undefined) return
  const at = parent.children.indexOf(item)
  if (at >= 0) parent.children.splice(at, 1)
  item.parent = null
}

function removeItem(root, item) {
  detach(item)
  item.children = []
  item.removed = true
  root.items.delete(item.id)
}

/** 后序遍历（子先于父）：删除/合并类判据要等子树定型才算得准。 */
function walkTree(root, visit) {
  const walk = (item) => {
    for (const child of [...item.children]) {
      if (child.removed === true) continue
      walk(child)
    }
    if (item.removed === true) return
    visit(item)
  }
  for (const item of [...root.roots]) {
    if (item.removed === true) continue
    walk(item)
  }
}

// ───────────────── 规则3 · pruneEmptyDisabledElements（出口 .removed，**只标记**） ─────────────────
/**
 * 原文（上游研究报告的规则结论 + 上游研究终稿的属性名一节 的 O 级属性名）：
 *   if (isEnabled)                return unchanged   # guard A  ctx *   if (isFocused == 1)           return unchanged   # guard B  ctx *   if (children.count != 0)      return unchanged   # guard C
 *   if (hasDescriptiveAttributes) return unchanged   # guard D  泛型描述性判定
 *   return .removed (tag 2)
 * CDP 映射：isEnabled ← ¬property.disabled；isFocused ← property.focused。
 *
 * ⚑ DSH divergence：本道**不在树上删**，只打 `pruneEmptyDisabled` 标记。
 *   "禁用 + 无名 + 叶子"在 AX 上看是空，但 DOM 属性可能写着 `type=password` —— 那种节点必须以
 *   `<redacted>` 留在快照里，不能静默消失。真删点在 snapshot.js（属性核过之后）。
 *   再加一条 not-candidate：**文本/可写面角色**永不进删除集（同一个理由，不指望属性那一层兜底）。
 */
export function markEmptyDisabledCandidates(root) {
  let marked = 0
  walkTree(root, (item) => {
    if (TEXT_SURFACE_ROLES.has(roleOf(item.ax))) return     // DSH 安全闸（Codex 无对应物）
    // F-12（审查）· role=link 永不进删除集。`<a>` 没有原生 disabled——AX 报 disabled=true 的 link
    // 只可能是 `aria-disabled`（Web 语义下的 advisory，实测 el.click() 仍触发监听器），
    // 删了它 = 从画面抹掉一个可点目标。macOS AX 的 isEnabled=false 才是真不可交互，两者不可比。
    if (roleOf(item.ax) === 'link') return
    if (truthyProperty(item.ax, 'disabled') === false) return // guard A
    if (truthyProperty(item.ax, 'focused')) return            // guard B
    if (item.children.length !== 0) return                    // guard C（非叶不动）
    if (hasDescriptiveAttributes(item.ax)) return             // guard D
    item.pruneEmptyDisabled = true
    marked += 1
  })
  return marked
}

// ───────────────── 规则4 · mergeSingleItemGroups（出口 .replaced） ─────────────────
/**
 * 原文（上游研究报告的规则结论）：
 *   role != .group                → unchanged   （T2）
 *   isSelectable（bit0）     → unchanged   （T3）
 *   isFocused == 1        → unchanged   （T4）
 *   hasDescriptiveAttributes      → unchanged   （T5，具体版 具体描述性判定）
 *   children.count != 1           → unchanged   （T6）
 *   kind(独子) >= 2               → unchanged   （T7 —— 字段名未关账 ⇒ **本件不抄这条闸**）
 *   成功：独子顶替父 group 的位置  → .replaced(tag 1)
 * `.replaced` 语义（上游研究终稿 §2-3）：替换**重启这一趟遍历**，所以"套了三层独子"
 * 能在同一次 pipeline 里连打三层。DSH 侧照抄成有界重启，并把重启轮数记进 stats（不静默吃预算）。
 */
export function mergeSingleItemGroups(root) {
  let replaced = 0
  let restarts = 0
  for (let pass = 0; pass < MAX_REPLACED_PASSES; pass += 1) {
    let hitThisPass = 0
    for (const item of [...root.items.values()]) {
      if (item.removed === true) continue
      if (roleOf(item.ax) !== 'group') continue           // T2
      if (isActionHandle(item.ax)) continue               // T3/T4 的 DSH 保守并集
      if (truthyProperty(item.ax, 'focused')) continue    // T4
      if (hasDescriptiveAttributes(item.ax)) continue     // T5
      if (item.children.length !== 1) continue            // T6
      const only = item.children[0]
      if (only === undefined || only.removed === true) continue
      const parent = item.parent
      if (parent === null || parent === undefined) {
        const at = root.roots.indexOf(item)
        only.parent = null
        if (at >= 0) root.roots[at] = only
        else root.roots.push(only)
      } else {
        const at = parent.children.indexOf(item)
        if (at >= 0) parent.children[at] = only
        else parent.children.push(only)
        only.parent = parent
      }
      item.children = []
      item.removed = true
      root.items.delete(item.id)
      replaced += 1
      hitThisPass += 1
    }
    if (hitThisPass === 0) break
    if (pass > 0) restarts += 1
  }
  return { replaced, restarts }
}

// ───────────────── 规则5 · flattenRedundantHierarchy（出口 .transformed） ─────────────────
/**
 * 原文（上游研究报告的规则结论）：
 *   isSelectable / isFocused / hasDescriptiveAttributes → unchanged
 *   children.count == 0 → unchanged（空孩子直接走尾）
 *   逐 child：child.role == item.role → 把该 child 的孩子 splice 上来，child 自己消失
 *   有任何一次 splice → .transformed(tag 0)，**原地**（不重启遍历；与 规则4 的分界就在这两个 tag）
 * DSH 侧收口：父丢子留 ⇒ 子必须留得完整，所以父与"被合并的每一个子树"都不能含动作句柄。
 */
export function flattenRedundantHierarchy(root) {
  let flattened = 0
  walkTree(root, (item) => {
    if (isActionHandle(item.ax)) return
    if (truthyProperty(item.ax, 'focused')) return
    if (hasDescriptiveAttributes(item.ax)) return
    if (item.children.length === 0) return
    const role = roleOf(item.ax)
    for (const child of [...item.children]) {
      if (child.removed === true) continue
      if (roleOf(child.ax) !== role) continue
      // F-03 · 审查实测（真 Chromium 页面）：`div[role=group]` 包两个带 aria-label 的同型子，
      // 旧实现只看**父**过三道闸，子侧一律不同判据地把孙 splice 上来再 `child.removed = true`。
      // 结果「收货地址 / 发票信息 / 内层列表名字」这些分组标签随子层一起消失，丢的可聚焦滚动容器
      // 更是一个动作句柄。父侧注释早就写了"父与**被合并的每一个子树**都不能含动作句柄"，这里补齐。
      // 与 规则4 的 T5、S-02「可聚焦组不得被替换」同口径：子带 name/描述性/isActionHandle/isFocusable
      // 任一 ⇒ 不压平这一支（宁可少省一层，功能性优先于省字节）。
      if (isActionHandle(child.ax)) continue
      if (hasDescriptiveAttributes(child.ax)) continue
      if (truthyProperty(child.ax, 'focused')) continue
      if (truthyProperty(child.ax, 'focusable')) continue
      // F-10(3)（审查 Q1 探针）· 被 规则3 标记、正等 DOM 属性确认的节点，绝不允许被后续
      // 结构变换直接吃掉——那会让"两阶段删除"的承诺有一条静默旁路（标记数对不上确认数）。
      if (child.pruneEmptyDisabled === true) continue
      const at = item.children.indexOf(child)
      if (at < 0) continue
      const grandchildren = [...child.children]
      item.children.splice(at, 1, ...grandchildren)
      for (const grandchild of grandchildren) grandchild.parent = item
      child.children = []
      child.removed = true
      root.items.delete(child.id)
      flattened += 1
    }
  })
  return flattened
}

// ───────────────── 规则8 · mergeTextOnlySiblings（出口 .transformed，**可被属性否决**） ─────────────────
/**
 * 原文（上游研究报告的规则结论）：
 *   isSelectable（bit0）→ unchanged
 *   isFocusable == 1 → unchanged     ← ⚑ 这条偏移是 规则8 自己的，不是 规则3 的  *   children.count < 2        → unchanged
 *   runs = 「相邻 ∧ 文本可取 ∧ trim 后非空」的**极大连续段**，只留 length > 1 的段（`1 < end-start`）
 *   每段 → 并成一个节点；成功 → .transformed(tag 0)
 *
 * DSH 侧三条 divergence（写明，不假装是 Codex 的）：
 *   ① 合并节点的身份/几何取该段**第一个成员**的 backendDOMNodeId ⇒ 被吸收成员的框不再单独出现。
 *      纯文本在 DSH 里不是点击目标，这笔账算得过来；但它是**真实的可见改变**，登记在此。
 *   ② 段文本按 TEXT_SEGMENT_CHARS 分块，装不下的**另起一段**而不是截断（第二条红绿杆钉"不许丢字"）。
 *   ③ 合并**记下成员清单**，交给 snapshot.js 在属性回来之后逐条核：任一并入成员是隐藏元素或
 *      凭据/文件面 ⇒ **整段不并**。否则会把"页面上看不见"的文字搬进可见快照，那是安全退化。
 */
export function mergeTextOnlySiblings(root, { sensitiveText } = {}) {
  let runs = 0
  let mergedMembers = 0
  const isText = child => TEXT_ROLES.has(roleOf(child.ax))
    && ownText(child.ax).length > 0
    && !isActionHandle(child.ax)
    && child.children.length === 0
    && (sensitiveText === undefined || !sensitiveText(ownText(child.ax)))
  walkTree(root, (item) => {
    if (isActionHandle(item.ax)) return                 // guard A（isSelectable 的 DSH 保守并集）
    if (truthyProperty(item.ax, 'focusable')) return    // guard B（规则8 用的是 isFocusable）
    if (item.children.length < 2) return
    let index = 0
    while (index < item.children.length) {
      let end = index
      while (end < item.children.length && isText(item.children[end])) end += 1
      const length = end - index
      if (length <= 1) {
        index = end > index ? end : index + 1
        continue
      }
      runs += 1
      const run = item.children.slice(index, end)
      const chunks = []
      let current = []
      let currentLength = 0
      for (const child of run) {
        const text = ownText(child.ax)
        const addition = current.length === 0 ? text.length : text.length + 1
        if (currentLength + addition > TEXT_SEGMENT_CHARS && current.length > 0) {
          chunks.push(current)
          current = [child]
          currentLength = text.length
          continue
        }
        current.push(child)
        currentLength += addition
      }
      if (current.length > 0) chunks.push(current)
      const spliced = []
      for (const chunk of chunks) {
        const [carrier, ...absorbed] = chunk
        carrier.ax = {
          ...carrier.ax,
          name: { value: chunk.map(child => ownText(child.ax)).join(' ') },
          dshMergedMembers: chunk.map(child => ({
            axNodeId: child.id,
            backendNodeId: child.ax.backendDOMNodeId,
            text: ownText(child.ax),
            // F-05 修复轮补：否决路径（snapshot.js）要把成员放回独立可见面，需要原 role
            //（丢了这个字段，恢复出来的节点会全部冒充 StaticText）。
            role: rawRole(child.ax),
          })),
        }
        for (const absorbedItem of absorbed) removeItem(root, absorbedItem)
        mergedMembers += absorbed.length
        spliced.push(carrier)
      }
      item.children.splice(index, length, ...spliced)
      for (const survivor of spliced) survivor.parent = item
      index += spliced.length
    }
  })
  return { runs, mergedMembers }
}

/**
 * 跑完整条 pipeline。**唯一写入口**：给定 CDP AX nodes，返回"清扫后的顺序 AX 节点 + 逐道计数"。
 *
 * @param axNodes CDP Accessibility.getFullAXTree().nodes
 * @param {{ skipRoles: Set<string>, sensitiveText?: (text:string)=>boolean }} options
 * @returns {{ swept: object[]|null, stats: object }} `swept === null` ⇒ 没投影，一条都没动
 */
export function sweepAXTree(axNodes, { skipRoles, sensitiveText }) {
  const source = Array.isArray(axNodes) ? axNodes : []
  const eligibleCount = source.filter(ax => isEligible(ax, skipRoles)).length
  const stats = {
    applied: false,
    reason: 'unprojectable-tree',
    eligibleBefore: eligibleCount,
    eligibleAfter: eligibleCount,
    markedEmptyDisabled: 0,           // 规则3 候选（真删点延后）
    removedEmptyDisabled: 0,          // 规则3 已确认删除（属性核过：非凭据、非文件、非隐藏）
    rescuedEmptyDisabled: 0,          // 规则3 候选被 DOM 属性救回（凭据/文件/隐藏面 ⇒ 不删）
    replacedSingleItemGroups: 0,      // 规则4（出口 .replaced）
    replacedRestarts: 0,              // `.replaced` 重启轮数（重启是否真的在跑，这一计数就是可观测面）
    flattenedRedundantHierarchy: 0,   // 规则5（出口 .transformed）
    mergedTextSiblingRuns: 0,         // 规则8（出口 .transformed）
    mergedTextMembers: 0,
    unmergedTextRuns: 0,              // 规则8 被属性否决的段数（安全优先，宁可不并）
    runOrder: [],
  }
  const projected = projectAXTree(source, { skipRoles })
  if (projected.projected !== true) return { swept: null, stats }
  // F-09（审查）· 投影成功但**一个根都没有**（items 非空而 roots 空 = parentOf 与 parentId 互相指认，
  // 每个节点都挂到对方身上）⇒ 整页会静默归零，账上还写 applied:true/'swept'。这种树不可信，
  // 退回未投影（方向与 S-NEG-3 一致：没投影就如实说不投影，绝不拿"0 个幸存"冒充降载成果）。
  if (projected.roots.length === 0 && projected.items.size > 0) return { swept: null, stats }
  const root = { items: projected.items, roots: projected.roots }
  const stages = {
    pruneEmptyDisabledElements: () => { stats.markedEmptyDisabled = markEmptyDisabledCandidates(root) },
    mergeSingleItemGroups: () => {
      const { replaced, restarts } = mergeSingleItemGroups(root)
      stats.replacedSingleItemGroups = replaced
      stats.replacedRestarts = restarts
    },
    flattenRedundantHierarchy: () => { stats.flattenedRedundantHierarchy = flattenRedundantHierarchy(root) },
    mergeTextOnlySiblings: () => {
      const { runs, mergedMembers } = mergeTextOnlySiblings(root, { sensitiveText })
      stats.mergedTextSiblingRuns = runs
      stats.mergedTextMembers = mergedMembers
    },
  }
  for (const name of ACTIVE_PIPELINE_ORDER) {
    const stage = stages[name]
    if (stage === undefined) continue
    stats.runOrder.push(name)
    stage()
  }
  const survivors = []
  const collect = (item) => {
    if (item.removed === true) return
    survivors.push({
      ax: { ...item.ax },
      pruneEmptyDisabled: item.pruneEmptyDisabled === true,
    })
    for (const child of item.children) collect(child)
  }
  for (const item of root.roots) collect(item)
  stats.applied = true
  stats.reason = 'swept'
  stats.eligibleAfter = survivors.length
  return { swept: survivors, stats }
}

// ───────────────── differenceLines（差分行实现 的 DSH 适配） ─────────────────
/**
 * 判定式（上游研究报告的差分行一节）：
 *   snap  = self.renderedSnapshot()
 *   chg   = diffCore(prior, snap)
 *   for c in chg: tag==3 ? (summarizesRemoved ? removedSummary(c)) : skip : changeLine(c)
 *   if lines.isEmpty:             return []      # 空差 = 交白卷（已直证）
 *   if !ignoreBudget && exceeded: return nil     # **降级交全量，不交残片**（推测级）
 *   return join(lines)
 *
 * 分叉的四格来自 §④（ChangeO：none/insert/update/remove，tag0..3，已直证）。
 * ⚑ **两条明确不抄**（抄了就是把未知当事实；上游研究终稿的阈值一节 已把"“600 行”猜测值 行"这条打回过一次）：
 *   · 预算阈值数值 = **未关账** ⇒ 下面的 `lineBudget` 是 DSH 侧自己定的工程闸门（默认 32），与 Codex 无关；
 *   · 差分核算法本体（LCS 还是行哈希）= REPORT §4 UNVER 3「①未做」⇒ 本件按**元素身份 + 渲染行**做差。
 *     形状是 Codex 的（分叉 + 空差白卷 + 超预算降级），**不声称算法等价**。
 */
export const CHANGE_KINDS = Object.freeze(['none', 'insert', 'update', 'remove'])

/** DSH 侧预算（不是抄来的数）：变更条数超过它，本拍就交全量而不交差分行。 */
export const DIFFERENCE_LINE_BUDGET = 32

/**
 * 差量闸 · 差量交付的**渲染字节双闸**（参照件形状）与 差量闸 · 基线弃置判据。
 * 三者都写成**纯函数**，好单测、好被影子模式复用（不改判决，只算账）。
 */

/** 把"未变更节点"压成身份骨架：只留可寻址性 + 安全旗，文本不再重复回传。 */
export function projectDeltaNodes(nodes, difference) {
  const keep = new Set([...(difference?.added ?? []), ...(difference?.updated ?? [])])
  const list = Array.isArray(nodes) ? nodes : []
  return list.map(node => {
    if (keep.has(node?.nodeId)) return node
    // ⚑ credential / blocked 一律原样带出：工具层 requireNode() 靠这两面旗在点击前拒绝，
    //   省字节不能把安全前置省掉（这是本件对"纯差分行交付"的唯一偏离，理由见 e02 文件头）。
    return {
      nodeId: node.nodeId,
      credential: node.credential === true,
      ...(node.blocked === true ? { blocked: true } : {}),
    }
  })
}

/** 字节账的唯一算法（计量与交付共用一把尺，防"预算统计对象 ≠ 被约束体积"）。 */
export function measureDeltaBytes(fullNodes, deltaNodes, lines) {
  const full = Buffer.byteLength(JSON.stringify(Array.isArray(fullNodes) ? fullNodes : []), 'utf8')
  const diff = Buffer.byteLength(JSON.stringify(Array.isArray(deltaNodes) ? deltaNodes : []), 'utf8')
    + Buffer.byteLength(JSON.stringify(Array.isArray(lines) ? lines : []), 'utf8')
  return {
    full,
    diff,
    saved: full - diff,
    ratioMilli: full > 0 ? Math.round((diff * 1000) / full) : 1000,
  }
}

/** 双闸合取：省 ≥ 地板 **且** 比率 ≤ 帽。任一不成立 ⇒ 交全量（不交残片）。 */
export function byteGateVerdict(bytes, options = {}) {
  const floorBytes = Number.isInteger(options.floorBytes) && options.floorBytes > 0
    ? options.floorBytes : DIFFERENCE_BYTE_GATE.floorBytes
  const ratioNumerator = Number.isInteger(options.ratioNumerator) && options.ratioNumerator >= 0
    ? options.ratioNumerator : DIFFERENCE_BYTE_GATE.ratioNumerator
  const ratioDenominator = Number.isInteger(options.ratioDenominator) && options.ratioDenominator > 0
    ? options.ratioDenominator : DIFFERENCE_BYTE_GATE.ratioDenominator
  const gate = { mode: 'byte', floorBytes, ratioNumerator, ratioDenominator }
  if (bytes.saved < floorBytes) return { available: false, reason: 'below-byte-floor', gate }
  if (bytes.diff * ratioDenominator > bytes.full * ratioNumerator) {
    return { available: false, reason: 'over-byte-ratio', gate }
  }
  return { available: true, reason: 'changed', gate }
}

/**
 * 渲染行 = 每个节点一行。**F-07（审查）修复轮把身份与几何写进行内**：
 * 旧行只有 role/name/value ⇒ 兄弟互换（同一对元素换了号位）与整页滚动（bounds 全体位移）
 * 都被判 'unchanged'。默认交全量时这只算"少提示"；但 `deltaDelivery` 靠 unchanged 把全量
 * 降成骨架、`nodeId` 又仍是**位置号**——那一拍起，"unchanged" 就是能让模型拿旧几何点新页面的
 * 假指令（docs/SWIFT-PORT §10 的"两半必须同上"）。换序即 changed，白卷只留给真的一模一样。
 * 字段：本拍位置号 \u0000 role \u0000 name \u0000 value \u0000 "x,y wxh"。
 */
export function renderSnapshotLine(node) {
  const bounds = node?.bounds
  const geometry = bounds
    ? `${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}`
    : ''
  return [
    String(node?.nodeId ?? ''),
    String(node?.role ?? 'generic'),
    String(node?.name ?? ''),
    String(node?.value ?? ''),
    geometry,
  ].join('\u0000')
}

export function renderSnapshot(nodes) {
  const list = Array.isArray(nodes) ? nodes : []
  return {
    keys: list.map(node => String(node?.key ?? node?.nodeId ?? '')),
    nodeIds: list.map(node => String(node?.nodeId ?? '')),
    lines: list.map(node => renderSnapshotLine(node)),
  }
}

/**
 * @param prior 上一拍渲染结果 `{keys,nodeIds,lines,snapshotId,generation,documentKey}` 或 undefined
 * @param current 本拍同形状
 * @param {{lineBudget?:number, ignoreBudget?:boolean, currentGeneration?:number, disabled?:boolean,
 *          gateMode?:'count'|'byte'|'shadow',
 *          currentDocumentKey?:string|null, currentSnapshotId?:string|null}} options
 *
 * ⚑ `gateMode`（差量闸）：
 *   · `'count'`（默认）= 既有行为，逐字不变（别人已有绿杆钉着 `budget-exceeded` 这一档）。
 *   · `'shadow'` = 判决仍由条数闸给出，字节账只**记账**（见 snapshot.js 的接线）。
 *   · `'byte'` = 条数闸**不再预先降级**（否则差分行都被丢掉、字节账无从算起），
 *     改由 snapshot.js 用 `byteGateVerdict()` 依渲染字节裁决。
 */
export function differenceLines(prior, current, options = {}) {
  const lineBudget = Number.isInteger(options.lineBudget) && options.lineBudget > 0 ? options.lineBudget : DIFFERENCE_LINE_BUDGET
  const ignoreBudget = options.ignoreBudget === true
  const gateMode = options.gateMode === 'byte' || options.gateMode === 'shadow' ? options.gateMode : 'count'
  const verbose = gateMode !== 'count'
  const blank = (reason, extra = {}) => ({
    available: false,
    reason,
    lines: [],
    added: [],
    removed: [],
    addedCount: 0,
    removedCount: 0,
    updatedCount: 0,
    baseSnapshotId: null,
    ...(verbose ? { updated: [] } : {}),
    ...extra,
  })
  // 关掉差分行时**显式留痕**（reason='disabled'），不能退化成"看起来像 no-base"——
  // 那会让调用方以为只是没有基线，而真实原因是配置把它关了。
  if (options.disabled === true) return blank('disabled')
  if (prior === undefined || prior === null) return blank('no-base')
  if (options.currentGeneration !== undefined && prior.generation !== options.currentGeneration) {
    return blank('generation-changed', { baseSnapshotId: prior.snapshotId ?? null })
  }
  // ⚑ 差量闸 · 基线不可信就弃置（参照件 M-403/M-404 的"宁贵不假"腿）：
  //   ① 文档身份变了（主帧换了 = 页换了），哪怕 generation 没动、也没人清过基线；
  //   ② 这张基线已经不再是"当前那张快照"（被别的路径换掉/失效过）。
  //   两种都不许硬算出一个看起来合理的 changed——错位增量的代价由模型来付。
  if (options.currentDocumentKey !== undefined
    && prior.documentKey !== undefined
    && prior.documentKey !== options.currentDocumentKey) {
    return blank('document-changed', { baseSnapshotId: prior.snapshotId ?? null })
  }
  if (options.currentSnapshotId !== undefined
    && prior.snapshotId !== undefined
    && prior.snapshotId !== options.currentSnapshotId) {
    return blank('no-base', { baseSnapshotId: prior.snapshotId ?? null })
  }
  const priorKeys = prior.keys ?? []
  const priorIndex = new Map(priorKeys.map((key, position) => [key, position]))
  const nextKeys = current.keys ?? []
  const nextSet = new Set(nextKeys)
  const added = []
  const removed = []
  const updated = []
  const lines = []
  let updatedCount = 0
  for (let position = 0; position < nextKeys.length; position += 1) {
    const key = nextKeys[position]
    const at = priorIndex.get(key)
    if (at === undefined) {
      const currentId = (current.nodeIds ?? [])[position] ?? ''
      added.push(currentId)
      lines.push(`+ ${currentId} ${renderForLine(current.lines?.[position])}`.trimEnd())
      continue
    }
    if ((prior.lines ?? [])[at] !== (current.lines ?? [])[position]) {
      updatedCount += 1
      // 差分化交付要按"哪些节点变了"决定谁保留全文 ⇒ 更新项的**身份**必须被枚举出来，
      // 只留一个 updatedCount 数字就没法投影（也就会把"改了什么"藏回全量里）。
      const currentId = (current.nodeIds ?? [])[position] ?? ''
      updated.push(currentId)
      // 同一条 update 出两行（旧→新），调用方不必回去翻基线才知道改成了什么。
      lines.push(`~ ${currentId} ${renderForLine(prior.lines?.[at])} -> ${renderForLine(current.lines?.[position])}`.trimEnd())
    }
  }
  for (let position = 0; position < priorKeys.length; position += 1) {
    if (nextSet.has(priorKeys[position])) continue
    // F-06（审查）· removed 绝不裸发上一拍**位置号**：位置身份下上一拍的 n1 在本拍很可能指着一个**活元素**。
    // ── SYNC-ID-20261214 重锚 ──
    // 调用方声明 `stableNodeIds:true`（上一拍的号是**元素固定号**，只增不复用）时，removed 行
    // **前置上一拍的稳定号**：模型这才真能"拿这个号去基线里删对应那行"，removed 从可读说明
    // 升级成可操作指令。回退态（缺省/false）逐字保持修复轮形状：只发 role+name+几何的可读身份。
    const identity = renderForLine(prior.lines?.[position])
    const priorId = options.stableNodeIds === true ? String((prior.nodeIds ?? [])[position] ?? '') : ''
    const head = priorId ? `${priorId} ${identity}` : identity
    removed.push(head)
    lines.push(`- ${head}`)
  }
  const used = added.length + removed.length + updatedCount
  if (used === 0) {
    // Codex 的空差是 `[]`（交白卷）= **有效**结论，不是"算不出来"，所以 available=true。
    return {
      available: true, reason: 'unchanged', lines: [], added: [], removed: [],
      addedCount: 0, removedCount: 0, updatedCount: 0, baseSnapshotId: prior.snapshotId ?? null,
      ...(verbose ? { updated: [], budget: { limit: lineBudget, used: 0 } } : {}),
    }
  }
  if (gateMode !== 'byte' && !ignoreBudget && used > lineBudget) {
    // Codex 的降级腿在这里：返回 nil ⇒ 调用方交**全量快照**。DSH 把"nil"显式化成 reason，不静默。
    // 注意 used 记的是**变更条数**（一条 update 出两行，所以行数可以比 used 多）。
    // ⚑ verbose（byte/shadow）时**明细照常带出**：影子要算的恰恰是"这一档按字节划不划算"，
    //   把 lines/added/removed 一起丢掉就等于把那档的账烧了。交付仍按 available=false 走全量。
    if (verbose) {
      return {
        available: false, reason: 'budget-exceeded', lines, added, removed, updated,
        addedCount: added.length, removedCount: removed.length, updatedCount,
        baseSnapshotId: prior.snapshotId ?? null,
        budget: { limit: lineBudget, used },
      }
    }
    return blank('budget-exceeded', {
      baseSnapshotId: prior.snapshotId ?? null,
      updatedCount,
      budget: { limit: lineBudget, used },
    })
  }
  return {
    available: true,
    reason: 'changed',
    lines,
    added,
    removed,
    addedCount: added.length,
    removedCount: removed.length,
    updatedCount,
    baseSnapshotId: prior.snapshotId ?? null,
    budget: { limit: lineBudget, used },
    ...(verbose ? { updated } : {}),
  }
}

/** 差分行里的渲染文本：把内部 NUL 分隔换成可读形，且不把空字段留成孤零零的分隔符。 */
function renderForLine(line) {
  if (typeof line !== 'string') return '?'
  // F-06/F-07 修复轮：入参行现在是 `nodeId / role / name / value / "x,y wxh"`（NUL 分隔，见 renderSnapshotLine）。
  // 显示**不带**本拍位置号（位置身份易位，进差分行会把"改一处"读成"改一片"）；带几何摘要——
  // removed 行的可读身份 = role+name+几何，属 baseSnapshotId 那一拍（契约文本见 host-contract.ts）。
  const [, role = '', name = '', value = '', geometry = ''] = line.split('\u0000')
  const label = name || value
  const head = label ? `${role} "${label}"` : role
  return geometry ? `${head} @${geometry}` : head
}
