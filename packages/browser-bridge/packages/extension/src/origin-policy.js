import { BridgeError } from './errors.js'
import { evaluateOrigin as evaluateContractOrigin, evaluateRedirectChain as evaluateContractRedirectChain, exactOriginMatches as contractExactOriginMatches, normalizeOrigin as contractNormalizeOrigin } from './vendor/contracts/browser.js'
import { assertString, isPlainObject, randomId } from './util.js'

const CAPABILITIES = new Set(['read', 'interact', 'navigate', 'screenshot', 'download', 'upload', 'fullCdp'])

export function normalizeOrigin(input) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 4096) return null
  if (input !== input.trim() || /\s/.test(input)) return null
  let url
  try {
    url = new URL(input)
  } catch {
    return null
  }
  if (url.hostname.includes('*') || url.hostname.startsWith('.') || url.hostname.endsWith('.') || url.hostname.includes('..')) return null
  return contractNormalizeOrigin(input)
}

export function originFromUrl(input) {
  return normalizeOrigin(input)
}

export function exactOriginMatches(left, right) {
  const normalizedLeft = normalizeOrigin(left)
  const normalizedRight = normalizeOrigin(right)
  return normalizedLeft !== null && normalizedRight !== null && contractExactOriginMatches(normalizedLeft, normalizedRight)
}

export function validateCapability(capability) {
  if (!CAPABILITIES.has(capability)) throw new BridgeError('INVALID_MESSAGE', `Unknown capability: ${String(capability)}`)
  return capability
}

export function validateCapabilities(capabilities) {
  if (!Array.isArray(capabilities) || capabilities.length === 0 || capabilities.length > CAPABILITIES.size) {
    throw new BridgeError('INVALID_MESSAGE', 'requestedCapabilities must be a non-empty array')
  }
  const unique = new Set()
  for (const capability of capabilities) {
    validateCapability(capability)
    unique.add(capability)
  }
  return [...unique]
}

export function isOriginDenied(origin, deniedOrigins = []) {
  const normalized = normalizeOrigin(origin)
  if (!normalized) return true
  return deniedOrigins.some(candidate => exactOriginMatches(candidate, normalized))
}

export function evaluateOrigin(candidateOrigin, capability, grants, deniedOrigins = [], now = Date.now()) {
  validateCapability(capability)
  return evaluateContractOrigin(candidateOrigin, capability, grants, now, deniedOrigins, 1)
}

export function requireOrigin(candidateOrigin, capability, grants, deniedOrigins = [], now = Date.now()) {
  const decision = evaluateOrigin(candidateOrigin, capability, grants, deniedOrigins, now)
  if (decision.kind === 'deny') throw new BridgeError(decision.code || 'ORIGIN_DENIED', decision.reason)
  if (decision.kind === 'ask') throw new BridgeError(decision.code || 'APPROVAL_REQUIRED', decision.reason)
  return decision.normalizedOrigin
}

export function validateHttpUrl(input) {
  assertString(input, 'url', { max: 8192 })
  let url
  try {
    url = new URL(input)
  } catch {
    throw new BridgeError('INVALID_MESSAGE', 'url must be an absolute HTTP(S) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BridgeError('ORIGIN_DENIED', 'Only HTTP(S) navigation is allowed')
  }
  if (url.username || url.password) throw new BridgeError('ORIGIN_DENIED', 'URLs with embedded credentials are denied')
  if (url.hostname.includes('*') || url.hostname.startsWith('.') || url.hostname.endsWith('.') || url.hostname.includes('..')) {
    throw new BridgeError('ORIGIN_DENIED', 'Wildcard or ambiguous URL hosts are denied')
  }
  return url
}

export function evaluateRedirectChain(urls, capability, grants, deniedOrigins = [], now = Date.now()) {
  if (!Array.isArray(urls) || urls.length === 0) throw new BridgeError('INVALID_MESSAGE', 'redirect chain must be non-empty')
  const origins = urls.map(url => {
    validateHttpUrl(url)
    return normalizeOrigin(url)
  })
  const decision = evaluateContractRedirectChain(origins, capability, grants, now, deniedOrigins, 1)
  if (decision.kind !== 'allow') throw new BridgeError(decision.code || 'ORIGIN_DENIED', decision.reason)
  return decision.normalizedOrigin
}

export function createUserShareGrant({ origin, capabilities, now = Date.now(), expiresAt = now + 15 * 60_000, grantId }) {
  const normalizedOrigin = normalizeOrigin(origin)
  if (!normalizedOrigin) throw new BridgeError('ORIGIN_DENIED', 'Only exact HTTP(S) origins can be shared')
  const normalizedCapabilities = validateCapabilities(capabilities)
  if (normalizedCapabilities.some(capability => capability === 'upload' || capability === 'download' || capability === 'fullCdp')) {
    throw new BridgeError('CAPABILITY_DENIED', 'User share cannot grant upload, download, or full CDP in P1')
  }
  return {
    grantId: grantId || randomId('grant'),
    origin: normalizedOrigin,
    capabilities: normalizedCapabilities,
    scope: 'user-persistent',
    createdAt: now,
    expiresAt,
    singleUse: false,
    policyVersion: 1,
  }
}
