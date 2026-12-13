import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ERROR_CODES,
  LeaseError,
  canTransition,
  expireIfNeeded,
  isLeaseActive,
  transition,
  validateLeaseCommand,
} from '../src/index.ts'
import { NOW, lease } from './helpers.mjs'

function expectLeaseError(callback, code) {
  assert.throws(callback, error => {
    assert.ok(error instanceof LeaseError)
    assert.equal(error.code, code)
    return true
  })
}

test('lease state machine follows the documented P1 lifecycle', () => {
  assert.equal(canTransition('available', 'claim'), true)
  assert.equal(canTransition('claimed', 'attach'), true)
  assert.equal(canTransition('attached', 'handoff'), true)
  assert.equal(canTransition('handoff', 'deliverable'), true)
  assert.equal(canTransition('deliverable', 'release'), true)
  assert.equal(canTransition('released', 'claim'), false)

  const claimed = transition(lease({ state: 'available', fence: 0 }), 'claim', NOW)
  assert.equal(claimed.state, 'claimed')
  assert.equal(claimed.fence, 1)
  const attached = transition(claimed, 'attach', NOW + 1)
  assert.equal(attached.state, 'attached')
  assert.equal(attached.fence, 2)
  const handoff = transition(attached, 'handoff', NOW + 2)
  assert.equal(handoff.state, 'handoff')
  const deliverable = transition(handoff, 'deliverable', NOW + 3)
  assert.equal(deliverable.state, 'deliverable')
  const released = transition(deliverable, 'release', NOW + 4)
  assert.equal(released.state, 'released')
})

test('invalid lease transitions fail with a stable error code', () => {
  expectLeaseError(() => transition(lease({ state: 'available' }), 'attach', NOW), ERROR_CODES.LEASE_CONFLICT)
  expectLeaseError(() => transition(lease({ state: 'released' }), 'release', NOW), ERROR_CODES.LEASE_CONFLICT)
})

test('transition rejects a stale expected fence before mutating the lease', () => {
  const current = lease()
  expectLeaseError(
    () => transition(current, 'handoff', NOW, { expectedFence: current.fence - 1 }),
    ERROR_CODES.FENCE_MISMATCH,
  )
  assert.equal(current.state, 'attached')
  assert.equal(current.fence, 3)
})

test('navigation and reconnect raise the fence and invalidate old commands', () => {
  const current = lease()
  const navigated = transition(current, 'navigate', NOW, {
    expectedFence: current.fence,
    origin: 'https://next.example',
    capabilities: ['read'],
  })
  assert.equal(navigated.fence, current.fence + 1)
  assert.equal(navigated.origin, 'https://next.example')
  assert.deepEqual(navigated.capabilities, ['read'])
  expectLeaseError(
    () => validateLeaseCommand(navigated, { leaseId: current.leaseId, fence: current.fence, policyVersion: current.policyVersion }, NOW),
    ERROR_CODES.FENCE_MISMATCH,
  )
  const reconnected = transition(navigated, 'reconnect', NOW + 1, { expectedFence: navigated.fence })
  assert.equal(reconnected.fence, navigated.fence + 1)
})

test('user takeover moves an active lease to handoff and raises the fence', () => {
  const current = lease()
  const handoff = transition(current, 'user-takeover', NOW, { expectedFence: current.fence })
  assert.equal(handoff.state, 'handoff')
  assert.equal(handoff.fence, current.fence + 1)
})

test('heartbeat updates liveness without changing the command fence', () => {
  const current = lease()
  const heartbeat = transition(current, 'heartbeat', NOW + 500, { expectedFence: current.fence })
  assert.equal(heartbeat.lastHeartbeatAt, NOW + 500)
  assert.equal(heartbeat.fence, current.fence)
  assert.equal(heartbeat.state, current.state)
})

test('validateLeaseCommand accepts only current active matching commands', () => {
  const current = lease()
  assert.equal(validateLeaseCommand(current, {
    leaseId: current.leaseId,
    fence: current.fence,
    policyVersion: current.policyVersion,
    origin: 'https://example.com/path',
    capability: 'read',
  }, NOW), current)

  expectLeaseError(() => validateLeaseCommand(current, {
    leaseId: 'other-lease',
    fence: current.fence,
    policyVersion: current.policyVersion,
  }, NOW), ERROR_CODES.LEASE_NOT_FOUND)
  expectLeaseError(() => validateLeaseCommand(current, {
    leaseId: current.leaseId,
    fence: current.fence - 1,
    policyVersion: current.policyVersion,
  }, NOW), ERROR_CODES.FENCE_MISMATCH)
  expectLeaseError(() => validateLeaseCommand(current, {
    leaseId: current.leaseId,
    fence: current.fence,
    policyVersion: current.policyVersion,
    origin: 'https://evil.example',
  }, NOW), ERROR_CODES.ORIGIN_DENIED)
  expectLeaseError(() => validateLeaseCommand(current, {
    leaseId: current.leaseId,
    fence: current.fence,
    policyVersion: current.policyVersion,
    capability: 'upload',
  }, NOW), ERROR_CODES.CAPABILITY_DENIED)
})

test('expired and revoked leases reject commands and expireIfNeeded is idempotent', () => {
  const expired = lease({ expiresAt: NOW })
  assert.equal(isLeaseActive(expired, NOW), false)
  expectLeaseError(() => validateLeaseCommand(expired, {
    leaseId: expired.leaseId,
    fence: expired.fence,
    policyVersion: expired.policyVersion,
  }, NOW), ERROR_CODES.LEASE_EXPIRED)
  const transitioned = expireIfNeeded(expired, NOW)
  assert.equal(transitioned.state, 'expired')
  assert.equal(transitioned.fence, expired.fence + 1)
  assert.equal(expireIfNeeded(transitioned, NOW + 1), transitioned)

  expectLeaseError(() => validateLeaseCommand(lease({ state: 'revoked' }), {
    leaseId: 'lease-1',
    fence: 3,
    policyVersion: 1,
  }, NOW), ERROR_CODES.LEASE_CONFLICT)
})
