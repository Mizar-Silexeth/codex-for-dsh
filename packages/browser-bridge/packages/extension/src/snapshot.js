import { BridgeError } from './errors.js'
import { LIMITS } from './constants.js'
import { assertSafeInteger, assertString, clamp, escapeXml, isPlainObject, normalizeText, randomId } from './util.js'

const CREDENTIAL_PATTERN = /(password|passwd|passphrase|otp|one[- ]?time|token|secret|credential|username|user[- ]?name|email|e[- ]?mail|phone|mobile|sms|login)/i
const EDITABLE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])

export function isCredentialNode(node) {
  if (!node || typeof node !== 'object') return false
  const attributes = isPlainObject(node.attributes) ? node.attributes : {}
  const type = String(attributes.type || node.type || '').toLowerCase()
  if (type === 'password' || type === 'hidden') return true
  const autocomplete = String(attributes.autocomplete || '').toLowerCase()
  if (autocomplete && autocomplete !== 'off' && CREDENTIAL_PATTERN.test(autocomplete)) return true
  const haystack = [
    node.name,
    node.role,
    attributes.name,
    attributes.id,
    attributes.placeholder,
    attributes['aria-label'],
    attributes.label,
  ].filter(Boolean).join(' ')
  return CREDENTIAL_PATTERN.test(haystack)
}

export function sanitizeSnapshotNode(input, index = 0) {
  if (!isPlainObject(input)) throw new BridgeError('INVALID_MESSAGE', 'Snapshot node must be an object')
  const nodeId = assertString(input.nodeId || `node-${index + 1}`, 'snapshot.nodeId', { max: 256 })
  const credential = isCredentialNode(input)
  const role = typeof input.role === 'string' ? normalizeText(input.role, 80) : undefined
  const name = credential ? undefined : normalizeText(input.name, 160)
  const value = credential ? undefined : EDITABLE_ROLES.has(role) ? undefined : normalizeText(input.value, 160)
  const attributes = {}
  if (isPlainObject(input.attributes)) {
    for (const [key, raw] of Object.entries(input.attributes)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue
      if (credential && /value|type|name|id|placeholder|aria-label|label|autocomplete/i.test(key)) continue
      if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
        const normalized = normalizeText(String(raw), 160)
        if (normalized) attributes[key] = normalized
      }
    }
  }
  let bounds
  if (isPlainObject(input.bounds)) {
    const x = Number(input.bounds.x)
    const y = Number(input.bounds.y)
    const width = Number(input.bounds.width)
    const height = Number(input.bounds.height)
    if ([x, y, width, height].every(Number.isFinite) && width >= 0 && height >= 0) {
      bounds = { x, y, width, height }
    }
  }
  return {
    nodeId,
    ...(role ? { role } : {}),
    ...(name ? { name } : {}),
    ...(value ? { value } : {}),
    ...(Object.keys(attributes).length ? { attributes } : {}),
    ...(bounds ? { bounds } : {}),
    frameId: typeof input.frameId === 'string' ? input.frameId : '0',
    credential,
  }
}

export function sanitizeSnapshotNodes(inputs, limits = LIMITS) {
  if (!Array.isArray(inputs)) throw new BridgeError('INVALID_MESSAGE', 'Snapshot nodes must be an array')
  const nodes = []
  let chars = 0
  for (let index = 0; index < inputs.length && nodes.length < limits.maxSnapshotNodes; index += 1) {
    const node = sanitizeSnapshotNode(inputs[index], index)
    chars += (node.name?.length || 0) + (node.value?.length || 0) + node.nodeId.length + 32
    if (chars > limits.maxSnapshotChars) break
    nodes.push(node)
  }
  return { nodes, truncated: nodes.length < inputs.length }
}

