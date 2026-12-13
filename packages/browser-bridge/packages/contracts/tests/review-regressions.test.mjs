import test from 'node:test'
import assert from 'node:assert/strict'

import * as contracts from '../src/index.ts'
import { NOW, approvalGrant, lease, originGrant, request } from './helpers.mjs'

function throwsCode(callback, code) {
  assert.throws(callback, error => {
    assert.equal(error?.code, code)
    return true
  })
}

test('CR-P0-01: raw approval-once origin grants are never reusable', () => {
  const grant = originGrant({
    scope: 'approval-once',
    singleUse: true,
    approvalRequestId: 'approval-1',
  })
  const first = contracts.evaluateOrigin('https://example.com', 'read', [grant], NOW, [], 1)
  const second = contracts.evaluateOrigin('https://example.com', 'read', [grant], NOW, [], 1)
  assert.equal(first.kind, 'deny')
  assert.equal(second.kind, 'deny')
})

test('CR-P0-02: lease commands reject a stale policyVersion', () => {
  const current = lease({ policyVersion: 1 })
  throwsCode(() => contracts.validateLeaseCommand(current, {
    leaseId: current.leaseId,
    fence: current.fence,
    policyVersion: 2,
  }, NOW), contracts.ERROR_CODES.POLICY_VERSION_MISMATCH)
})

test('CR-P0-02: navigate and reconnect cannot expand lease capabilities', () => {
  const current = lease({ capabilities: ['read'] })
  throwsCode(
    () => contracts.transition(current, 'navigate', NOW, { capabilities: ['read', 'upload', 'fullCdp'] }),
    contracts.ERROR_CODES.CAPABILITY_DENIED,
  )
  throwsCode(
    () => contracts.transition(current, 'reconnect', NOW, { capabilities: ['read', 'upload'] }),
    contracts.ERROR_CODES.CAPABILITY_DENIED,
  )
  const tightened = contracts.transition(current, 'navigate', NOW, { capabilities: ['read'] })
  assert.deepEqual(tightened.capabilities, ['read'])
})

test('CR-P0-03: credential nodes reject plaintext name/value and sensitive attributes', () => {
  const snapshot = {
    snapshotId: 'snapshot-1',
    leaseId: 'lease-1',
    fence: 1,
    documentKey: 'doc-1',
    frameId: 'frame-1',
    loaderId: 'loader-1',
    origin: 'https://example.com',
    revision: 1,
    nodes: [{
      nodeId: 'n1',
      name: 'secret-user',
      value: 'secret-value',
      attributes: { password: 'secret-password' },
      frameId: 'frame-1',
      credential: true,
    }],
    truncated: false,
    createdAt: 1,
    expiresAt: 2,
  }
  throwsCode(() => contracts.validatePageSnapshot(snapshot), contracts.ERROR_CODES.INVALID_MESSAGE)
})

test('CR-P1-01: policyVersion is supplied by the caller and version 2 grants work', () => {
  const grant = originGrant({ policyVersion: 2 })
  const decision = contracts.evaluateOrigin('https://example.com', 'read', [grant], NOW, [], 2)
  assert.equal(decision.kind, 'allow')
  const stale = contracts.evaluateOrigin('https://example.com', 'read', [grant], NOW, [], 1)
  assert.equal(stale.kind, 'ask')
})

test('CR-P1-04: approval grants enforce nonce/actionHash strength and maximum TTL', () => {
  throwsCode(
    () => contracts.validateApprovalGrant(approvalGrant({ nonce: 'weak' })),
    contracts.ERROR_CODES.INVALID_MESSAGE,
  )
  throwsCode(
    () => contracts.validateApprovalGrant(approvalGrant({ actionHash: 'sha256:abc123' })),
    contracts.ERROR_CODES.INVALID_MESSAGE,
  )
  throwsCode(
    () => contracts.validateApprovalGrant({
      ...approvalGrant({ nonce: 'A'.repeat(43), actionHash: `sha256:${'a'.repeat(64)}` }),
      createdAt: undefined,
      expiresAt: NOW + 24 * 60 * 60 * 1000,
    }),
    contracts.ERROR_CODES.INVALID_MESSAGE,
  )
})

test('CR-P1-05: retryable must match the error-code table', () => {
  const response = {
    jsonrpc: '2.0',
    id: 'req-1',
    error: { code: contracts.ERROR_CODES.POLICY_DENIED, message: 'blocked', retryable: true },
  }
  throwsCode(() => contracts.validateResponse(response), contracts.ERROR_CODES.INVALID_MESSAGE)
})

