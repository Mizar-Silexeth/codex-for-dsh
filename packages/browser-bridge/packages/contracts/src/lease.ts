import {
  ERROR_CODES,
  type Capability,
  type LeaseState,
  type TabLease,
} from './core.js'
import { isCanonicalOrigin, normalizeOrigin } from './policy.js'

export type LeaseEvent =
  | 'claim'
  | 'attach'
  | 'handoff'
  | 'deliverable'
  | 'release'
  | 'expire'
  | 'revoke'
  | 'navigate'
  | 'reconnect'
  | 'user-takeover'
  | 'heartbeat'

const allowed: Record<LeaseState, LeaseEvent[]> = {
  available: ['claim'],
  claimed: ['attach', 'handoff', 'deliverable', 'release', 'expire', 'revoke', 'navigate', 'reconnect', 'user-takeover', 'heartbeat'],
  attached: ['handoff', 'deliverable', 'release', 'expire', 'revoke', 'navigate', 'reconnect', 'user-takeover', 'heartbeat'],
  handoff: ['deliverable', 'release', 'expire', 'revoke'],
  deliverable: ['release', 'expire', 'revoke'],
  released: [],
  expired: [],
  revoked: [],
}

export interface LeaseTransitionOptions {
  expectedFence?: number
  currentPolicyVersion?: number
  origin?: string
  capabilities?: readonly Capability[]
}

export interface LeaseCommandContext {
  leaseId: string
  fence: number
  policyVersion: number
  origin?: string
  capability?: Capability
}

export class LeaseError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'LeaseError'
    this.code = code
    this.details = details
  }
}

export function canTransition(from: LeaseState, event: LeaseEvent): boolean {
  return Array.isArray(allowed[from]) && allowed[from].includes(event)
}

export function transition(
  lease: TabLease,
  event: LeaseEvent,
  now = Date.now(),
  options: LeaseTransitionOptions = {},
): TabLease {
  if (options.currentPolicyVersion !== undefined && options.currentPolicyVersion !== lease.policyVersion) {
    throw new LeaseError(
      ERROR_CODES.POLICY_VERSION_MISMATCH,
      `Lease policy version mismatch: current ${options.currentPolicyVersion}, lease ${lease.policyVersion}`,
      { currentPolicyVersion: options.currentPolicyVersion, leasePolicyVersion: lease.policyVersion },
    )
  }
  if (options.expectedFence !== undefined && options.expectedFence !== lease.fence) {
    throw new LeaseError(
      ERROR_CODES.FENCE_MISMATCH,
      `Lease fence mismatch: expected ${options.expectedFence}, current ${lease.fence}`,
      { expectedFence: options.expectedFence, currentFence: lease.fence },
    )
  }
  if (!canTransition(lease.state, event)) {
    throw new LeaseError(
      ERROR_CODES.LEASE_CONFLICT,
      `Invalid lease transition ${lease.state} -> ${event}`,
      { state: lease.state, event },
    )
  }
  if ((event === 'navigate' || event === 'reconnect' || event === 'user-takeover' || event === 'heartbeat')
    && !isLeaseActive(lease, now)) {
    throw new LeaseError(ERROR_CODES.LEASE_EXPIRED, 'Lease is not active', { state: lease.state })
  }

  let origin = lease.origin
  if (options.origin !== undefined) {
    const normalized = normalizeOrigin(options.origin)
    if (!normalized || !isCanonicalOrigin(normalized)) {
      throw new LeaseError(ERROR_CODES.ORIGIN_DENIED, 'Lease origin must be an exact HTTP(S) origin')
    }
    origin = normalized
  }

  let capabilities = lease.capabilities
  if (options.capabilities !== undefined) {
    if (options.capabilities.length === 0 || new Set(options.capabilities).size !== options.capabilities.length) {
      throw new LeaseError(ERROR_CODES.CAPABILITY_DENIED, 'Lease capabilities must be non-empty and unique')
    }
    if (event !== 'claim') {
      const mayTighten = event === 'navigate' || event === 'reconnect'
      if (!mayTighten || options.capabilities.some(capability => !lease.capabilities.includes(capability))) {
        throw new LeaseError(
          ERROR_CODES.CAPABILITY_DENIED,
          'Lease capabilities cannot be expanded or changed by this transition',
        )
      }
    }
    capabilities = [...options.capabilities]
  }

  const state: LeaseState = event === 'claim' ? 'claimed'
    : event === 'attach' ? 'attached'
      : event === 'expire' ? 'expired'
        : event === 'revoke' ? 'revoked'
          : event === 'release' ? 'released'
            : event === 'user-takeover' ? 'handoff'
              : event === 'navigate' || event === 'reconnect' || event === 'heartbeat'
                ? lease.state
                : event

  return {
    ...lease,
    state,
    origin,
    capabilities,
    lastHeartbeatAt: now,
    fence: event === 'heartbeat' ? lease.fence : lease.fence + 1,
  }
}

export function validateLeaseCommand(
  lease: TabLease,
  command: LeaseCommandContext,
  now = Date.now(),
): TabLease {
  if (command.leaseId !== lease.leaseId) {
    throw new LeaseError(ERROR_CODES.LEASE_NOT_FOUND, 'Lease does not match the command')
  }
  if (!Number.isSafeInteger(command.policyVersion) || command.policyVersion !== lease.policyVersion) {
    throw new LeaseError(
      ERROR_CODES.POLICY_VERSION_MISMATCH,
      `Lease policy version mismatch: current ${command.policyVersion}, lease ${lease.policyVersion}`,
      { currentPolicyVersion: command.policyVersion, leasePolicyVersion: lease.policyVersion },
    )
  }
  if (lease.state === 'expired' || (lease.state !== 'claimed' && lease.state !== 'attached')) {
    throw new LeaseError(
      lease.state === 'expired' ? ERROR_CODES.LEASE_EXPIRED : ERROR_CODES.LEASE_CONFLICT,
      `Lease is not active: ${lease.state}`,
      { state: lease.state },
    )
  }
  if (lease.expiresAt <= now) {
    throw new LeaseError(ERROR_CODES.LEASE_EXPIRED, 'Lease has expired', { expiresAt: lease.expiresAt, now })
  }
  if (command.fence !== lease.fence) {
    throw new LeaseError(
      ERROR_CODES.FENCE_MISMATCH,
      `Lease fence mismatch: expected ${command.fence}, current ${lease.fence}`,
      { expectedFence: command.fence, currentFence: lease.fence },
    )
  }
  if (command.origin !== undefined && normalizeOrigin(command.origin) !== normalizeOrigin(lease.origin)) {
    throw new LeaseError(ERROR_CODES.ORIGIN_DENIED, 'Command origin does not match the lease')
  }
  if (command.capability !== undefined && !lease.capabilities.includes(command.capability)) {
    throw new LeaseError(ERROR_CODES.CAPABILITY_DENIED, `Lease lacks capability ${command.capability}`)
  }
  return lease
}

export function expireIfNeeded(lease: TabLease, now = Date.now()): TabLease {
  if (lease.state === 'expired') return lease
  if (lease.state !== 'claimed' && lease.state !== 'attached') return lease
  return lease.expiresAt <= now ? transition(lease, 'expire', now) : lease
}

export function isLeaseActive(lease: TabLease, now = Date.now()): boolean {
  return (lease.state === 'claimed' || lease.state === 'attached') && lease.expiresAt > now
}
