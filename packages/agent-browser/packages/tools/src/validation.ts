import { createHash } from 'node:crypto'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { AGENT_BROWSER_ERROR_CODES, AgentBrowserError } from './errors.js'
import type {
  AgentBrowserActionResult,
  AgentBrowserAssetRef,
  AgentBrowserNode,
  AgentBrowserScreenshot,
  AgentBrowserSnapshot,
  AgentBrowserStatus,
  AgentBrowserTakeoverResult,
} from './host-contract.js'

export const MAX_ASSET_BYTES = 32 * 1024 * 1024
export const MAX_SNAPSHOT_NODES = 200
export const MAX_SNAPSHOT_CHARS = 20_000

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function exactKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isRecord(value)) throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'Expected an object')
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `Unknown field: ${key}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `Missing field: ${key}`)
  }
  return value
}

export function stringValue(value: unknown, field: string, maxLength = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `${field} must be a non-empty string of at most ${maxLength} characters`)
  }
  return value
}

export function optionalString(value: unknown, field: string, maxLength = 4096): string | undefined {
  return value === undefined ? undefined : stringValue(value, field, maxLength)
}

export function titleValue(value: unknown, field = 'title'): string {
  if (typeof value !== 'string' || value.length > 4096) {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `${field} must be a string of at most 4096 characters`)
  }
  return value
}

export function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `${field} must be a boolean`)
  return value
}

export function integerValue(value: unknown, field: string, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `${field} must be an integer from ${minimum} through ${maximum}`)
  }
  return value
}

export function parseHttpUrl(value: unknown): { url: string; origin: string } {
  const raw = stringValue(value, 'url', 8192)
  if (raw.trim() !== raw || Array.from(raw).some(character => character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f)) {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.DENIED, 'url must not contain whitespace or control characters')
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch (error) {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.DENIED, 'url must be a valid HTTP(S) URL', { cause: error })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.DENIED, 'Only HTTP(S) navigation is allowed')
  }
  if (parsed.username || parsed.password) {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.DENIED, 'url must not contain credentials')
  }
  return { url: parsed.href, origin: parsed.origin }
}

export function sanitizeAssetName(value: string | undefined, mime: ImageMediaType): string {
  const extension = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png'
  const leaf = Array.from(value ?? '').join('').split(/[\\/]/u).pop() ?? ''
  const cleaned = Array.from(leaf)
    .map(character => /[A-Za-z0-9._ -]/u.test(character) ? character : '-')
    .join('')
    .replace(/\.\./gu, '.')
    .trim()
    .slice(0, 120)
  const stem = cleaned.replace(/\.[A-Za-z0-9]{1,8}$/u, '') || 'agent-browser'
  return `${stem}.${extension}`
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'Value is not JSON serializable')
    return encoded
  }
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

export function hashAction(method: string, data: unknown): string {
  return `sha256:${createHash('sha256').update(stableStringify({ method, data }), 'utf8').digest('hex')}`
}

/** Must stay byte-for-byte compatible with Host navigationActionHash. */
export function navigationApprovalHash(sessionId: string, origin: string): string {
  return `sha256:${createHash('sha256')
    .update('agent-browser.navigate\0', 'utf8')
    .update(sessionId, 'utf8')
    .update('\0', 'utf8')
    .update(origin, 'utf8')
    .digest('hex')}`
}

export function validateStatus(value: unknown): AgentBrowserStatus {
  const status = exactKeys(value, ['sessionId', 'url', 'title', 'ready', 'revision', 'fence'], ['origin', 'control', 'generation', 'targetId'])
  const origin = optionalString(status.origin, 'origin', 2048)
  const control = status.control === undefined ? undefined : status.control
  if (control !== undefined && control !== 'agent' && control !== 'user') {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'status.control must be agent or user')
  }
  const generation = status.generation === undefined ? undefined : integerValue(status.generation, 'generation')
  const targetId = status.targetId === undefined ? undefined : status.targetId === null ? null : stringValue(status.targetId, 'targetId', 1024)
  return {
    sessionId: stringValue(status.sessionId, 'sessionId', 1024),
    url: stringValue(status.url, 'url', 8192),
    title: titleValue(status.title),
    ready: booleanValue(status.ready, 'ready'),
    revision: integerValue(status.revision, 'revision'),
    fence: integerValue(status.fence, 'fence'),
    ...(origin === undefined ? {} : { origin }),
    ...(control === undefined ? {} : { control }),
    ...(generation === undefined ? {} : { generation }),
    ...(targetId === undefined ? {} : { targetId }),
  }
}

export function validateTakeoverResult(value: unknown): AgentBrowserTakeoverResult {
  const result = exactKeys(value, ['ok', 'control', 'revision', 'fence'])
  if (result.ok !== true || result.control !== 'user') {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.HOST_FAILED, 'The Host did not transfer browser control to the user')
  }
  return {
    ok: true,
    control: 'user',
    revision: integerValue(result.revision, 'revision'),
    fence: integerValue(result.fence, 'fence'),
  }
}

export function validateSnapshot(value: unknown): AgentBrowserSnapshot {
  const snapshot = exactKeys(
    value,
    ['snapshotId', 'sessionId', 'targetId', 'generation', 'revision', 'fence', 'url', 'title', 'nodes', 'truncated'],
    ['origin', 'createdAt', 'expiresAt'],
  )
  if (!Array.isArray(snapshot.nodes) || snapshot.nodes.length > MAX_SNAPSHOT_NODES) {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `snapshot.nodes must contain at most ${MAX_SNAPSHOT_NODES} nodes`)
  }
  const nodes = snapshot.nodes.map((node, index) => validateNode(node, index))
  const characters = nodes.reduce((total, node) => total + (node.name?.length ?? 0) + (node.value?.length ?? 0), 0)
  if (characters > MAX_SNAPSHOT_CHARS) {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `snapshot visible text exceeds ${MAX_SNAPSHOT_CHARS} characters`)
  }
  const origin = optionalString(snapshot.origin, 'origin', 2048)
  const createdAt = snapshot.createdAt === undefined ? undefined : integerValue(snapshot.createdAt, 'createdAt')
  const expiresAt = snapshot.expiresAt === undefined ? undefined : integerValue(snapshot.expiresAt, 'expiresAt')
  if (createdAt !== undefined && expiresAt !== undefined && expiresAt <= createdAt) {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'snapshot expiresAt must be after createdAt')
  }
  return {
    snapshotId: stringValue(snapshot.snapshotId, 'snapshotId', 1024),
    sessionId: stringValue(snapshot.sessionId, 'sessionId', 1024),
    targetId: stringValue(snapshot.targetId, 'targetId', 1024),
    generation: integerValue(snapshot.generation, 'generation'),
    revision: integerValue(snapshot.revision, 'revision'),
    fence: integerValue(snapshot.fence, 'fence'),
    ...(origin === undefined ? {} : { origin }),
    url: stringValue(snapshot.url, 'url', 8192),
    title: titleValue(snapshot.title),
    nodes,
    truncated: booleanValue(snapshot.truncated, 'truncated'),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  }
}

export function validateActionResult(value: unknown): AgentBrowserActionResult {
  const result = exactKeys(value, ['ok', 'revision', 'fence'], ['snapshot'])
  return {
    ok: booleanValue(result.ok, 'ok'),
    revision: integerValue(result.revision, 'revision'),
    fence: integerValue(result.fence, 'fence'),
    ...(result.snapshot === undefined ? {} : { snapshot: validateSnapshot(result.snapshot) }),
  }
}

export function validateScreenshot(value: unknown): AgentBrowserScreenshot {
  if (!isRecord(value)) throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'screenshot result must be an object')
  if (Object.hasOwn(value, 'asset')) {
    const asset = validateAsset(value.asset)
    const bytes = value.bytes
    if (bytes !== undefined && !(bytes instanceof Uint8Array)) {
      throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'screenshot bytes must be Uint8Array')
    }
    return { asset, ...(bytes === undefined ? {} : { bytes }) }
  }
  const direct = exactKeys(value, ['data', 'mime'], ['name'])
  if (!(direct.data instanceof Uint8Array)) throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'screenshot data must be Uint8Array bytes')
  const mime = screenshotMime(direct.mime)
  const name = optionalString(direct.name, 'name', 4096)
  return { data: direct.data, mime, ...(name === undefined ? {} : { name: sanitizeAssetName(name, mime) }) }
}

export function validateAsset(value: unknown): AgentBrowserAssetRef {
  const asset = exactKeys(value, ['assetId', 'name', 'mime', 'bytes', 'sha256', 'createdAt', 'expiresAt'], ['origin'])
  const bytes = integerValue(asset.bytes, 'asset.bytes', 1, MAX_ASSET_BYTES)
  const sha256 = stringValue(asset.sha256, 'asset.sha256', 64)
  if (!/^[a-f0-9]{64}$/u.test(sha256)) throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'asset.sha256 must be lowercase hex')
  const createdAt = integerValue(asset.createdAt, 'asset.createdAt')
  const expiresAt = integerValue(asset.expiresAt, 'asset.expiresAt')
  if (expiresAt <= createdAt) throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'asset expiresAt must be after createdAt')
  const origin = optionalString(asset.origin, 'asset.origin', 2048)
  return {
    assetId: stringValue(asset.assetId, 'asset.assetId', 1024),
    name: stringValue(asset.name, 'asset.name', 4096),
    mime: screenshotMime(asset.mime),
    bytes,
    sha256,
    createdAt,
    expiresAt,
    ...(origin === undefined ? {} : { origin }),
  }
}

function validateNode(value: unknown, index: number): AgentBrowserNode {
  const node = exactKeys(value, ['nodeId', 'credential'], ['role', 'name', 'value', 'bounds', 'blocked'])
  const credential = booleanValue(node.credential, `nodes[${index}].credential`)
  const blocked = node.blocked === undefined ? false : booleanValue(node.blocked, `nodes[${index}].blocked`)
  const role = optionalString(node.role, `nodes[${index}].role`, 256)
  const name = optionalString(node.name, `nodes[${index}].name`, 160)
  const nodeValue = optionalString(node.value, `nodes[${index}].value`, 160)
  let bounds: AgentBrowserNode['bounds']
  if (node.bounds !== undefined) {
    const box = exactKeys(node.bounds, ['x', 'y', 'width', 'height'])
    bounds = {
      x: finiteNumber(box.x, `nodes[${index}].bounds.x`),
      y: finiteNumber(box.y, `nodes[${index}].bounds.y`),
      width: finiteNumber(box.width, `nodes[${index}].bounds.width`),
      height: finiteNumber(box.height, `nodes[${index}].bounds.height`),
    }
    if (bounds.width < 0 || bounds.height < 0) throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'snapshot node bounds must be non-negative')
  }
  if (credential) {
    return {
      nodeId: stringValue(node.nodeId, `nodes[${index}].nodeId`, 1024),
      ...(role === undefined ? {} : { role }),
      name: '[credential field]',
      ...(bounds === undefined ? {} : { bounds }),
      credential: true,
      ...(blocked ? { blocked: true } : {}),
    }
  }
  return {
    nodeId: stringValue(node.nodeId, `nodes[${index}].nodeId`, 1024),
    ...(role === undefined ? {} : { role }),
    ...(name === undefined ? {} : { name }),
    ...(nodeValue === undefined ? {} : { value: nodeValue }),
    ...(bounds === undefined ? {} : { bounds }),
    credential: false,
    ...(blocked ? { blocked: true } : {}),
  }
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0)) {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `${field} must be a finite number`)
  }
  return value
}

function screenshotMime(value: unknown): ImageMediaType {
  if (value !== 'image/png' && value !== 'image/jpeg' && value !== 'image/webp') {
    throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.DENIED, 'Only PNG, JPEG, and WebP screenshots are accepted')
  }
  return value
}