test('CR-P1-05: snapshot character budget includes role and attributes', () => {
  const snapshot = {
    snapshotId: 'snapshot-1',
    leaseId: 'lease-1',
    fence: 1,
    documentKey: 'doc-1',
    frameId: 'frame-1',
    loaderId: 'loader-1',
    origin: 'https://example.com',
    revision: 1,
    nodes: [{
      nodeId: 'n1',
      role: 'button',
      attributes: Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`data-${index}`, 'x'.repeat(4000)])),
      frameId: 'frame-1',
      credential: false,
    }],
    truncated: false,
    createdAt: 1,
    expiresAt: 2,
  }
  throwsCode(() => contracts.validatePageSnapshot(snapshot), contracts.ERROR_CODES.INVALID_MESSAGE)
})

test('CR-P1-05: asset names and MIME types are restricted', () => {
  const asset = {
    assetId: 'asset-1',
    name: '../../evil.sh',
    mime: 'application/x-sh',
    bytes: 1,
    sha256: 'a'.repeat(64),
    createdAt: 1,
    expiresAt: 2,
  }
  throwsCode(() => contracts.validateAssetRef(asset), contracts.ERROR_CODES.INVALID_MESSAGE)
})

test('CR-P1-05: protocol limits and request deadlines have hard ceilings', () => {
  throwsCode(() => contracts.validateProtocolLimits({
    maxFrameBytes: Number.MAX_SAFE_INTEGER,
    maxTabsPerSession: Number.MAX_SAFE_INTEGER,
    maxSnapshotNodes: Number.MAX_SAFE_INTEGER,
    maxSnapshotChars: Number.MAX_SAFE_INTEGER,
    maxAssetBytes: Number.MAX_SAFE_INTEGER,
    heartbeatIntervalMs: Number.MAX_SAFE_INTEGER,
    heartbeatTimeoutMs: Number.MAX_SAFE_INTEGER,
  }), contracts.ERROR_CODES.INVALID_MESSAGE)
  const value = request()
  value.params.deadlineMs = Number.MAX_SAFE_INTEGER
  throwsCode(() => contracts.validateRequest(value), contracts.ERROR_CODES.INVALID_MESSAGE)
})

test('CR-P1-08: framing supports explicit endian adaptation', () => {
  const value = { ok: true }
  const frame = contracts.encodeFrame(value, 'big')
  assert.equal(new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0, false), frame.length - 4)
  assert.deepEqual(new contracts.FrameDecoder({ byteOrder: 'big' }).push(frame), [value])
})

test('CR-P1-08: decoder bounds input memory before concatenation', () => {
  const decoder = new contracts.FrameDecoder({ maxChunkBytes: 4 })
  throwsCode(() => decoder.push(Buffer.alloc(5)), contracts.ERROR_CODES.INPUT_TOO_LARGE)
})

test('CR-P1-02: browser source and dist entries are importable without Node globals', async () => {
  const browser = await import('../src/browser.ts')
  assert.equal(browser.PROTOCOL_VERSION, contracts.PROTOCOL_VERSION)
  assert.equal(typeof browser.validateRequest, 'function')
  assert.equal(typeof browser.encodeFrameBytes, 'function')

  const built = await import('../dist/browser.js')
  const frame = built.encodeFrameBytes({ ok: true })
  assert.equal(frame instanceof Uint8Array, true)
  assert.equal(Buffer.isBuffer(frame), false)
  assert.deepEqual(new built.FrameDecoder().push(frame), [{ ok: true }])
})

test('CR-P1-08: native-endian framing round-trips on the current platform', () => {
  const value = { ok: true }
  const frame = contracts.encodeFrame(value, 'native')
  assert.deepEqual(new contracts.FrameDecoder({ byteOrder: 'native' }).push(frame), [value])
})

test('CR-P1-03: P1 method registry and method validation are exported', () => {
  assert.equal(typeof contracts.METHODS, 'object')
  assert.equal(typeof contracts.validateMethodRequest, 'function')
  assert.equal(typeof contracts.validateMethodResponse, 'function')
  assert.ok(contracts.METHODS['tabs.claim'])
  assert.ok(contracts.METHODS['tabs.navigate'])
  assert.ok(contracts.METHODS['tabs.act'])
  assert.ok(contracts.METHODS['cdp.send'])
  assert.ok(contracts.METHODS['assets.put'])
})
