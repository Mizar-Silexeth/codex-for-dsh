import { randomUUID } from 'node:crypto'
import { ERROR_CODES, HostError, fail, throwIfAborted } from './errors.js'
import { pointFromBoxModel } from './input.js'
import { MAX_SNAPSHOT_CANDIDATES, MAX_SNAPSHOT_CHARS, MAX_SNAPSHOT_NODES, SNAPSHOT_TTL_MS, redactUrl } from './protocol.js'
import {
  byteGateVerdict, differenceLines, measureDeltaBytes, projectDeltaNodes, renderSnapshot, sweepAXTree,
} from './sweep.js'

// 词形纪律（2026-12-13 B2 冲刺）：多词凭据名的分隔符必须同时覆盖 `-`、`_`、空格三种，
// 因为 HTML 表单实际写法三者皆有（api-key / api_key / api key）。只写 `[- ]?` 会让下划线写法
// 的凭据字段原文进快照（红杆 d15/C-08）。key 类前缀一并收成非捕获组，避免逐词重复。
const CREDENTIAL_PATTERN = /(?:password|passwd|pwd|otp|one[-_ ]?time|mfa|2fa|two[-_ ]?factor|verification|recovery|backup code|(?:api|access|private|client|auth)[-_ ]?key|ssn|social security|passport|payment|credit card|card number|cvv|cvc|card expiry|expiration date|bank account|routing number|account number|token|secret|username|user name|email|e-mail|phone|mobile|passcode|(?<![\w-])tel(?![\w-])|credential)/iu
// 按值判：`sk-` 连字符前缀是当下服务商 key 的主流写法（OpenAI sk-/sk-proj-、Anthropic sk-ant-），
// 老词表只有 `sk_` 下划线形 ⇒ 值本身像密钥却不被抹（红杆 d16/C-09）。
// 长度下限取 8：低于 8 的 `sk-xxxx` 在真实语料里是自然语言片段而非 key（见 docs/CREDENTIAL-FALSE-HIT-AUDIT-20261213.md）。
const STRONG_SECRET_PATTERN = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:otp|one[- ]time (?:password|code)|verification code|recovery code|backup code|api[- ]?key|private key|ssn|social security number|passport number|payment card number|cvv|cvc)\b|\b(?:sk|pk|rk|ghp|github_pat)_[A-Za-z0-9_-]{16,}\b|\bsk-[A-Za-z0-9_-]{8,}\b|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|\b\d{3}-\d{2}-\d{4}\b)/iu
const EDITABLE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'textarea'])
const SKIP_ROLES = new Set(['root', 'generic', 'none', 'ignored', 'InlineTextBox'])

