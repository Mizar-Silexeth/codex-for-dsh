import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ApprovalGrantConsumer,
  makeErrorResponse,
  makeNotification,
  makeRequest,
  makeResponse,
  parseEnvelope,
  validateNotification,
  validateRequest,
  validateResponse,
  validateStrictJson,
} from '../src/protocol.js'
import { PROTOCOL_VERSION } from '../src/constants.js'
import { validateMethodResponse } from '../src/vendor/contracts/browser.js'
import { BridgeError } from '../src/errors.js'
import { sha256Hex, stableStringify } from '../src/util.js'

const now = 1_000_000

test('request envelope is strict about unknown fields and versions', () => {
  const request = makeRequest({ id: 'r1', method: 'tabs.list', connectionId: 'c1', data: {} })
  assert.deepEqual(validateRequest(request), request)
  assert.throws(() => validateRequest({ ...request, extra: true }), error => error.code === 'INVALID_MESSAGE')
  assert.throws(() => validateRequest({ ...request, params: { ...request.params, v: 'dsh.browser/2' } }), error => error.code === 'INVALID_MESSAGE')
})

test('response must contain exactly one of result or error', () => {
  const response = makeResponse('r1', { ok: true })
  assert.deepEqual(validateResponse(response), response)
  assert.throws(() => validateResponse({ jsonrpc: '2.0', id: 'r1' }), error => error.code === 'INVALID_MESSAGE')
  assert.throws(() => validateResponse({ jsonrpc: '2.0', id: 'r1', result: { v: PROTOCOL_VERSION, data: {} }, error: { code: 'INTERNAL', message: 'x', retryable: false } }), error => error.code === 'INVALID_MESSAGE')
})

test('notifications cannot carry an id', () => {
  const notification = makeNotification({ method: 'system.ping', connectionId: 'c1', data: { at: now } })
  assert.deepEqual(validateNotification(notification), notification)
  assert.throws(() => validateNotification({ ...notification, id: 'n1' }), error => error.code === 'INVALID_MESSAGE')
})

test('parseEnvelope distinguishes requests, responses, and notifications', () => {
  assert.equal(parseEnvelope(makeRequest({ id: 'r1', method: 'tabs.list', connectionId: 'c1', data: {} })).kind, 'request')
  assert.equal(parseEnvelope(makeResponse('r1', {})).kind, 'response')
  assert.equal(parseEnvelope(makeNotification({ method: 'system.ping', connectionId: 'c1', data: {} })).kind, 'notification')
})

test('strict JSON rejects undefined, non-finite numbers, cycles, and prototype pollution keys', () => {
  assert.throws(() => validateStrictJson({ value: undefined }), error => error.code === 'INVALID_MESSAGE')
  assert.throws(() => validateStrictJson({ value: Number.POSITIVE_INFINITY }), error => error.code === 'INVALID_MESSAGE')
  const cyclic = {}
  cyclic.self = cyclic
  assert.throws(() => validateStrictJson(cyclic), error => error.code === 'INVALID_MESSAGE')
  assert.throws(() => validateStrictJson(JSON.parse('{"__proto__":{"polluted":true}}')), error => error.code === 'INVALID_MESSAGE')
})

test('approval grant is bound to session, call, origin, capabilities, and action hash', async () => {
  const data = {
    browserId: 'browser-1',
    tabKey: 'tab-1',
    expectedOrigin: 'https://example.com',
    requestedCapabilities: ['read', 'interact'],
  }
  const actionHash = `sha256:${await sha256Hex(stableStringify({ method: 'tabs.claim', data }))}`
  const grant = {
    approvalRequestId: 'approval-1',
    sessionId: 'session-1',
    callId: 'call-1',
    tabKey: 'tab-1',
    origin: 'https://example.com',
    capabilities: ['read', 'interact'],
    actionHash,
    nonce: 'A'.repeat(43),
    createdAt: now,
    expiresAt: now + 1_000,
    singleUse: true,
    policyVersion: 1,
  }
  const request = {
    method: 'tabs.claim',
    sessionId: 'session-1',
    callId: 'call-1',
    expectedOrigin: data.expectedOrigin,
    requestedCapabilities: data.requestedCapabilities,
    data: { ...data, approvalGrant: grant },
  }
  const consumer = new ApprovalGrantConsumer(() => now)
  const consumed = await consumer.consume(grant, request, now)
  assert.equal(consumed.approvalRequestId, grant.approvalRequestId)
  assert.equal(consumed.consumedAt, now)
  assert.equal(consumed.singleUse, true)
  await assert.rejects(() => consumer.consume(grant, request, now), error => error.code === 'APPROVAL_REPLAYED')
  await assert.rejects(() => consumer.consume({ ...grant, nonce: `${'A'.repeat(42)}Q`, actionHash: `sha256:${'0'.repeat(64)}` }, request, now), error => error.code === 'APPROVAL_MISMATCH')
})

test('protocol errors use known codes', () => {
  const response = makeErrorResponse('r1', new BridgeError('POLICY_DENIED', 'Denied'))
  assert.equal(response.error.code, 'POLICY_DENIED')
  assert.throws(() => validateResponse({ jsonrpc: '2.0', id: 'r1', error: { code: 'MADE_UP', message: 'x', retryable: false } }), error => error.code === 'INVALID_MESSAGE')
})

test('contracts method response shapes match extension outputs', () => {
  const lease = {
    leaseId: 'lease-1',
    tabKey: 'tab-1',
    browserId: 'browser-1',
    sessionId: 'session-1',
    owner: 'dsh',
    state: 'claimed',
    fence: 1,
    origin: 'https://example.com',
    capabilities: ['read'],
    policyVersion: 1,
    createdAt: now,
    expiresAt: now + 1_000,
    lastHeartbeatAt: now,
  }
  assert.deepEqual(validateMethodResponse('tabs.claim', makeResponse('r1', { lease })).result.data, { lease })
  assert.deepEqual(validateMethodResponse('tabs.navigate', makeResponse('r1', { lease })).result.data, { lease })
  assert.deepEqual(validateMethodResponse('tabs.act', makeResponse('r1', { ok: true })).result.data, { ok: true })
  assert.deepEqual(validateMethodResponse('tabs.release', makeResponse('r1', { released: true })).result.data, { released: true })
  const asset = {
    assetId: 'asset-1',
    name: 'screenshot.jpg',
    mime: 'image/jpeg',
    bytes: 10,
    sha256: 'a'.repeat(64),
    createdAt: now,
    expiresAt: now + 1_000,
  }
  assert.deepEqual(validateMethodResponse('tabs.screenshot', makeResponse('r1', { asset })).result.data, { asset })
})
