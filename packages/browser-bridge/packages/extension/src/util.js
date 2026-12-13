import { BridgeError } from './errors.js'

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function assertPlainObject(value, path = 'data') {
  if (!isPlainObject(value)) throw new BridgeError('INVALID_MESSAGE', `${path} must be a plain object`, { details: { path } })
  return value
}

export function assertString(value, path, { max = 4096, allowEmpty = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || value.length > max) {
    throw new BridgeError('INVALID_MESSAGE', `${path} must be a ${allowEmpty ? '' : 'non-empty '}string`, { details: { path } })
  }
  return value
}

export function assertSafeInteger(value, path, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new BridgeError('INVALID_MESSAGE', `${path} must be a safe integer in [${min}, ${max}]`, { details: { path } })
  }
  return value
}

export function assertFiniteNumber(value, path, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new BridgeError('INVALID_MESSAGE', `${path} must be a finite number`, { details: { path } })
  }
  return value
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`
  const record = value
  const keys = Object.keys(record).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

export function randomId(prefix, random = globalThis.crypto) {
  if (!random?.getRandomValues) throw new Error('Secure random source is unavailable')
  const bytes = random.getRandomValues(new Uint8Array(16))
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return `${prefix}-${hex}`
}

export function randomToken(bytes = 32, random = globalThis.crypto) {
  if (!random?.getRandomValues) throw new Error('Secure random source is unavailable')
  const value = random.getRandomValues(new Uint8Array(bytes))
  return base64UrlEncode(value)
}

export function base64UrlEncode(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function bytesToBase64(bytes) {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

export function base64ToBytes(value) {
  if (typeof value !== 'string') throw new BridgeError('INVALID_MESSAGE', 'dataBase64 must be a string')
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

export async function sha256Hex(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function normalizeText(value, maxChars) {
  if (typeof value !== 'string') return ''
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized.length > maxChars ? `${normalized.slice(0, Math.max(0, maxChars - 1))}…` : normalized
}

export function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function withoutApprovalGrant(data) {
  assertPlainObject(data)
  const copy = { ...data }
  delete copy.approvalGrant
  return copy
}

export async function actionHash(method, data) {
  return sha256Hex(stableStringify({ method, data: withoutApprovalGrant(data) }))
}

export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}
