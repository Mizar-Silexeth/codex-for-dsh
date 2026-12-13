import { createHash } from 'node:crypto'
import { ERROR_CODES, normalizeOrigin } from 'dsh-browser-contracts'
import { BrowserBridgeError } from './errors.js'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function exactKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isRecord(value)) throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'Expected an object')
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, `Unknown field: ${key}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, `Missing field: ${key}`)
  }
  return value
}

export function stringValue(value: unknown, field: string, maxLength = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, `${field} must be a non-empty string of at most ${maxLength} characters`)
  }
  return value
}

export function optionalString(value: unknown, field: string, maxLength = 4096): string | undefined {
  if (value === undefined) return undefined
  return stringValue(value, field, maxLength)
}

export function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, `${field} must be a boolean`)
  return value
}

export function integerValue(value: unknown, field: string, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, `${field} must be an integer from ${minimum} through ${maximum}`)
  }
  return value
}

export function parseHttpUrl(value: unknown, field = 'url'): { url: string; origin: string } {
  const raw = stringValue(value, field, 8192)
  if (raw.trim() !== raw || Array.from(raw).some(character => character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f)) {
    throw new BrowserBridgeError(ERROR_CODES.ORIGIN_DENIED, `${field} must be a valid HTTP(S) URL without whitespace`)
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch (error) {
    throw new BrowserBridgeError(ERROR_CODES.ORIGIN_DENIED, `${field} must be a valid HTTP(S) URL`, undefined, { cause: error })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BrowserBridgeError(ERROR_CODES.ORIGIN_DENIED, `${field} must use HTTP or HTTPS`)
  }
  if (parsed.username || parsed.password) {
    throw new BrowserBridgeError(ERROR_CODES.ORIGIN_DENIED, `${field} must not contain credentials`)
  }
  const origin = normalizeOrigin(parsed.origin)
  if (origin === null) throw new BrowserBridgeError(ERROR_CODES.ORIGIN_DENIED, `${field} has no exact HTTP(S) origin`)
  return { url: parsed.href, origin }
}

export function sanitizeTitle(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const cleaned = Array.from(value)
    .map(character => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f ? ' ' : character)
    .join('')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 120)
  return cleaned.length === 0 ? undefined : cleaned
}

export function sanitizeAssetName(value: string, mime: string): string {
  const extension = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png'
  const cleaned = Array.from(value)
    .map(character => /[A-Za-z0-9._ -]/u.test(character) ? character : '-')
    .join('')
    .replace(/\.\./gu, '.')
    .trim()
    .slice(0, 120)
  const stem = cleaned.replace(/\.[A-Za-z0-9]{1,8}$/u, '') || 'browser-screenshot'
  return `${stem}.${extension}`
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'Action data is not JSON serializable')
    return encoded
  }
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

export function hashAction(method: string, data: unknown): string {
  return `sha256:${createHash('sha256').update(stableStringify({ method, data }), 'utf8').digest('hex')}`
}

export function decodeBase64(value: unknown, maxBytes: number): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(maxBytes / 3) * 4) {
    throw new BrowserBridgeError(ERROR_CODES.ASSET_TOO_LARGE, 'Asset payload is empty or exceeds the configured limit')
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'Asset payload is not canonical base64')
  }
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length > maxBytes || decoded.toString('base64') !== value) {
    throw new BrowserBridgeError(ERROR_CODES.ASSET_TOO_LARGE, 'Asset payload exceeds the configured limit or is not canonical base64')
  }
  return decoded
}

export function safeHostMessage(code: string): string {
  switch (code) {
    case ERROR_CODES.HOST_UNAVAILABLE: return 'The native browser host is unavailable'
    case ERROR_CODES.CONNECTION_LOST: return 'The native browser host connection was lost'
    case ERROR_CODES.HEARTBEAT_TIMEOUT: return 'The native browser host stopped responding'
    case ERROR_CODES.ORIGIN_DENIED:
    case ERROR_CODES.ORIGIN_GRANT_REQUIRED: return 'The requested origin is not authorized'
    case ERROR_CODES.APPROVAL_REQUIRED:
    case ERROR_CODES.APPROVAL_REJECTED:
    case ERROR_CODES.APPROVAL_UNAVAILABLE: return 'The requested browser action was not approved'
    case ERROR_CODES.LEASE_REQUIRED:
    case ERROR_CODES.LEASE_NOT_FOUND:
    case ERROR_CODES.LEASE_EXPIRED:
    case ERROR_CODES.LEASE_CONFLICT: return 'The tab lease is no longer active; list and claim the tab first'
    case ERROR_CODES.FENCE_MISMATCH: return 'The tab lease changed; refresh the lease before retrying'
    case ERROR_CODES.TAB_BUSY:
    case ERROR_CODES.TAB_STALE: return 'The tab is busy or changed; list and claim it again'
    case ERROR_CODES.SNAPSHOT_EXPIRED: return 'The snapshot expired; take a fresh snapshot before acting'
    case ERROR_CODES.CAPABILITY_DENIED:
    case ERROR_CODES.CDP_DENIED:
    case ERROR_CODES.CDP_METHOD_DENIED: return 'The requested browser capability is disabled'
    case ERROR_CODES.ASSET_TOO_LARGE:
    case ERROR_CODES.ASSET_TYPE_DENIED: return 'The browser asset was rejected by size or type policy'
    case ERROR_CODES.POLICY_DENIED:
    case ERROR_CODES.POLICY_VERSION_MISMATCH: return 'The browser policy denied the action'
    case ERROR_CODES.AUTH_FAILED:
    case ERROR_CODES.PEER_UNAUTHORIZED: return 'The native browser host peer authentication failed'
    case ERROR_CODES.PROTOCOL_VERSION_MISMATCH: return 'The native browser host protocol version is incompatible'
    case ERROR_CODES.RATE_LIMITED: return 'The browser host rate limit was reached'
    case ERROR_CODES.CANCELLED: return 'The browser operation was cancelled'
    default: return `The native browser host rejected the action (${code})`
  }
}
