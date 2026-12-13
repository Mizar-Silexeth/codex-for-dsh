import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ERROR_CODES,
  MAX_ASSET_BYTES,
  MAX_SNAPSHOT_CHARS,
  MAX_SNAPSHOT_NODES,
  PROTOCOL_VERSION,
  SchemaValidationError,
  isRetryableErrorCode,
  parseEnvelope,
  validateApprovalGrant,
  validateAssetRef,
  validateEnvelope,
  validateNotification,
  validateOriginGrant,
  validatePageSnapshot,
  validateRequest,
  validateResponse,
  validateTabLease,
} from '../src/index.ts'
import { approvalGrant, lease, originGrant, request } from './helpers.mjs'

function expectSchemaError(callback, path) {
  assert.throws(callback, error => {
    assert.ok(error instanceof SchemaValidationError)
    assert.equal(error.code, ERROR_CODES.INVALID_MESSAGE)
    if (path) assert.equal(error.path, path)
    return true
  })
}

test('request envelope accepts the canonical P1 shape', () => {
  const value = request()
  assert.deepEqual(validateRequest(value), value)
  assert.equal(validateRequest(value).params.v, PROTOCOL_VERSION)
})

test('request envelope rejects unknown fields and missing data', () => {
  expectSchemaError(() => validateRequest({ ...request(), extra: true }), '$.extra')
  const value = request()
  delete value.params.data
  expectSchemaError(() => validateRequest(value), '$.params.data')
})

test('request envelope rejects wrong version and invalid deadline', () => {
  const wrongVersion = request()
  wrongVersion.params.v = 'dsh.browser/2'
  expectSchemaError(() => validateRequest(wrongVersion), '$.params.v')
  const invalidDeadline = request()
  invalidDeadline.params.deadlineMs = 0
  expectSchemaError(() => validateRequest(invalidDeadline), '$.params.deadlineMs')
})

test('request data must be lossless JSON', () => {
  const undefinedData = request()
  undefinedData.params.data = undefined
  expectSchemaError(() => validateRequest(undefinedData), '$.params.data')
  const unsafeNumber = request()
  unsafeNumber.params.data = { value: Number.MAX_SAFE_INTEGER + 1 }
  expectSchemaError(() => validateRequest(unsafeNumber), '$.params.data')
})

test('response envelope accepts result or error but not both', () => {
  const result = { jsonrpc: '2.0', id: 'req-1', result: { v: PROTOCOL_VERSION, data: { ok: true } } }
  assert.deepEqual(validateResponse(result), result)
  const error = {
    jsonrpc: '2.0',
    id: 'req-1',
    error: { code: ERROR_CODES.POLICY_DENIED, message: 'blocked', retryable: false },
  }
  assert.deepEqual(validateResponse(error), error)
  expectSchemaError(() => validateResponse({ ...result, error: error.error }), '$')
  expectSchemaError(() => validateResponse({ jsonrpc: '2.0', id: 'req-1' }), '$')
})

test('response error codes are strict and retryability is centralized', () => {
  const value = {
    jsonrpc: '2.0',
    id: 'req-1',
    error: { code: 'NOT_A_REAL_CODE', message: 'bad', retryable: false },
  }
  expectSchemaError(() => validateResponse(value), '$.error.code')
  assert.equal(isRetryableErrorCode(ERROR_CODES.HOST_UNAVAILABLE), true)
  assert.equal(isRetryableErrorCode(ERROR_CODES.POLICY_DENIED), false)
})

test('notification envelope has no id and validates its params', () => {
  const value = {
    jsonrpc: '2.0',
    method: 'lease.revoked',
    params: { v: PROTOCOL_VERSION, connectionId: 'conn-1', data: { leaseId: 'lease-1' } },
  }
  assert.deepEqual(validateNotification(value), value)
  expectSchemaError(() => validateNotification({ ...value, id: 'req-1' }), '$.id')
})

