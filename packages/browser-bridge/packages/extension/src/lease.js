import { BridgeError } from './errors.js'
import { expireIfNeeded as contractExpireIfNeeded, isLeaseActive as contractIsLeaseActive, transition as contractTransition, validateLeaseCommand as contractValidateLeaseCommand } from './vendor/contracts/browser.js'
import { exactOriginMatches, validateCapabilities } from './origin-policy.js'
import { assertSafeInteger, assertString, randomId } from './util.js'

export function createTabKey({ browserBootId, extensionInstanceId, tabId, randomEpoch }) {
  assertString(browserBootId, 'browserBootId')
  assertString(extensionInstanceId, 'extensionInstanceId')
  assertSafeInteger(tabId, 'tabId', { min: 0 })
  assertString(randomEpoch, 'randomEpoch')
  return `${browserBootId}:${extensionInstanceId}:${tabId}:${randomEpoch}`
}

export function createLease(input, now = Date.now()) {
  const capabilities = validateCapabilities(input.capabilities)
  const lease = {
    leaseId: input.leaseId || randomId('lease'),
    tabKey: assertString(input.tabKey, 'tabKey'),
    browserId: assertString(input.browserId, 'browserId'),
    sessionId: assertString(input.sessionId, 'sessionId'),
    owner: input.owner === 'user' ? 'user' : 'dsh',
    state: 'claimed',
    fence: 1,
    origin: input.origin,
    capabilities,
    policyVersion: input.policyVersion ?? 1,
    createdAt: now,
    expiresAt: now + (input.ttlMs ?? 60_000),
    lastHeartbeatAt: now,
  }
  validateLeaseCommand(lease, { leaseId: lease.leaseId, fence: lease.fence, origin: lease.origin }, now)
  return lease
}

export function isLeaseActive(lease, now = Date.now()) {
  return contractIsLeaseActive(lease, now)
}

export function validateLeaseCommand(lease, command, now = Date.now()) {
  if (!lease) throw new BridgeError('LEASE_NOT_FOUND', 'Tab lease was not found')
  return contractValidateLeaseCommand(lease, {
    ...command,
    policyVersion: command.policyVersion ?? lease.policyVersion,
  }, now)
}

export function transitionLease(lease, event, now = Date.now(), options = {}) {
  if (!lease) throw new BridgeError('LEASE_NOT_FOUND', 'Tab lease was not found')
  return contractTransition(lease, event, now, {
    ...(options.expectedFence === undefined ? {} : { expectedFence: options.expectedFence }),
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    ...(options.currentPolicyVersion === undefined ? {} : { currentPolicyVersion: options.currentPolicyVersion }),
  })
}

export function heartbeatLease(lease, now = Date.now(), ttlMs = 60_000) {
  validateLeaseCommand(lease, { leaseId: lease.leaseId, fence: lease.fence }, now)
  return { ...lease, lastHeartbeatAt: now, expiresAt: now + ttlMs }
}

export function expireIfNeeded(lease, now = Date.now()) {
  return contractExpireIfNeeded(lease, now)
}

export function releaseLease(lease, event, now = Date.now()) {
  const validEvent = event === 'handoff' || event === 'deliverable' ? event : 'release'
  return transitionLease(lease, validEvent, now)
}

export function assertSnapshotLease(lease, snapshot, command, now = Date.now()) {
  validateLeaseCommand(lease, command, now)
  if (!snapshot || snapshot.leaseId !== lease.leaseId || snapshot.fence !== lease.fence) {
    throw new BridgeError('SNAPSHOT_EXPIRED', 'Snapshot does not belong to the current lease generation')
  }
  if (snapshot.expiresAt <= now) throw new BridgeError('SNAPSHOT_EXPIRED', 'Snapshot has expired')
  if (command.snapshotId !== snapshot.snapshotId) {
    throw new BridgeError('SNAPSHOT_EXPIRED', 'Snapshot id does not match')
  }
  return snapshot
}
