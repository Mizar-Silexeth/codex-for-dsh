import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ERROR_CODES,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_ASSET_BYTES,
  MAX_FRAME_BYTES,
  MAX_SNAPSHOT_CHARS,
  MAX_SNAPSHOT_NODES,
  MAX_TABS_PER_SESSION,
  METHODS,
  P1_METHOD_NAMES,
  PROTOCOL_VERSION,
  validateMethodNotification,
  validateMethodRequest,
  validateMethodResponse,
} from '../src/index.ts'
import { request } from './helpers.mjs'

function methodRequest(method, data, params = {}) {
  const value = request()
  value.method = method
  value.params = { ...value.params, data, ...params }
  return value
}

function expectInvalid(callback) {
  assert.throws(callback, error => error?.code === ERROR_CODES.INVALID_MESSAGE)
}

test('method registry covers the P1 RPC surface with security metadata', () => {
  for (const name of [
    'system.hello', 'browsers.list', 'tabs.list', 'tabs.claim', 'tabs.release',
    'tabs.navigate', 'tabs.snapshot', 'tabs.act', 'tabs.screenshot', 'policy.get',
    'policy.grantOnce', 'policy.revoke', 'assets.put', 'assets.delete', 'cdp.send',
  ]) {
    assert.ok(METHODS[name], name)
  }
  assert.ok(P1_METHOD_NAMES.includes('tabs.claim'))
  assert.equal(METHODS['cdp.send'].enabledByDefault, false)
  assert.equal(METHODS['cdp.send'].capability, 'fullCdp')
  assert.equal(METHODS['tabs.act'].idempotent, false)
})

test('tabs.claim validates origin capabilities and required call identity', () => {
  const value = methodRequest('tabs.claim', {
    browserId: 'browser-1',
    tabKey: 'tab-key-1',
    expectedOrigin: 'https://example.com',
    requestedCapabilities: ['read', 'interact'],
  })
  assert.equal(validateMethodRequest('tabs.claim', value).method, 'tabs.claim')
  expectInvalid(() => validateMethodRequest('tabs.claim', methodRequest('tabs.claim', {
    browserId: 'browser-1',
    tabKey: 'tab-key-1',
    expectedOrigin: 'https://example.com',
    requestedCapabilities: ['read'],
    unexpected: true,
  })))
  expectInvalid(() => validateMethodRequest('tabs.claim', methodRequest('tabs.claim', {
    browserId: 'browser-1',
    tabKey: 'tab-key-1',
    expectedOrigin: 'https://example.com',
    requestedCapabilities: ['read'],
  }, { callId: undefined })))
})

test('tabs.navigate validates both current and target origins', () => {
  const value = methodRequest('tabs.navigate', {
    leaseId: 'lease-1',
    fence: 1,
    expectedOrigin: 'https://example.com',
    url: 'https://next.example/path',
    targetOrigin: 'https://next.example',
  })
  assert.equal(validateMethodRequest('tabs.navigate', value).params.data.targetOrigin, 'https://next.example')
  expectInvalid(() => validateMethodRequest('tabs.navigate', methodRequest('tabs.navigate', {
    leaseId: 'lease-1',
    fence: 1,
    expectedOrigin: 'https://example.com',
    url: 'https://next.example/path',
  })))
})

test('tabs.act enforces action-specific fields', () => {
  const value = methodRequest('tabs.act', {
    leaseId: 'lease-1',
    fence: 1,
    snapshotId: 'snapshot-1',
    nodeId: 'node-1',
    action: 'type',
    text: 'hello',
  })
  assert.equal(validateMethodRequest('tabs.act', value).params.data.text, 'hello')
  expectInvalid(() => validateMethodRequest('tabs.act', methodRequest('tabs.act', {
    leaseId: 'lease-1',
    fence: 1,
    snapshotId: 'snapshot-1',
    nodeId: 'node-1',
    action: 'type',
  })))
})