test('parseEnvelope discriminates all three envelope kinds', () => {
  assert.equal(parseEnvelope(request()).method, 'tabs.snapshot')
  assert.equal(parseEnvelope({ jsonrpc: '2.0', id: 'req-1', result: { v: PROTOCOL_VERSION, data: {} } }).id, 'req-1')
  assert.equal(parseEnvelope({
    jsonrpc: '2.0',
    method: 'lease.revoked',
    params: { v: PROTOCOL_VERSION, connectionId: 'conn-1', data: {} },
  }).method, 'lease.revoked')
  assert.equal(validateEnvelope(request()), true)
  assert.equal(validateEnvelope({ jsonrpc: '2.0' }), false)
})

test('origin grant schema enforces canonical origin and scope consistency', () => {
  assert.deepEqual(validateOriginGrant(originGrant()), originGrant())
  expectSchemaError(() => validateOriginGrant(originGrant({ origin: 'https://EXAMPLE.com' })), '$.origin')
  expectSchemaError(() => validateOriginGrant(originGrant({ scope: 'approval-once', singleUse: false })), '$.singleUse')
})

test('lease schema rejects zero fence and non-canonical origin', () => {
  assert.deepEqual(validateTabLease(lease()), lease())
  expectSchemaError(() => validateTabLease(lease({ fence: 0 })), '$.fence')
  expectSchemaError(() => validateTabLease(lease({ origin: 'file:///tmp/a' })), '$.origin')
})

test('snapshot schema enforces node and visible-text budgets', () => {
  const snapshot = {
    snapshotId: 'snapshot-1',
    leaseId: 'lease-1',
    fence: 3,
    documentKey: 'doc-1',
    frameId: 'frame-1',
    loaderId: 'loader-1',
    origin: 'https://example.com',
    revision: 1,
    nodes: [{ nodeId: 'n1', name: 'hello', frameId: 'frame-1', credential: false }],
    truncated: false,
    createdAt: 1,
    expiresAt: 2,
  }
  assert.deepEqual(validatePageSnapshot(snapshot), snapshot)
  expectSchemaError(() => validatePageSnapshot({
    ...snapshot,
    nodes: Array.from({ length: MAX_SNAPSHOT_NODES + 1 }, (_, index) => ({
      nodeId: `n${index}`,
      frameId: 'frame-1',
      credential: false,
    })),
  }), '$.nodes')
  expectSchemaError(() => validatePageSnapshot({
    ...snapshot,
    nodes: Array.from({ length: Math.floor(MAX_SNAPSHOT_CHARS / 160) + 1 }, (_, index) => ({
      nodeId: `n${index}`,
      name: 'x'.repeat(160),
      frameId: 'frame-1',
      credential: false,
    })),
  }), '$.nodes')
})

test('asset schema enforces byte budget and sha256 shape', () => {
  const asset = {
    assetId: 'asset-1',
    name: 'screen.png',
    mime: 'image/png',
    bytes: 1024,
    sha256: 'a'.repeat(64),
    createdAt: 1,
    expiresAt: 2,
  }
  assert.deepEqual(validateAssetRef(asset), asset)
  expectSchemaError(() => validateAssetRef({ ...asset, bytes: MAX_ASSET_BYTES + 1 }), '$.bytes')
  expectSchemaError(() => validateAssetRef({ ...asset, sha256: 'not-a-hash' }), '$.sha256')
})

test('approval grant schema requires singleUse true', () => {
  assert.deepEqual(validateApprovalGrant(approvalGrant()), approvalGrant())
  expectSchemaError(() => validateApprovalGrant(approvalGrant({ singleUse: false })), '$.singleUse')
})

test('credential nodes allow harmless metadata but reject sensitive attributes independently', () => {
  const snapshot = {
    snapshotId: 'snapshot-1',
    leaseId: 'lease-1',
    fence: 1,
    documentKey: 'doc-1',
    frameId: 'frame-1',
    loaderId: 'loader-1',
    origin: 'https://example.com',
    revision: 1,
    nodes: [{ nodeId: 'n1', attributes: { type: 'password' }, frameId: 'frame-1', credential: true }],
    truncated: false,
    createdAt: 1,
    expiresAt: 2,
  }
  assert.deepEqual(validatePageSnapshot(snapshot), snapshot)
  expectSchemaError(() => validatePageSnapshot({
    ...snapshot,
    nodes: [{ nodeId: 'n1', attributes: { autocomplete: 'current-password' }, frameId: 'frame-1', credential: true }],
  }), '$.attributes.autocomplete')
})
