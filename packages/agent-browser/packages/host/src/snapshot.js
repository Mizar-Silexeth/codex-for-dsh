import { randomUUID } from 'node:crypto'
import { ERROR_CODES, HostError, fail, throwIfAborted } from './errors.js'
import { pointFromBoxModel } from './input.js'
import { MAX_SNAPSHOT_CANDIDATES, MAX_SNAPSHOT_CHARS, MAX_SNAPSHOT_NODES, SNAPSHOT_TTL_MS, redactUrl } from './protocol.js'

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

export async function captureSnapshot(cdp, session, { signal, now = Date.now(), store = true, strict = false, includeUrlDetails = false } = {}) {
  throwIfAborted(signal)
  const cdpSessionId = session.cdpSessionId
  const [axTree] = await Promise.all([
    cdp.send('Accessibility.getFullAXTree', {}, cdpSessionId, signal),
  ])
  throwIfAborted(signal)
  const eligible = (axTree?.nodes ?? [])
    .filter(node => !node.ignored && node.backendDOMNodeId !== undefined && !SKIP_ROLES.has(node.role?.value))
  const candidates = eligible.slice(0, MAX_SNAPSHOT_CANDIDATES)

  const nodes = []
  const nodeMap = new Map()
  let characters = 0
  let truncated = eligible.length > candidates.length
  for (const ax of candidates) {
    if (nodes.length >= MAX_SNAPSHOT_NODES) {
      truncated = true
      break
    }
    throwIfAborted(signal)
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
      continue
    }
    const attributes = attributesOf(description)
    if (isHidden(attributes)) continue
    let point
    try {
      point = pointFromBoxModel(box?.model)
    } catch (error) {
      throwIfAborted(signal)
      if (strict) fail(ERROR_CODES.NODE_NOT_FOUND, 'Visible node has no usable bounding box')
      continue
    }
    if (point.width <= 0 || point.height <= 0) continue
    const role = textOf(ax.role?.value, 64) ?? 'generic'
    const rawName = textOf(ax.name?.value)
    const blocked = isFileInput(attributes)
    const fullName = ax.name?.value === undefined ? undefined : String(ax.name.value)
    const fullValue = ax.value?.value === undefined ? undefined : String(ax.value.value)
    const credential = blocked || isCredentialField(role, fullName, attributes) || isStrongSecretText(fullName) || isStrongSecretText(fullValue)
    const rawValue = credential ? undefined : textOf(ax.value?.value)
    const name = credential ? '<redacted>' : rawName
    const value = credential ? undefined : rawValue
    const addedCharacters = (name?.length ?? 0) + (value?.length ?? 0)
    if (characters + addedCharacters > MAX_SNAPSHOT_CHARS) {
      truncated = true
      break
    }
    characters += addedCharacters
    const nodeId = `n${nodes.length + 1}`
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
    nodes,
    truncated,
    createdAt: now,
    expiresAt: now + SNAPSHOT_TTL_MS,
  }
  if (store) {
    session.snapshot = { ...snapshot, nodeMap }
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
