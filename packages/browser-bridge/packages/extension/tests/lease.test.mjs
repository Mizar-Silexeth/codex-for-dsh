import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertSnapshotLease,
  createLease,
  createTabKey,
  expireIfNeeded,
  heartbeatLease,
  isLeaseActive,
  transitionLease,
  validateLeaseCommand,
} from '../src/lease.js'

const now = 1_000_000
const lease = createLease({
  tabKey: 'tab-key',
  browserId: 'browser-1',
  sessionId: 'session-1',
  origin: 'https://example.com',
  capabilities: ['read', 'interact'],
  ttlMs: 10_000,
}, now)

test('tab key includes boot, instance, tab id, and epoch', () => {
  assert.equal(createTabKey({ browserBootId: 'boot', extensionInstanceId: 'inst', tabId: 7, randomEpoch: 'epoch' }), 'boot:inst:7:epoch')
})

test('active lease accepts matching fence/origin/capability', () => {
  assert.equal(isLeaseActive(lease, now), true)
  assert.equal(validateLeaseCommand(lease, { leaseId: lease.leaseId, fence: 1, origin: 'https://example.com:443', capability: 'read' }, now), lease)
})

test('fence, expiry, origin, and capability failures are distinct', () => {
  assert.throws(() => validateLeaseCommand(lease, { leaseId: lease.leaseId, fence: 2 }, now), error => error.code === 'FENCE_MISMATCH')
  assert.throws(() => validateLeaseCommand(lease, { leaseId: lease.leaseId, fence: 1 }, now + 10_001), error => error.code === 'LEASE_EXPIRED')
  assert.throws(() => validateLeaseCommand(lease, { leaseId: lease.leaseId, fence: 1, origin: 'https://other.example' }, now), error => error.code === 'ORIGIN_DENIED')
  assert.throws(() => validateLeaseCommand(lease, { leaseId: lease.leaseId, fence: 1, capability: 'screenshot' }, now), error => error.code === 'CAPABILITY_DENIED')
})

test('transition advances fence and terminal states reject commands', () => {
  const attached = transitionLease(lease, 'attach', now + 1)
  assert.equal(attached.state, 'attached')
  assert.equal(attached.fence, 2)
  const released = transitionLease(attached, 'release', now + 2)
  assert.equal(released.state, 'released')
  assert.throws(() => validateLeaseCommand(released, { leaseId: released.leaseId, fence: released.fence }, now + 3), error => error.code === 'LEASE_CONFLICT')
})

test('heartbeat extends expiry without changing fence', () => {
  const heartbeat = heartbeatLease(lease, now + 2_000, 10_000)
  assert.equal(heartbeat.fence, lease.fence)
  assert.equal(heartbeat.expiresAt, now + 12_000)
})

test('expireIfNeeded is idempotent for terminal leases', () => {
  const expired = expireIfNeeded(lease, now + 10_001)
  assert.equal(expired.state, 'expired')
  assert.equal(expired.fence, lease.fence + 1)
  assert.equal(expireIfNeeded(expired, now + 20_000), expired)
})

test('snapshot is bound to lease and fence', () => {
  const snapshot = { snapshotId: 's1', leaseId: lease.leaseId, fence: lease.fence, expiresAt: now + 5_000 }
  assert.equal(assertSnapshotLease(lease, snapshot, { leaseId: lease.leaseId, fence: lease.fence, snapshotId: 's1' }, now), snapshot)
  assert.throws(() => assertSnapshotLease(lease, snapshot, { leaseId: lease.leaseId, fence: lease.fence, snapshotId: 's2' }, now), error => error.code === 'SNAPSHOT_EXPIRED')
})