export function renderVisibleDom(nodes, limits = LIMITS) {
  if (!Array.isArray(nodes)) throw new BridgeError('INVALID_MESSAGE', 'nodes must be an array')
  const lines = []
  let chars = 0
  for (let index = 0; index < nodes.length && lines.length < limits.maxSnapshotNodes; index += 1) {
    const node = nodes[index]
    const attrs = [`node_id="${escapeXml(node.nodeId)}"`]
    if (node.role) attrs.push(`role="${escapeXml(node.role)}"`)
    if (node.name) attrs.push(`aria-label="${escapeXml(node.name)}"`)
    if (node.credential) attrs.push('credential="true"')
    if (node.attributes?.disabled === 'true') attrs.push('disabled="true"')
    if (node.attributes?.checked === 'true') attrs.push('checked="true"')
    const line = node.name && !node.credential
      ? `<${node.role || 'generic'} ${attrs.join(' ')}>${escapeXml(node.name)}</${node.role || 'generic'}>`
      : `<${node.role || 'generic'} ${attrs.join(' ')} />`
    if (chars + line.length > limits.maxSnapshotChars) break
    lines.push(line)
    chars += line.length + 1
  }
  return { text: lines.join('\n'), truncated: lines.length < nodes.length }
}

export function createPageSnapshot({ lease, origin, documentKey, loaderId = '', frameId = '0', nodes, revision = 1, now = Date.now(), ttlMs = LIMITS.snapshotTtlMs, limits = LIMITS }) {
  if (!lease || typeof lease !== 'object') throw new BridgeError('LEASE_REQUIRED', 'An active lease is required')
  const sanitized = sanitizeSnapshotNodes(nodes, limits)
  return {
    snapshotId: randomId('snapshot'),
    leaseId: lease.leaseId,
    fence: lease.fence,
    documentKey: assertString(documentKey, 'documentKey'),
    frameId: String(frameId),
    loaderId: String(loaderId || ''),
    origin,
    revision: assertSafeInteger(revision, 'revision', { min: 1 }),
    nodes: sanitized.nodes,
    truncated: sanitized.truncated,
    createdAt: now,
    expiresAt: now + ttlMs,
  }
}

export function isSnapshotActive(snapshot, now = Date.now()) {
  return Boolean(snapshot && Number.isFinite(snapshot.expiresAt) && snapshot.expiresAt > now)
}

export function assertSnapshot(snapshot, command, now = Date.now()) {
  if (!snapshot) throw new BridgeError('SNAPSHOT_EXPIRED', 'Snapshot was not found')
  if (snapshot.snapshotId !== command.snapshotId) throw new BridgeError('SNAPSHOT_EXPIRED', 'Snapshot id does not match')
  if (snapshot.leaseId !== command.leaseId || snapshot.fence !== command.fence) {
    throw new BridgeError('SNAPSHOT_EXPIRED', 'Snapshot belongs to an older lease generation')
  }
  if (!isSnapshotActive(snapshot, now)) throw new BridgeError('SNAPSHOT_EXPIRED', 'Snapshot has expired')
  return snapshot
}

export function findSnapshotNode(snapshot, nodeId) {
  assertSnapshot(snapshot, { snapshotId: snapshot?.snapshotId, leaseId: snapshot?.leaseId, fence: snapshot?.fence })
  const node = snapshot.nodes.find(candidate => candidate.nodeId === nodeId)
  if (!node) throw new BridgeError('SNAPSHOT_EXPIRED', 'Snapshot node was not found')
  return node
}

export function snapshotSummary(snapshot) {
  const rendered = renderVisibleDom(snapshot.nodes)
  return {
    snapshotId: snapshot.snapshotId,
    leaseId: snapshot.leaseId,
    fence: snapshot.fence,
    documentKey: snapshot.documentKey,
    frameId: snapshot.frameId,
    loaderId: snapshot.loaderId,
    origin: snapshot.origin,
    revision: snapshot.revision,
    nodes: snapshot.nodes,
    text: rendered.text,
    truncated: snapshot.truncated || rendered.truncated,
    createdAt: snapshot.createdAt,
    expiresAt: snapshot.expiresAt,
  }
}

export function clampBounds(bounds, viewport) {
  if (!bounds || !viewport) return bounds
  return {
    x: clamp(bounds.x, 0, Math.max(0, viewport.width - 1)),
    y: clamp(bounds.y, 0, Math.max(0, viewport.height - 1)),
    width: clamp(bounds.width, 0, viewport.width),
    height: clamp(bounds.height, 0, viewport.height),
  }
}