test('cdp.send rejects methods outside the default allowlist', () => {
  const base = {
    leaseId: 'lease-1',
    fence: 1,
    expectedOrigin: 'https://example.com',
    target: { sessionId: 'cdp-session-1' },
    commandParams: {},
  }
  assert.equal(validateMethodRequest('cdp.send', methodRequest('cdp.send', {
    ...base,
    method: 'Page.captureScreenshot',
  })).params.data.method, 'Page.captureScreenshot')
  expectInvalid(() => validateMethodRequest('cdp.send', methodRequest('cdp.send', {
    ...base,
    method: 'Runtime.evaluate',
  })))
})

test('assets.put reuses asset name MIME and size restrictions', () => {
  const base = {
    leaseId: 'lease-1',
    fence: 1,
    name: 'screen.png',
    mime: 'image/png',
    bytes: 1024,
    sha256: 'a'.repeat(64),
  }
  assert.equal(validateMethodRequest('assets.put', methodRequest('assets.put', base)).params.data.name, 'screen.png')
  expectInvalid(() => validateMethodRequest('assets.put', methodRequest('assets.put', { ...base, name: '../evil.sh' })))
  expectInvalid(() => validateMethodRequest('assets.put', methodRequest('assets.put', { ...base, bytes: MAX_ASSET_BYTES + 1 })))
})

test('method response schemas validate handshake limits and snapshots', () => {
  const hello = validateMethodResponse('system.hello', {
    jsonrpc: '2.0',
    id: 'hello-1',
    result: {
      v: PROTOCOL_VERSION,
      data: {
        connectionId: 'conn-1',
        daemonInstanceId: 'daemon-1',
        serverNonce: 'nonce',
        policyVersion: 2,
        limits: {
          maxFrameBytes: MAX_FRAME_BYTES,
          maxTabsPerSession: MAX_TABS_PER_SESSION,
          maxSnapshotNodes: MAX_SNAPSHOT_NODES,
          maxSnapshotChars: MAX_SNAPSHOT_CHARS,
          maxAssetBytes: MAX_ASSET_BYTES,
          heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
          heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS,
        },
      },
    },
  })
  assert.equal(hello.result.data.policyVersion, 2)

  const snapshot = validateMethodResponse('tabs.snapshot', {
    jsonrpc: '2.0',
    id: 'req-1',
    result: {
      v: PROTOCOL_VERSION,
      data: {
        leaseId: 'lease-1',
        fence: 1,
        snapshot: {
          snapshotId: 'snapshot-1',
          leaseId: 'lease-1',
          fence: 1,
          documentKey: 'doc-1',
          frameId: 'frame-1',
          loaderId: 'loader-1',
          origin: 'https://example.com',
          revision: 1,
          nodes: [],
          truncated: false,
          createdAt: 1,
          expiresAt: 2,
        },
      },
    },
  })
  assert.equal(snapshot.result.data.snapshot.snapshotId, 'snapshot-1')
})

test('method notification schema validates lease revocation identity', () => {
  const notification = validateMethodNotification('lease.revoked', {
    jsonrpc: '2.0',
    method: 'lease.revoked',
    params: {
      v: PROTOCOL_VERSION,
      connectionId: 'conn-1',
      data: { leaseId: 'lease-1', fence: 2, reason: 'policy-revoked' },
    },
  })
  assert.equal(notification.params.data.fence, 2)
})

test('system ping and pong notifications require empty data', () => {
  for (const method of ['system.ping', 'system.pong']) {
    const notification = {
      jsonrpc: '2.0',
      method,
      params: { v: PROTOCOL_VERSION, connectionId: 'conn-1', data: {} },
    }
    assert.equal(validateMethodNotification(method, notification).method, method)
    expectInvalid(() => validateMethodNotification(method, {
      ...notification,
      params: { ...notification.params, data: { unexpected: true } },
    }))
  }
})
