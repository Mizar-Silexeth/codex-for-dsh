import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ERROR_CODES,
  ApprovalError,
  ApprovalGrantConsumer,
  evaluateOrigin,
  validateApprovalGrant,
} from '../src/index.ts'
import { NOW, approvalGrant, approvalRequest } from './helpers.mjs'

function expectApprovalError(callback, code) {
  assert.throws(callback, error => {
    assert.ok(error instanceof ApprovalError)
    assert.equal(error.code, code)
    return true
  })
}

test('approval grant is consumed once and returns the validated grant', () => {
  const consumer = new ApprovalGrantConsumer()
  const grant = approvalGrant()
  const consumed = consumer.consume(grant, approvalRequest(), NOW)
  assert.equal(consumed.approvalRequestId, grant.approvalRequestId)
  assert.equal(consumed.consumedAt, NOW)
  assert.equal(consumed.authority, false)
  assert.equal(consumed.replayScope, 'process')
  assert.equal(consumer.isConsumed(grant.approvalRequestId), true)
  expectApprovalError(() => consumer.consume(grant, approvalRequest(), NOW + 1), ERROR_CODES.APPROVAL_REPLAYED)
})

test('expired approval fails closed and is not marked consumed', () => {
  const consumer = new ApprovalGrantConsumer()
  const grant = approvalGrant({ expiresAt: NOW })
  expectApprovalError(() => consumer.consume(grant, approvalRequest(), NOW), ERROR_CODES.APPROVAL_EXPIRED)
  assert.equal(consumer.isConsumed(grant.approvalRequestId), false)
})

test('approval binding rejects session call tab lease and action mismatches', () => {
  const cases = [
    { sessionId: 'session-2' },
    { callId: 'call-2' },
    { tabKey: 'tab-key-2' },
    { leaseId: 'lease-2' },
    { actionHash: 'sha256:different' },
    { nonce: 'nonce-2' },
  ]
  for (const override of cases) {
    const consumer = new ApprovalGrantConsumer()
    const grant = approvalGrant()
    expectApprovalError(
      () => consumer.consume(grant, approvalRequest(override), NOW),
      ERROR_CODES.APPROVAL_MISMATCH,
    )
    assert.equal(consumer.isConsumed(grant.approvalRequestId), false)
  }
})

test('approval origin must be valid and exactly match the grant', () => {
  const consumer = new ApprovalGrantConsumer()
  const grant = approvalGrant()
  expectApprovalError(
    () => consumer.consume(grant, approvalRequest({ origin: 'file:///tmp/a' }), NOW),
    ERROR_CODES.ORIGIN_DENIED,
  )
  expectApprovalError(
    () => consumer.consume(grant, approvalRequest({ origin: 'https://evil.example' }), NOW),
    ERROR_CODES.APPROVAL_MISMATCH,
  )
})

test('approval cannot be escalated beyond its capability set', () => {
  const consumer = new ApprovalGrantConsumer()
  const grant = approvalGrant()
  expectApprovalError(
    () => consumer.consume(grant, approvalRequest({ capabilities: ['read', 'upload'] }), NOW),
    ERROR_CODES.APPROVAL_MISMATCH,
  )
  expectApprovalError(
    () => consumer.consume(grant, approvalRequest({ capabilities: ['read', 'read'] }), NOW),
    ERROR_CODES.APPROVAL_MISMATCH,
  )
})

test('nonce reuse is treated as replay even with a different approval id', () => {
  const consumer = new ApprovalGrantConsumer()
  const first = approvalGrant()
  consumer.consume(first, approvalRequest(), NOW)
  const second = approvalGrant({ approvalRequestId: 'approval-2' })
  expectApprovalError(
    () => consumer.consume(second, approvalRequest({ approvalRequestId: 'approval-2' }), NOW + 1),
    ERROR_CODES.APPROVAL_REPLAYED,
  )
})

test('a malformed attempt does not burn an otherwise valid grant', () => {
  const consumer = new ApprovalGrantConsumer()
  const grant = approvalGrant()
  expectApprovalError(
    () => consumer.consume(grant, approvalRequest({ callId: 'wrong' }), NOW),
    ERROR_CODES.APPROVAL_MISMATCH,
  )
  const consumed = consumer.consume(grant, approvalRequest(), NOW + 1)
  assert.equal(consumed.approvalRequestId, grant.approvalRequestId)
  assert.equal(consumed.consumedAt, NOW + 1)
})

test('claim-stage approval may omit leaseId but action-stage approval may not', () => {
  const { leaseId: _leaseId, ...grant } = approvalGrant()
  const consumer = new ApprovalGrantConsumer()
  const consumed = consumer.consume(grant, approvalRequest({ leaseId: undefined, stage: 'claim' }), NOW)
  assert.equal(consumed.leaseId, undefined)

  const actionConsumer = new ApprovalGrantConsumer()
  expectApprovalError(
    () => actionConsumer.consume(grant, approvalRequest({ leaseId: undefined, stage: 'action' }), NOW),
    ERROR_CODES.APPROVAL_MISMATCH,
  )
})

test('approval TTL accepts exactly 60 seconds and rejects one millisecond more', () => {
  const grant = approvalGrant()
  assert.equal(validateApprovalGrant(grant).expiresAt, grant.expiresAt)
  assert.equal(validateApprovalGrant({ ...grant, expiresAt: grant.createdAt + 60_000 }).expiresAt, grant.createdAt + 60_000)
  assert.throws(
    () => validateApprovalGrant({ ...grant, expiresAt: grant.createdAt + 60_001 }),
    error => error?.code === ERROR_CODES.INVALID_MESSAGE,
  )
})

test('approval cannot be consumed before its creation time', () => {
  const consumer = new ApprovalGrantConsumer()
  const grant = approvalGrant({ createdAt: NOW + 1, expiresAt: NOW + 60_001 })
  expectApprovalError(() => consumer.consume(grant, approvalRequest(), NOW), ERROR_CODES.APPROVAL_MISMATCH)
})

test('only an authoritative shared-consumer token can satisfy origin policy', () => {
  const used = new Set()
  const replayStore = {
    tryConsume(approvalRequestId, nonce) {
      const key = `${approvalRequestId}:${nonce}`
      if (used.has(key)) return false
      used.add(key)
      return true
    },
  }
  const first = new ApprovalGrantConsumer({ consumerId: 'native-host-authority', replayStore })
  const grant = approvalGrant()
  const token = first.consume(grant, approvalRequest(), NOW)
  assert.equal(token.authority, true)
  assert.equal(token.replayScope, 'shared')
  assert.equal(evaluateOrigin('https://example.com', 'read', [token], NOW, [], 1).kind, 'allow')

  const second = new ApprovalGrantConsumer({ consumerId: 'native-host-authority', replayStore })
  expectApprovalError(
    () => second.consume(grant, approvalRequest(), NOW + 1),
    ERROR_CODES.APPROVAL_REPLAYED,
  )

  const processToken = new ApprovalGrantConsumer().consume(approvalGrant({ approvalRequestId: 'approval-2', nonce: `${'B'.repeat(42)}E` }), approvalRequest({ approvalRequestId: 'approval-2', nonce: `${'B'.repeat(42)}E` }), NOW)
  assert.notEqual(evaluateOrigin('https://example.com', 'read', [processToken], NOW, [], 1).kind, 'allow')
})

