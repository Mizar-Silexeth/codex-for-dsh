import {
  ERROR_CODES,
  INITIAL_POLICY_VERSION,
  type Capability,
  type ConsumedApprovalGrant,
  type OriginAuthorization,
  type OriginGrant,
} from './core.js'

export interface OriginDecision {
  kind: 'allow' | 'ask' | 'deny'
  reason: string
  normalizedOrigin?: string
  code?: string
}

export function normalizeOrigin(input: string): string | null {
  if (typeof input !== 'string' || input.length === 0 || input.trim() !== input) return null
  if (/[\u0000-\u0020\u007f]/.test(input)) return null
  try {
    const url = new URL(input)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username || url.password) return null
    if (url.origin === 'null') return null
    return url.origin
  } catch {
    return null
  }
}

export function isCanonicalOrigin(input: string): boolean {
  return normalizeOrigin(input) === input
}

export function exactOriginMatches(grantOrigin: string, candidateOrigin: string): boolean {
  const left = normalizeOrigin(grantOrigin)
  const right = normalizeOrigin(candidateOrigin)
  return left !== null && left === right
}

export function isConsumedApprovalGrant(value: OriginAuthorization): value is ConsumedApprovalGrant {
  const candidate = value as Partial<ConsumedApprovalGrant>
  return candidate.authority === true
    && candidate.replayScope === 'shared'
    && typeof candidate.consumerId === 'string'
    && candidate.consumerId.length > 0
    && typeof candidate.consumedAt === 'number'
    && Number.isSafeInteger(candidate.consumedAt)
}

export function consumedApprovalAllowsAction(
  grant: ConsumedApprovalGrant,
  capability: Capability,
  now = Date.now(),
  currentPolicyVersion = INITIAL_POLICY_VERSION,
): boolean {
  return grant.policyVersion === currentPolicyVersion
    && grant.createdAt <= grant.consumedAt
    && grant.consumedAt <= now
    && grant.expiresAt > now
    && grant.expiresAt > grant.createdAt
    && grant.capabilities.includes(capability)
    && isCanonicalOrigin(grant.origin)
}

export function evaluateOrigin(
  candidateOrigin: string,
  capability: Capability,
  grants: readonly OriginAuthorization[],
  now = Date.now(),
  blockedOrigins: readonly string[] = [],
  currentPolicyVersion = INITIAL_POLICY_VERSION,
): OriginDecision {
  const normalized = normalizeOrigin(candidateOrigin)
  if (!normalized) {
    return { kind: 'deny', reason: 'Only exact HTTP(S) origins are allowed', code: ERROR_CODES.ORIGIN_DENIED }
  }
  if (blockedOrigins.some(origin => exactOriginMatches(origin, normalized))) {
    return {
      kind: 'deny',
      reason: `Origin is blocked by policy: ${normalized}`,
      normalizedOrigin: normalized,
      code: ERROR_CODES.POLICY_DENIED,
    }
  }

  const matching = grants.filter(grant => exactOriginMatches(grant.origin, normalized)
    && (isConsumedApprovalGrant(grant)
      ? consumedApprovalAllowsAction(grant, capability, now, currentPolicyVersion)
      : grantAllowsAction(grant, capability, now, currentPolicyVersion)))
  if (matching.length > 0) {
    return { kind: 'allow', reason: 'Active origin grant', normalizedOrigin: normalized }
  }

  const hasRawApprovalOnce = grants.some(grant => !isConsumedApprovalGrant(grant)
    && grant.scope === 'approval-once'
    && exactOriginMatches(grant.origin, normalized))
  if (hasRawApprovalOnce) {
    return {
      kind: 'deny',
      reason: 'Approval-once grants require an authoritative consumed token',
      normalizedOrigin: normalized,
      code: ERROR_CODES.APPROVAL_REQUIRED,
    }
  }
  return {
    kind: 'ask',
    reason: `No active grant for ${normalized}`,
    normalizedOrigin: normalized,
    code: ERROR_CODES.ORIGIN_GRANT_REQUIRED,
  }
}

export function evaluateRedirectChain(
  origins: readonly string[],
  capability: Capability,
  grants: readonly OriginAuthorization[],
  now = Date.now(),
  blockedOrigins: readonly string[] = [],
  currentPolicyVersion = INITIAL_POLICY_VERSION,
): OriginDecision {
  if (origins.length === 0) {
    return { kind: 'deny', reason: 'Redirect chain is empty', code: ERROR_CODES.INVALID_MESSAGE }
  }
  let decision: OriginDecision | undefined
  for (let index = 0; index < origins.length; index += 1) {
    decision = evaluateOrigin(origins[index]!, capability, grants, now, blockedOrigins, currentPolicyVersion)
    if (decision.kind !== 'allow') {
      return {
        ...decision,
        reason: `Redirect hop ${index + 1}: ${decision.reason}`,
      }
    }
  }
  return decision!
}

export function grantAllowsAction(
  grant: OriginGrant,
  capability: Capability,
  now = Date.now(),
  currentPolicyVersion = INITIAL_POLICY_VERSION,
): boolean {
  if (grant.scope === 'approval-once') return false
  if (grant.policyVersion !== currentPolicyVersion || grant.expiresAt <= now) return false
  if (!grant.capabilities.includes(capability)) return false
  if (!isCanonicalOrigin(grant.origin)) return false
  return grant.scope === 'user-persistent' && grant.singleUse === false
}