function textOf(value, max = 160) {
  if (value === undefined || value === null) return undefined
  const text = String(value).replace(/\s+/gu, ' ').trim()
  if (!text) return undefined
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

// ───────────────────────── 跨拍稳定 nodeId（SYNC-ID-20261214） ─────────────────────────
// 病根：`n<本拍位置>` 是**槽位身份**，插一个节点全体位移；差分行/降量交付要模型"拿上一拍对齐本拍"，
// 而位置号让它无从对齐（docs/SWIFT-FIX-20261214.md 止的就是这个病的血）。
// 锚：CDP backendNodeId。headless 实测（Chromium for Testing 159，正向样本 + 负向样本各一份运行记录）钉死：
//   · 局部 DOM 变化 / 滚动 / 重排 / display 隐藏复显 ⇒ 同一 DOM 节点同一号；
//   · 同文档内销毁重建 ⇒ 新号（生成器单调，**不复用**旧号，"号对了元素错了"天然不可能）；
//   · reload/换页 ⇒ 新文档新号（同 target 内生成器重启续涨）；**唯** renderer 换代时生成器可能重启，
//     故号表以 documentKey（mainFrameId:mainLoaderId）为作用域：换文档 ⇒ 新命名空间，永不冒用。
// 画面句柄仍是 `n<seq>`（不泄漏 CDP 内部号，CONTRACT.md 的"不向模型暴露 backend node id"不动），
// 由会话内 (documentKey, backendNodeId) → 固定号 的别名表提供跨拍连续性。
const IDENTITY_MAP_LIMIT = MAX_SNAPSHOT_NODES * 20

/**
 * 取（或首次分配）该元素在 (本代次, 本目标, 本文档) 作用域内的固定号。
 * 只增不复用；作用域或代次/目标变了整表重开；表长过上限也整表重开——
 * **重开当拍必须弃基线**（调用侧据 reset 清 snapshotRender），漂号那一拍只交全量。
 */
function stableNodeId(session, backendNodeId, documentKey, { enabled = true } = {}) {
  if (!enabled) return { id: null, reset: false }
  const cap = Number.isInteger(session.snapshotIdentityCap) && session.snapshotIdentityCap > 0
    ? session.snapshotIdentityCap : IDENTITY_MAP_LIMIT
  let identity = session.snapshotIdentity
  if (identity === undefined || identity.generation !== session.generation || identity.targetId !== session.targetId) {
    identity = { generation: session.generation, targetId: session.targetId, byNode: new Map(), sequence: 0 }
    session.snapshotIdentity = identity
  }
  const key = `${documentKey ?? 'null'}#${backendNodeId}`
  const existing = identity.byNode.get(key)
  if (existing !== undefined) return { id: existing, reset: false }
  let reset = false
  if (identity.byNode.size >= cap) {
    identity.byNode = new Map()
    identity.sequence = 0
    reset = true
  }
  const allocated = `n${identity.sequence + 1}`
  identity.sequence += 1
  identity.byNode.set(key, allocated)
  return { id: allocated, reset }
}

/** `snapshotReduction:false` 时的账：一条没动，原因写清楚（不伪装成 unprojectable-tree）。 */
function disabledReductionStats(axNodes) {
  const eligibleCount = (Array.isArray(axNodes) ? axNodes : [])
    .filter(node => !node.ignored && node.backendDOMNodeId !== undefined && !SKIP_ROLES.has(node.role?.value))
    .length
  return {
    applied: false,
    reason: 'disabled-by-config',
    eligibleBefore: eligibleCount,
    eligibleAfter: eligibleCount,
    markedEmptyDisabled: 0,
    removedEmptyDisabled: 0,
    rescuedEmptyDisabled: 0,
    replacedSingleItemGroups: 0,
    replacedRestarts: 0,
    flattenedRedundantHierarchy: 0,
    mergedTextSiblingRuns: 0,
    mergedTextMembers: 0,
    unmergedTextRuns: 0,
    runOrder: [],
  }
}

function attributesOf(description) {
  const attributes = description?.node?.attributes
  if (!Array.isArray(attributes)) return new Map()
  const result = new Map()
  for (let index = 0; index + 1 < attributes.length; index += 2) {
    result.set(String(attributes[index]), String(attributes[index + 1]))
  }
  return result
}

function isHidden(attributes) {
  if (attributes.get('hidden') !== undefined) return true
  if (attributes.get('aria-hidden') === 'true') return true
  const type = (attributes.get('type') ?? '').toLowerCase()
  if (type === 'hidden') return true
  const style = (attributes.get('style') ?? '').toLowerCase().replace(/\s+/gu, '')
  if (style.includes('display:none') || style.includes('visibility:hidden')) return true
  return false
}

function isFileInput(attributes) {
  return (attributes.get('type') ?? '').toLowerCase() === 'file'
}

function isEditableField(role, attributes) {
  if (EDITABLE_ROLES.has(role)) return true
  if ((attributes.get('contenteditable') ?? '').toLowerCase() === 'true') return true
  return ['text', 'search', 'password', 'email', 'tel', 'number', 'url', 'textarea'].includes((attributes.get('type') ?? '').toLowerCase())
}

function isCredentialField(role, name, attributes) {
  if (!isEditableField(role, attributes)) return false
  const haystack = [
    role,
    name,
    attributes.get('type'),
    attributes.get('autocomplete'),
    attributes.get('name'),
    attributes.get('id'),
    attributes.get('placeholder'),
    attributes.get('aria-label'),
    attributes.get('title'),
  ].filter(Boolean).join(' ')
  return CREDENTIAL_PATTERN.test(haystack)
}

function isStrongSecretText(value) {
  return value !== undefined && value !== null && STRONG_SECRET_PATTERN.test(String(value))
}

export async function captureSnapshot(cdp, session, { signal, now = Date.now(), store = true, strict = false, includeUrlDetails = false, snapshotDiff = {}, reduce = true, delta = {} } = {}) {
  throwIfAborted(signal)
  const cdpSessionId = session.cdpSessionId
  const [axTree] = await Promise.all([
    cdp.send('Accessibility.getFullAXTree', {}, cdpSessionId, signal),
  ])
  throwIfAborted(signal)
  const rawNodes = axTree?.nodes ?? []
  // ⚑ 降载跑在**逐节点 describeNode/getBoxModel 之前**，省的就是这些往返。sweep 只读 AX 树、
  //   一条 CDP 都不发；投影不出来时返回 swept=null ⇒ 下方原样走接手态线性过滤（既有各杆分母不动）。
  // `reduce:false` = 维护者侧的一键回退（配置项 snapshotReduction）。关掉时**逐字走接手态路径**，
  // 且 reduction 如实报 disabled-by-config，不冒充"投影不出来"。
  const { swept, stats: reduction } = reduce
    ? sweepAXTree(rawNodes, {
      skipRoles: SKIP_ROLES,
      sensitiveText: value => STRONG_SECRET_PATTERN.test(String(value)),
    })
    : { swept: null, stats: disabledReductionStats(rawNodes) }
  const unprojected = rawNodes
    .filter(node => !node.ignored && node.backendDOMNodeId !== undefined && !SKIP_ROLES.has(node.role?.value))
    .map(ax => ({ ax }))
  const eligible = swept ?? unprojected
  const candidates = eligible.slice(0, MAX_SNAPSHOT_CANDIDATES)
  // 可观测性分母：投影前后都记一个数，别把"降载少了 30 个"和"页面本来就 30 个"混成一谈。
  const eligibleLength = eligible.length
  const rawEligibleLength = swept ? reduction.eligibleBefore : unprojected.length

  const nodes = []
  const nodeMap = new Map()
  // ⚑ 稳定身份作用域：documentKey = 主帧 id + 文档装载 id（loaderId）。
  //   实测：SPA pushState/hash 换路由不动 loaderId（同文档 ⇒ 号连续）；真导航换 loaderId（新文档 ⇒ 新命名空间）。
  //   回退态（stableNodeIds:false）逐字保持接手态形状（只 mainFrameId）——"false = 回到改前"不许掺新语义。
  const stableIdsEnabled = snapshotDiff.stableNodeIds !== false
  const documentKey = stableIdsEnabled
    ? ([session.mainFrameId, session.mainLoaderId].filter(value => value !== undefined && value !== null).join(':') || null)
    : (session.mainFrameId === undefined ? null : String(session.mainFrameId))
  let identityResetThisTick = false
  let characters = 0
  const truncation = {
    reason: null,
    limits: { candidates: MAX_SNAPSHOT_CANDIDATES, nodes: MAX_SNAPSHOT_NODES, characters: MAX_SNAPSHOT_CHARS },
    candidatesTotal: eligibleLength,
    considered: candidates.length,
    preSweepTotal: rawEligibleLength,
    dropped: {
      hidden: 0,
      geometry: 0,
      candidateWindow: Math.max(0, eligibleLength - candidates.length),
      nodeCap: 0,
      charCap: 0,
      prunedBySweep: 0,
      // 不可寻址（bnd 非整数 / 同拍重复认领同一 bnd）：这样的节点即使进了画面也是死句柄，
      // 稳定身份换代后一律挡在门外并**记账**（不许静默）。
      unaddressable: 0,
    },
  }
  let truncated = truncation.dropped.candidateWindow > 0
  if (truncated) truncation.reason = 'candidates'

  const describeAttributes = async (backendNodeId) => {
    const description = await cdp.send('DOM.describeNode', { backendNodeId, depth: 0 }, cdpSessionId, signal)
    return attributesOf(description)
  }

  for (const candidate of candidates) {
    if (nodes.length >= MAX_SNAPSHOT_NODES) {
      truncated = true
      // 已有原因优先保留（'candidates' 比 'nodes' 更早触发，也更接近"这页根本放不下"）。
      truncation.reason = truncation.reason ?? 'nodes'
      truncation.dropped.nodeCap = candidates.length - nodes.length
      break
    }
    throwIfAborted(signal)
    const ax = candidate.ax
    // ── 规则3 pruneEmptyDisabledElements 的**确认点**（标记在 sweep 里打，这里才判删留）──
    // 理由：一个"禁用 + 无名 + 叶子"的节点，DOM 属性可能写着 type=password / type=file。
    // 那种节点必须像接手态一样以 <redacted>/blocked 留在画面里，不能被"降载"静默抹掉。
    if (candidate.pruneEmptyDisabled === true) {
      let pruneAttributes
      try {
        pruneAttributes = await describeAttributes(ax.backendDOMNodeId)
      } catch (error) {
        throwIfAborted(signal)
        if (strict) throw error
        // 属性拿不到 ⇒ 判不了是不是凭据面 ⇒ **不删**（fail-closed：宁可留一个噪音节点）。
        pruneAttributes = null
      }
      if (pruneAttributes !== undefined && pruneAttributes !== null) {
        const sensitive = isFileInput(pruneAttributes)
          || isCredentialField(textOf(ax.role?.value, 64) ?? 'generic', ax.name?.value, pruneAttributes)
          || isStrongSecretText(ax.name?.value)
          || isStrongSecretText(ax.value?.value)
        // F-12（审查）· aria-disabled 在 Web 语义里是**建议态**：实测 `<a href aria-disabled="true">`
        // 与 `<div role=button aria-disabled>` 的点击监听照样触发（macOS AX 的 isEnabled=false 才是
        // 真不可交互，两个世界的"禁用"不可比）。只有 DOM 上**真有原生 disabled** 的空叶才是死句柄。
        // 判不出（属性里没有 disabled）⇒ 救回（fail-closed 的保守方向 = 留在画面）。
        const advisoryClickable
          = pruneAttributes.has('href')
          || (pruneAttributes.has('aria-disabled') && !pruneAttributes.has('disabled'))
        if (sensitive) {
          reduction.rescuedEmptyDisabled += 1
        } else if (advisoryClickable) {
          reduction.rescuedEmptyDisabled += 1
        } else if (isHidden(pruneAttributes)) {
          // 接手态本来就会把它当隐藏元素丢掉 ⇒ 记 hidden，不算降载的功（不抢别人的账）。
          truncation.dropped.hidden += 1
          reduction.removedEmptyDisabled += 1
          continue
        } else {
          truncation.dropped.prunedBySweep += 1
          reduction.removedEmptyDisabled += 1
          continue
        }
      }
    }
    // ── 规则8 mergeTextOnlySiblings 的**确认点**：并进来的每一段都得单独核一次隐藏 ──
    // 否则"页面上看不见的字"会被合并动作搬进可见快照（那是安全退化，不是省 token）。
    // F-05/F-04（审查）· 旧核法只对 `isHidden(attributes)`——而真 Chromium 里 StaticText 的
    // backendDOMNodeId 指向 #text，`DOM.describeNode` 回来 **attributes:null/[]**（审查探针②实测），
    // isHidden 对着空 Map 永远返回 false ⇒ 这道检查在真实页面上**空转**：`font-size:0` 的注入文案
    // 就这样并入可见行，且 dropped 全 0（提示注入向量）。修法（任务 §C-11）：属性拿不回来
    // （null/[]/异常）的成员**保守视为不可并入** ⇒ 整段不并；被吸收的成员放回候选队列各自走
    // 线性过滤（与 0.2.13 逐字同形状，隐藏/0 面积自然进 dropped），并把否决段数如实记进
    // reduction.unmergedTextRuns —— 过滤必须可见，不许静默。
    const members = Array.isArray(ax.dshMergedMembers) ? ax.dshMergedMembers : null
    let mergedName
    if (members !== null && members.length > 1) {
      let vetoed = false
      try {
        for (const member of members) {
          const memberAttributes = await describeAttributes(member.backendNodeId)
          // 空 Map（#text 无属性）= 无从证明可见 ⇒ 不可并。
          if (memberAttributes === null || memberAttributes === undefined || memberAttributes.size === 0) { vetoed = true; break }
          if (isHidden(memberAttributes)) { vetoed = true; break }
        }
      } catch (error) {
        throwIfAborted(signal)
        if (strict) throw error
        vetoed = true // 属性核不动 ⇒ 整段不并（保守方向，与接手态 fail-closed 同族）
      }
      if (vetoed) {
        reduction.unmergedTextRuns += 1
        const at = candidates.indexOf(candidate)
        const restored = members.slice(1).map(member => ({
          ax: {
            role: { value: member.role ?? 'StaticText' },
            name: { value: member.text },
            backendDOMNodeId: member.backendNodeId,
          },
        }))
        if (at >= 0) candidates.splice(at + 1, 0, ...restored)
        // carrier 退回自己的原始文本（sweep 把整段拼进了它的 name）；隐藏与 0 面积由主路径逐节点自己判。
        ax.name = { value: members[0].text }
        ax.dshMergedMembers = undefined
      } else {
        mergedName = members.map(member => member.text).join(' ')
      }
    }
    let description
    let box
    try {
      ;[description, box] = await Promise.all([
        cdp.send('DOM.describeNode', { backendNodeId: ax.backendDOMNodeId, depth: 0 }, cdpSessionId, signal),
        cdp.send('DOM.getBoxModel', { backendNodeId: ax.backendDOMNodeId }, cdpSessionId, signal),
      ])
    } catch (error) {
      throwIfAborted(signal)
      if (strict) throw error
      truncation.dropped.geometry += 1
      continue
    }
    const attributes = attributesOf(description)
    if (isHidden(attributes)) {
      truncation.dropped.hidden += 1
      continue
    }
    let point
    try {
      point = pointFromBoxModel(box?.model)
    } catch (error) {
      throwIfAborted(signal)
      if (strict) fail(ERROR_CODES.NODE_NOT_FOUND, 'Visible node has no usable bounding box')
      truncation.dropped.geometry += 1
      continue
    }
    if (point.width <= 0 || point.height <= 0) {
      truncation.dropped.geometry += 1
      continue
    }
    const role = textOf(ax.role?.value, 64) ?? 'generic'
    const rawName = mergedName === undefined ? textOf(ax.name?.value) : textOf(mergedName)
    const blocked = isFileInput(attributes)
    const fullName = mergedName !== undefined ? mergedName : (ax.name?.value === undefined ? undefined : String(ax.name.value))
    const fullValue = ax.value?.value === undefined ? undefined : String(ax.value.value)
    // ⚑ 合并后的整串文本走的是**同一个**凭据判定：合并只会让脱敏更严（一整段变一个 <redacted>），
    //   绝不会把原来会被抹掉的字放进快照 —— 方向安全，已在 docs/SWIFT-PORT §5 登记这条后果。
    const credential = blocked || isCredentialField(role, fullName, attributes) || isStrongSecretText(fullName) || isStrongSecretText(fullValue)
    const rawValue = credential ? undefined : textOf(ax.value?.value)
    const name = credential ? '<redacted>' : rawName
    const value = credential ? undefined : rawValue
    const addedCharacters = (name?.length ?? 0) + (value?.length ?? 0)
    if (characters + addedCharacters > MAX_SNAPSHOT_CHARS) {
      truncated = true
      truncation.reason = truncation.reason ?? 'characters'
      truncation.dropped.charCap = candidates.length - nodes.length
      break
    }
    characters += addedCharacters
    // ── 身份换代（SYNC-ID-20261214）────────────────────────────────
    // 接手态：`const nodeId = \`n${nodes.length + 1}\`` —— 槽位号，插一个全体位移。
    // 下面两道闸**只在稳定身份开启时生效**：`stableNodeIds:false` 的回退态必须逐字保持接手态画面
    // （bnd 非整数/同拍重复认领在 0.2.14 本来就带着死句柄进画面——那是既有行为，本件只钉新链路，不偷改旧链路）。
    if (stableIdsEnabled && !Number.isInteger(ax.backendDOMNodeId)) {
      // bnd 非整数（null/字符串）= 动作路径必挂的死句柄 ⇒ 挡在画面外并记账（不许静默）。
      truncation.dropped.unaddressable += 1
      continue
    }
    const identity = stableNodeId(session, ax.backendDOMNodeId, documentKey, { enabled: stableIdsEnabled })
    if (identity.reset) identityResetThisTick = true
    const nodeId = identity.id ?? `n${nodes.length + 1}`
    if (stableIdsEnabled && nodeMap.has(nodeId)) {
      // 同拍两节点认领同一 bnd ⇒ 真实 Chromium 不该出现；出现即退化载荷，后者出局（保先出现的主语义节点）。
      truncation.dropped.unaddressable += 1
      continue
    }
    const publicNode = {
      nodeId,
      role,
      ...(name ? { name } : {}),
      ...(value ? { value } : {}),
      bounds: {
        x: Math.round(point.x * 100) / 100,
        y: Math.round(point.y * 100) / 100,
        width: Math.round(point.width * 100) / 100,
        height: Math.round(point.height * 100) / 100,
      },
      credential,
      blocked,
    }
    nodes.push(publicNode)
    nodeMap.set(nodeId, {
      backendNodeId: ax.backendDOMNodeId,
      role,
      name,
      credential,
      blocked,
      bounds: publicNode.bounds,
    })
  }

  throwIfAborted(signal)
  const snapshotId = randomUUID()
  // ⚑ 差分行必须在**本拍定稿之后**算，且基线只认同一次会话同一次附着（generation）的上一拍。
  //    key 用 backendDOMNodeId（跨拍稳定的元素身份），不用本拍的 n<序号>（那是位置身份，
  //    插一个节点就全体位移，拿它当键会把"改一处"渲染成"改一片"）。
  const rendered = renderSnapshot(nodes.map(node => ({ ...node, key: nodeMap.get(node.nodeId)?.backendNodeId })))
  const fullNodes = nodes
  // ⚑ 表整表重开这一拍：号会漂（旧元素的号可能给到新元素），差分行立刻变成"号对了元素错了"。
  //   弃用基线、当没有基线 ⇒ 交全量（漂一次 = 全量一拍，绝不交带漂移号的差分）。
  const baselineForDiff = identityResetThisTick ? undefined : session.snapshotRender
  let difference = differenceLines(baselineForDiff, rendered, {
    currentGeneration: session.generation,
    currentDocumentKey: documentKey,
    stableNodeIds: stableIdsEnabled,
    // 基线若不是"当前这张快照"（被别的路径换掉/失效过），弃用它、当没有基线。
    currentSnapshotId: session.snapshot?.snapshotId,
    ...snapshotDiff,
  })
  let deliveredNodes = fullNodes
  // ───────── 差量闸 / 差量闸 · 渲染字节双闸 + 差分化交付（默认关，先影子） ─────────
  // 'count'（默认）⇒ 这一整段不进，交付形状与基线逐字相同；
  // 'shadow'      ⇒ 只算账（bytes / shadow），判决仍归条数闸；
  // 'byte'        ⇒ 判决换成字节双闸，通过且 delta.enabled 时只交投影后的载荷。
  const gateMode = snapshotDiff.gateMode === 'byte' || snapshotDiff.gateMode === 'shadow'
    ? snapshotDiff.gateMode : 'count'
  // 有基线可比（含"被条数闸打回"那一档）才记字节账；no-base / 换文档 / 关掉差分行时无从算起。
  if (gateMode !== 'count' && ['changed', 'unchanged', 'budget-exceeded'].includes(difference.reason)) {
    const projected = projectDeltaNodes(fullNodes, difference)
    const bytes = measureDeltaBytes(fullNodes, projected, difference.lines)
    const verdict = byteGateVerdict(bytes, snapshotDiff)
    difference = {
      ...difference,
      bytes: { full: bytes.full, diff: bytes.diff, saved: bytes.saved, ratioMilli: bytes.ratioMilli },
      gate: verdict.gate,
    }
    if (gateMode === 'shadow') {
      // 影子：记账不改判（参照件 would_save_ms 只进账不进返回路径的同一招）。
      difference = {
        ...difference,
        shadow: { mode: 'shadow', wouldDeliver: verdict.available, wouldReason: verdict.reason },
      }
    } else if (!verdict.available) {
      // 字节闸判不划算 ⇒ 交全量、不交残片；字节账留下（它就是要给 OP-03 看的数）。
      difference = {
        ...difference, available: false, reason: verdict.reason,
        lines: [], added: [], removed: [], updated: [],
        addedCount: 0, removedCount: 0, updatedCount: 0,
      }
    } else if (delta.enabled === true) {
      // ★ 兑现收益的那一步：模型侧只收"骨架 + 差分行 + 基线号"，全量节点只留在宿主侧。
      //   'byte' 模式以字节双闸为准 ⇒ 条数闸先前打回的（budget-exceeded）在这一刻被恢复成交付。
      difference = {
        ...difference,
        available: true,
        reason: difference.reason === 'unchanged' ? 'unchanged' : 'changed',
        delivered: true,
      }
      deliveredNodes = projected
    }
  }
  // F-08（任务 §E-16）· README 承诺的"false restores 0.2.13 byte for byte"要**真不发**才算数：
  // snapshotReduction:false 且 differenceLines:false 时，reduction/truncation/difference 三键
  // 一并缺席（tools 侧 optional 允许缺省）。只关一边时另一边仍在产出真实的账，三键照发。
  // 审查 §⑤ 实测的 +735 B"关而仍发"在这条形同虚设的开关组合上不复发。
  const emitObservability = !(reduce === false && snapshotDiff.disabled === true)
  const snapshot = {
    snapshotId,
    sessionId: session.sessionId,
    targetId: session.targetId,
    generation: session.generation,
    revision: session.revision,
    fence: session.fence,
    origin: session.status.origin,
    url: includeUrlDetails ? session.status.url : redactUrl(session.status.url),
    title: session.status.title,
    nodes: deliveredNodes,
    truncated,
    ...(emitObservability ? { truncation, reduction, difference } : {}),
    createdAt: now,
    expiresAt: now + SNAPSHOT_TTL_MS,
  }
  if (store) {
    // ⚑ 宿主侧**永远存全量**：nodeId 是动作句柄，差分化只作用于"发给模型的那一份"。
    //   基线同样存全量的渲染结果 ⇒ 下一拍与"上一拍的全树"比，而不是与一份投影比
    //   （否则连续 delta 会把误差逐拍累积成错位结构，那正是参照件 M-404 要防的事）。
    session.snapshot = { ...snapshot, nodes: fullNodes, nodeMap }
    session.snapshotRender = { ...rendered, snapshotId, generation: session.generation, documentKey }
    session.snapshotCounter += 1
  }
  return snapshot
}

function credentialFailure(error) {
  if (error instanceof HostError && error.code === ERROR_CODES.CANCELLED) throw error
  throw new HostError(
    ERROR_CODES.CREDENTIAL_VISIBLE,
    'Screenshot blocked because sensitive fields could not be ruled out',
    { cause: error },
  )
}

async function scanFrame(cdp, cdpSessionId, signal) {
  const axTree = await cdp.send('Accessibility.getFullAXTree', {}, cdpSessionId, signal)
  if (!axTree || !Array.isArray(axTree.nodes)) {
    fail(ERROR_CODES.CREDENTIAL_VISIBLE, 'Screenshot blocked because the accessibility scan was incomplete')
  }
  for (const ax of axTree.nodes) {
    throwIfAborted(signal)
    if (ax?.ignored || SKIP_ROLES.has(ax?.role?.value)) continue
    const role = String(ax?.role?.value ?? '')
    const name = ax?.name?.value === undefined ? '' : String(ax.name.value)
    const value = ax?.value?.value === undefined ? '' : String(ax.value.value)
    const editable = EDITABLE_ROLES.has(role)
    const strongSecret = isStrongSecretText(name) || isStrongSecretText(value)
    const inspectDom = editable || role === 'button' || strongSecret
    if (!inspectDom) continue
    if (ax?.backendDOMNodeId === undefined) {
      if ((editable && CREDENTIAL_PATTERN.test(`${role} ${name}`)) || strongSecret) {
        fail(ERROR_CODES.CREDENTIAL_VISIBLE, 'Screenshot blocked because a sensitive field could not be inspected')
      }
      continue
    }
    const description = await cdp.send('DOM.describeNode', { backendNodeId: ax.backendDOMNodeId, depth: 0 }, cdpSessionId, signal)
    if (!description?.node || !Array.isArray(description.node.attributes)) {
      if (editable || strongSecret || /file|upload|choose/iu.test(name)) {
        fail(ERROR_CODES.CREDENTIAL_VISIBLE, 'Screenshot blocked because a field could not be inspected')
      }
      continue
    }
    const attributes = attributesOf(description)
    if (isHidden(attributes)) continue
    const sensitive = isFileInput(attributes)
      || isCredentialField(role, name, attributes)
      || isStrongSecretText(name)
      || isStrongSecretText(value)
    if (!sensitive) continue
    const box = await cdp.send('DOM.getBoxModel', { backendNodeId: ax.backendDOMNodeId }, cdpSessionId, signal)
    const point = pointFromBoxModel(box?.model)
    if (point.width > 0 && point.height > 0) {
      fail(ERROR_CODES.CREDENTIAL_VISIBLE, 'Screenshot blocked because the visible page contains credential, payment, or file fields')
    }
  }
}

export async function assertNoVisibleCredentials(cdp, session, { signal } = {}) {
  const revision = session.revision
  const fence = session.fence
  const generation = session.generation
  const targetId = session.targetId
  const url = session.status.url
  const childSessionIds = [...session.childCdpSessions]
  try {
    throwIfAborted(signal)
    await scanFrame(cdp, session.cdpSessionId, signal)
    for (const childSessionId of childSessionIds) {
      const targetType = session.childTargetTypes?.get(childSessionId)
      if (targetType && targetType !== 'page' && targetType !== 'iframe') continue
      await scanFrame(cdp, childSessionId, signal)
    }
    throwIfAborted(signal)
    if (session.revision !== revision
      || session.fence !== fence
      || session.generation !== generation
      || session.targetId !== targetId
      || session.status.url !== url
      || session.childCdpSessions.size !== childSessionIds.length
      || childSessionIds.some(childSessionId => !session.childCdpSessions.has(childSessionId))) {
      fail(ERROR_CODES.CREDENTIAL_VISIBLE, 'Screenshot blocked because the page changed during the sensitive-field scan')
    }
  } catch (error) {
    credentialFailure(error)
  }
}

export function publicSnapshot(snapshot) {
  if (!snapshot) return undefined
  const { nodeMap: _nodeMap, ...publicValue } = snapshot
  return publicValue
}

export function requireSnapshot(session, args, now = Date.now()) {
  const snapshot = session.snapshot
  if (!snapshot) fail(ERROR_CODES.STALE_SNAPSHOT, 'No snapshot exists for this session')
  if (args?.snapshotId !== snapshot.snapshotId
    || args?.revision !== snapshot.revision
    || args?.fence !== snapshot.fence
    || args?.sessionId !== snapshot.sessionId
    || args?.targetId !== snapshot.targetId
    || args?.generation !== snapshot.generation) {
    fail(ERROR_CODES.STALE_SNAPSHOT, 'Snapshot identity, revision, fence, target, or generation is stale')
  }
  if (snapshot.sessionId !== session.sessionId
    || snapshot.targetId !== session.targetId
    || snapshot.generation !== session.generation) {
    fail(ERROR_CODES.STALE_SNAPSHOT, 'Snapshot belongs to an older Session target or generation')
  }
  if (snapshot.expiresAt <= now) fail(ERROR_CODES.STALE_SNAPSHOT, 'Snapshot has expired')
  return snapshot
}

export function requireSnapshotNode(snapshot, nodeId) {
  const node = snapshot.nodeMap.get(nodeId)
  if (!node) throw new HostError(ERROR_CODES.NODE_NOT_FOUND, `Snapshot node not found: ${nodeId}`)
  return node
}
