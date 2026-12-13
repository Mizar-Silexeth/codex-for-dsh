import { PROTOCOL_VERSION } from '../src/index.ts'

export const NOW = 1_700_000_000_000

export function request(overrides = {}) {
  return {
    jsonrpc: '2.0',
    id: 'req-1',
    method: 'tabs.snapshot',
    params: {
      v: PROTOCOL_VERSION,
      connectionId: 'conn-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      callId: 'call-1',
      deadlineMs: 5000,
      data: { leaseId: 'lease-1', fence: 1 },
    },
    ...overrides,
  }
}

export function originGrant(overrides = {}) {
  return {
    grantId: 'grant-1',
    origin: 'https://example.com',
    capabilities: ['read', 'interact'],
    scope: 'user-persistent',
    sessionId: 'session-1',
    createdAt: NOW - 1000,
    expiresAt: NOW + 60_000,
    singleUse: false,
    policyVersion: 1,
    ...overrides,
  }
}

export function lease(overrides = {}) {
  return {
    leaseId: 'lease-1',
    tabKey: 'tab-key-1',
    browserId: 'browser-1',
    sessionId: 'session-1',
    owner: 'dsh',
    state: 'attached',
    fence: 3,
    origin: 'https://example.com',
    capabilities: ['read', 'interact'],
    policyVersion: 1,
    createdAt: NOW - 2000,
    expiresAt: NOW + 60_000,
    lastHeartbeatAt: NOW - 100,
    ...overrides,
  }
}

export function approvalGrant(overrides = {}) {
  return {
    approvalRequestId: 'approval-1',
    sessionId: 'session-1',
    callId: 'call-1',
    tabKey: 'tab-key-1',
    leaseId: 'lease-1',
    origin: 'https://example.com',
    capabilities: ['read', 'interact'],
    actionHash: `sha256:${'a'.repeat(64)}`,
    nonce: 'A'.repeat(43),
    createdAt: NOW - 1000,
    expiresAt: NOW + 59_000,
    singleUse: true,
    policyVersion: 1,
    ...overrides,
  }
}

export function approvalRequest(overrides = {}) {
  const { singleUse: _singleUse, ...grant } = approvalGrant()
  return { ...grant, stage: 'action', ...overrides }
}
