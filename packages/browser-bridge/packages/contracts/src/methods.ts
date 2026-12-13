import {
  CDP_METHOD_ALLOWLIST,
  MAX_ASSET_BYTES,
  PROTOCOL_VERSION,
  type AssetRef,
  type BrowserInfo,
  type Capability,
  type CdpEventPage,
  type NotificationEnvelope,
  type PageSnapshot,
  type RequestEnvelope,
  type ResponseEnvelope,
  type TabInfo,
  type TabLease,
} from './core.js'
import { isCanonicalOrigin, normalizeOrigin } from './policy.js'
import {
  SchemaValidationError,
  validateApprovalGrant,
  validateAssetRef,
  validateBrowserInfo,
  validateCdpEventPage,
  validateNotificationEnvelope,
  validateOriginGrant,
  validatePageSnapshot,
  validateProtocolLimits,
  validateRequestEnvelope,
  validateResponseEnvelope,
  validateTabInfo,
  validateTabLease,
} from './schema.js'

export type MethodDirection = 'dsh-to-host' | 'host-to-dsh' | 'bidirectional'
export type RequestParamName = 'sessionId' | 'turnId' | 'callId' | 'deadlineMs'

export interface MethodDefinition {
  name: string
  direction: MethodDirection
  capability?: Capability
  idempotent: boolean
  enabledByDefault: boolean
  requiredParams: readonly RequestParamName[]
  request: (data: unknown) => unknown
  response: (data: unknown) => unknown
  notification?: (data: unknown) => unknown
}

function fail(path: string, message: string): never {
  throw new SchemaValidationError(path, message)
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(path, 'must be an object')
  return value as Record<string, unknown>
}

function exact(value: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const object = record(value, path)
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(object)) if (!allowed.has(key)) fail(`${path}.${key}`, 'unknown field')
  for (const key of required) if (!Object.hasOwn(object, key)) fail(`${path}.${key}`, 'required field is missing')
  return object
}

function string(value: unknown, path: string, max = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) fail(path, 'must be a non-empty bounded string')
  return value
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'must be a boolean')
  return value
}

function integer(value: unknown, path: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) fail(path, 'must be a safe integer')
  return value
}

function json(value: unknown, path: string): unknown {
  if (value === undefined) fail(path, 'must be a JSON value')
  return value
}

function oneOf(value: unknown, path: string, values: readonly string[]): string {
  if (typeof value !== 'string' || !values.includes(value)) fail(path, `must be one of ${values.join(', ')}`)
  return value
}

function origin(value: unknown, path: string): string {
  const candidate = string(value, path, 2048)
  const normalized = normalizeOrigin(candidate)
  if (!normalized || !isCanonicalOrigin(normalized)) fail(path, 'must be an exact canonical HTTP(S) origin')
  return normalized
}

function capabilityList(value: unknown, path: string): Capability[] {
  if (!Array.isArray(value) || value.length === 0) fail(path, 'must be a non-empty array')
  const allowed = new Set(['read', 'interact', 'navigate', 'screenshot', 'download', 'upload', 'fullCdp'])
  const seen = new Set<string>()
  return value.map((item, index) => {
    const capability = oneOf(item, `${path}[${index}]`, [...allowed]) as Capability
    if (seen.has(capability)) fail(`${path}[${index}]`, 'duplicate capability')
    seen.add(capability)
    return capability
  })
}

function emptyData(value: unknown): Record<string, unknown> {
  return exact(value, '$.data', [])
}

function tabsListRequest(value: unknown): Record<string, unknown> {
  const object = exact(value, '$.data', [], ['browserId'])
  return object.browserId === undefined ? {} : { browserId: string(object.browserId, '$.data.browserId', 1024) }
}

function leaseRef(value: unknown, path = '$.data'): { leaseId: string; fence: number } {
  const object = record(value, path)
  return { leaseId: string(object.leaseId, `${path}.leaseId`, 1024), fence: integer(object.fence, `${path}.fence`, 1) }
}

function strictLeaseRef(value: unknown): { leaseId: string; fence: number } {
  exact(value, '$.data', ['leaseId', 'fence'])
  return leaseRef(value)
}

function helloRequest(value: unknown): Record<string, unknown> {
  const object = exact(value, '$.data', [
    'role', 'clientNonce', 'protocolVersions', 'clientVersion',
  ], [
    'capabilityToken', 'bootstrapSecret', 'extensionId', 'browser', 'browserBootId',
    'extensionInstanceId', 'parentPid', 'pid', 'auditToken',
  ])
  const role = oneOf(object.role, '$.data.role', ['chromium', 'dsh'])
  if (!Array.isArray(object.protocolVersions) || !object.protocolVersions.includes(PROTOCOL_VERSION)) {
    fail('$.data.protocolVersions', `must include ${PROTOCOL_VERSION}`)
  }
  if (role === 'dsh' && typeof object.bootstrapSecret !== 'string') fail('$.data.bootstrapSecret', 'required for dsh role')
  if (role === 'chromium' && typeof object.capabilityToken !== 'string') fail('$.data.capabilityToken', 'required for chromium role')
  return {
    role,
    clientNonce: string(object.clientNonce, '$.data.clientNonce', 1024),
    protocolVersions: object.protocolVersions.map((item, index) => string(item, `$.data.protocolVersions[${index}]`, 64)),
    clientVersion: string(object.clientVersion, '$.data.clientVersion', 64),
    ...(object.capabilityToken === undefined ? {} : { capabilityToken: string(object.capabilityToken, '$.data.capabilityToken', 1024) }),
    ...(object.bootstrapSecret === undefined ? {} : { bootstrapSecret: string(object.bootstrapSecret, '$.data.bootstrapSecret', 1024) }),
    ...(object.extensionId === undefined ? {} : { extensionId: string(object.extensionId, '$.data.extensionId', 1024) }),
    ...(object.browser === undefined ? {} : { browser: string(object.browser, '$.data.browser', 64) }),
    ...(object.browserBootId === undefined ? {} : { browserBootId: string(object.browserBootId, '$.data.browserBootId', 1024) }),
    ...(object.extensionInstanceId === undefined ? {} : { extensionInstanceId: string(object.extensionInstanceId, '$.data.extensionInstanceId', 1024) }),
    ...(object.parentPid === undefined ? {} : { parentPid: integer(object.parentPid, '$.data.parentPid', 1) }),
    ...(object.pid === undefined ? {} : { pid: integer(object.pid, '$.data.pid', 1) }),
    ...(object.auditToken === undefined ? {} : { auditToken: string(object.auditToken, '$.data.auditToken', 1024) }),
  }
}

function welcomeResponse(value: unknown): Record<string, unknown> {
  const object = exact(value, '$.result.data', ['connectionId', 'daemonInstanceId', 'serverNonce', 'policyVersion', 'limits'])
  return {
    connectionId: string(object.connectionId, '$.result.data.connectionId', 1024),
    daemonInstanceId: string(object.daemonInstanceId, '$.result.data.daemonInstanceId', 1024),
    serverNonce: string(object.serverNonce, '$.result.data.serverNonce', 1024),
    policyVersion: integer(object.policyVersion, '$.result.data.policyVersion', 1),
    limits: validateProtocolLimits(object.limits),
  }
}

function claimRequest(value: unknown): Record<string, unknown> {
  const object = exact(value, '$.data', ['browserId', 'tabKey', 'expectedOrigin', 'requestedCapabilities'], ['approvalGrant'])
  return {
    browserId: string(object.browserId, '$.data.browserId', 1024),
    tabKey: string(object.tabKey, '$.data.tabKey', 1024),
    expectedOrigin: origin(object.expectedOrigin, '$.data.expectedOrigin'),
    requestedCapabilities: capabilityList(object.requestedCapabilities, '$.data.requestedCapabilities'),
    ...(object.approvalGrant === undefined ? {} : { approvalGrant: validateApprovalGrant(object.approvalGrant) }),
  }
}

function navigateRequest(value: unknown): Record<string, unknown> {
  const object = exact(value, '$.data', ['leaseId', 'fence', 'expectedOrigin', 'url', 'targetOrigin'])
  return {
    ...leaseRef(value),
    expectedOrigin: origin(object.expectedOrigin, '$.data.expectedOrigin'),
    url: string(object.url, '$.data.url', 8192),
    targetOrigin: origin(object.targetOrigin, '$.data.targetOrigin'),
  }
}

function actRequest(value: unknown): Record<string, unknown> {
  const object = record(value, '$.data')
  const action = oneOf(object.action, '$.data.action', ['click', 'type', 'scroll', 'press'])
  if (action === 'click') {
    const item = exact(value, '$.data', ['leaseId', 'fence', 'snapshotId', 'nodeId', 'action'])
    return { ...leaseRef(value), snapshotId: string(item.snapshotId, '$.data.snapshotId', 1024), nodeId: string(item.nodeId, '$.data.nodeId', 1024), action }
  }
  if (action === 'type') {
    const item = exact(value, '$.data', ['leaseId', 'fence', 'snapshotId', 'nodeId', 'action', 'text'])
    return {
      ...leaseRef(value),
      snapshotId: string(item.snapshotId, '$.data.snapshotId', 1024),
      nodeId: string(item.nodeId, '$.data.nodeId', 1024),
      action,
      text: string(item.text, '$.data.text', 20_000),
    }
  }
  if (action === 'scroll') {
    const item = exact(value, '$.data', ['leaseId', 'fence', 'snapshotId', 'action', 'deltaX', 'deltaY'])
    return {
      ...leaseRef(value),
      snapshotId: string(item.snapshotId, '$.data.snapshotId', 1024),
      action,
      deltaX: integer(item.deltaX, '$.data.deltaX', -1_000_000),
      deltaY: integer(item.deltaY, '$.data.deltaY', -1_000_000),
    }
  }
  const item = exact(value, '$.data', ['leaseId', 'fence', 'snapshotId', 'action', 'key'])
  return {
    ...leaseRef(value),
    snapshotId: string(item.snapshotId, '$.data.snapshotId', 1024),
    action,
    key: string(item.key, '$.data.key', 128),
  }
}

function cdpSendRequest(value: unknown): Record<string, unknown> {
  const object = exact(value, '$.data', ['leaseId', 'fence', 'expectedOrigin', 'target', 'method', 'commandParams'])
  const target = exact(object.target, '$.data.target', ['sessionId'])
  const method = string(object.method, '$.data.method', 256)
  if (!CDP_METHOD_ALLOWLIST.has(method)) fail('$.data.method', 'CDP method is not on the default allowlist')
  return {
    ...leaseRef(value),
    expectedOrigin: origin(object.expectedOrigin, '$.data.expectedOrigin'),
    target: { sessionId: string(target.sessionId, '$.data.target.sessionId', 1024) },
    method,
    commandParams: json(record(object.commandParams, '$.data.commandParams'), '$.data.commandParams'),
  }
}

function assetPutRequest(value: unknown): Record<string, unknown> {
  const object = exact(value, '$.data', ['leaseId', 'fence', 'name', 'mime', 'bytes', 'sha256'], ['contentBase64'])
  const bytes = integer(object.bytes, '$.data.bytes')
  if (bytes > MAX_ASSET_BYTES) fail('$.data.bytes', 'asset exceeds hard limit')
  const asset = validateAssetRef({
    assetId: 'pending-asset',
    name: object.name,
    mime: object.mime,
    bytes,
    sha256: object.sha256,
    createdAt: 1,
    expiresAt: 2,
  })
  return {
    ...leaseRef(value),
    name: asset.name,
    mime: asset.mime,
    bytes: asset.bytes,
    sha256: asset.sha256,
    ...(object.contentBase64 === undefined ? {} : { contentBase64: string(object.contentBase64, '$.data.contentBase64', 44_000_000) }),
  }
}

function grantOnceRequest(value: unknown): Record<string, unknown> {
  const object = exact(value, '$.data', ['grant'])
  return { grant: validateApprovalGrant(object.grant) }
}

function revokeRequest(value: unknown): Record<string, unknown> {
  const object = exact(value, '$.data', [], ['origin', 'grantId', 'policyVersion'])
  return {
    ...(object.origin === undefined ? {} : { origin: origin(object.origin, '$.data.origin') }),
    ...(object.grantId === undefined ? {} : { grantId: string(object.grantId, '$.data.grantId', 1024) }),
    ...(object.policyVersion === undefined ? {} : { policyVersion: integer(object.policyVersion, '$.data.policyVersion', 1) }),
  }
}

function submitPromptRequest(value: unknown): Record<string, unknown> {
  const object = exact(value, '$.data', ['text'], ['sessionId', 'context'])
  return {
    text: string(object.text, '$.data.text', 20_000),
    ...(object.sessionId === undefined ? {} : { sessionId: string(object.sessionId, '$.data.sessionId', 1024) }),
    ...(object.context === undefined ? {} : { context: json(object.context, '$.data.context') }),
  }
}

function leaseRevokedNotification(value: unknown): Record<string, unknown> {
  const object = exact(value, '$.params.data', ['leaseId', 'fence', 'reason'])
  return {
    leaseId: string(object.leaseId, '$.params.data.leaseId', 1024),
    fence: integer(object.fence, '$.params.data.fence', 1),
    reason: string(object.reason, '$.params.data.reason', 256),
  }
}

const METHOD_DEFINITIONS = {
  'system.hello': {
    name: 'system.hello', direction: 'bidirectional', idempotent: false, enabledByDefault: true,
    requiredParams: [], request: helloRequest, response: welcomeResponse,
  },
  'system.welcome': {
    name: 'system.welcome', direction: 'host-to-dsh', idempotent: false, enabledByDefault: true,
    requiredParams: [], request: helloRequest, response: welcomeResponse,
  },
  'system.ping': {
    name: 'system.ping', direction: 'bidirectional', idempotent: true, enabledByDefault: true,
    requiredParams: [], request: emptyData, response: emptyData, notification: emptyData,
  },
  'system.pong': {
    name: 'system.pong', direction: 'bidirectional', idempotent: true, enabledByDefault: true,
    requiredParams: [], request: emptyData, response: emptyData, notification: emptyData,
  },
  'system.goodbye': {
    name: 'system.goodbye', direction: 'bidirectional', idempotent: true, enabledByDefault: true,
    requiredParams: [], request: emptyData, response: emptyData,
  },
  'browsers.list': {
    name: 'browsers.list', direction: 'dsh-to-host', idempotent: true, enabledByDefault: true,
    requiredParams: ['sessionId'], request: emptyData,
    response: value => ({ browsers: (exact(value, '$.result.data', ['browsers']).browsers as unknown[]).map(validateBrowserInfo) }),
  },
  'tabs.list': {
    name: 'tabs.list', direction: 'dsh-to-host', capability: 'read', idempotent: true, enabledByDefault: true,
    requiredParams: ['sessionId'], request: tabsListRequest,
    response: value => ({ tabs: (exact(value, '$.result.data', ['tabs']).tabs as unknown[]).map(validateTabInfo) }),
  },
  'tabs.listAll': {
    name: 'tabs.listAll', direction: 'dsh-to-host', capability: 'read', idempotent: true, enabledByDefault: false,
    requiredParams: ['sessionId', 'callId'], request: emptyData,
    response: value => ({ tabs: (exact(value, '$.result.data', ['tabs']).tabs as unknown[]).map(validateTabInfo) }),
  },
  'tabs.claim': {
    name: 'tabs.claim', direction: 'dsh-to-host', capability: 'interact', idempotent: true, enabledByDefault: true,
    requiredParams: ['sessionId', 'turnId', 'callId', 'deadlineMs'], request: claimRequest,
    response: value => ({ lease: validateTabLease(exact(value, '$.result.data', ['lease']).lease) }),
  },
  'tabs.release': {
    name: 'tabs.release', direction: 'dsh-to-host', idempotent: true, enabledByDefault: true,
    requiredParams: ['sessionId', 'callId'], request: value => strictLeaseRef(value),
    response: value => ({ released: boolean(exact(value, '$.result.data', ['released']).released, '$.result.data.released') }),
  },
  'tabs.create': {
    name: 'tabs.create', direction: 'dsh-to-host', capability: 'navigate', idempotent: true, enabledByDefault: true,
    requiredParams: ['sessionId', 'turnId', 'callId', 'deadlineMs'],
    request: value => {
      const object = exact(value, '$.data', ['url', 'targetOrigin', 'requestedCapabilities'], ['browserId', 'idempotencyKey'])
      return {
        url: string(object.url, '$.data.url', 8192),
        targetOrigin: origin(object.targetOrigin, '$.data.targetOrigin'),
        requestedCapabilities: capabilityList(object.requestedCapabilities, '$.data.requestedCapabilities'),
        ...(object.browserId === undefined ? {} : { browserId: string(object.browserId, '$.data.browserId', 1024) }),
        ...(object.idempotencyKey === undefined ? {} : { idempotencyKey: string(object.idempotencyKey, '$.data.idempotencyKey', 1024) }),
      }
    },
    response: value => {
      const object = exact(value, '$.result.data', ['tab'], ['lease'])
      return { tab: validateTabInfo(object.tab), ...(object.lease === undefined ? {} : { lease: validateTabLease(object.lease) }) }
    },
  },
  'tabs.close': {
    name: 'tabs.close', direction: 'dsh-to-host', capability: 'interact', idempotent: true, enabledByDefault: true,
    requiredParams: ['sessionId', 'callId'], request: value => strictLeaseRef(value),
    response: value => ({ closed: boolean(exact(value, '$.result.data', ['closed']).closed, '$.result.data.closed') }),
  },
  'tabs.navigate': {
    name: 'tabs.navigate', direction: 'dsh-to-host', capability: 'navigate', idempotent: false, enabledByDefault: true,
    requiredParams: ['sessionId', 'turnId', 'callId', 'deadlineMs'], request: navigateRequest,
    response: value => ({ lease: validateTabLease(exact(value, '$.result.data', ['lease']).lease) }),
  },
  'tabs.snapshot': {
    name: 'tabs.snapshot', direction: 'dsh-to-host', capability: 'read', idempotent: true, enabledByDefault: true,
    requiredParams: ['sessionId', 'callId'],
    request: value => {
      const object = exact(value, '$.data', ['leaseId', 'fence'], ['frameId'])
      return { ...leaseRef(value), ...(object.frameId === undefined ? {} : { frameId: string(object.frameId, '$.data.frameId', 1024) }) }
    },
    response: value => {
      const object = exact(value, '$.result.data', ['leaseId', 'fence', 'snapshot'])
      return {
        leaseId: string(object.leaseId, '$.result.data.leaseId', 1024),
        fence: integer(object.fence, '$.result.data.fence', 1),
        snapshot: validatePageSnapshot(object.snapshot),
      }
    },
  },
  'tabs.act': {
    name: 'tabs.act', direction: 'dsh-to-host', capability: 'interact', idempotent: false, enabledByDefault: true,
    requiredParams: ['sessionId', 'turnId', 'callId', 'deadlineMs'], request: actRequest,
    response: value => ({ ok: boolean(exact(value, '$.result.data', ['ok']).ok, '$.result.data.ok') }),
  },
  'tabs.screenshot': {
    name: 'tabs.screenshot', direction: 'dsh-to-host', capability: 'screenshot', idempotent: true, enabledByDefault: true,
    requiredParams: ['sessionId', 'callId'],
    request: value => {
      const object = exact(value, '$.data', ['leaseId', 'fence'], ['format'])
      return { ...leaseRef(value), ...(object.format === undefined ? {} : { format: oneOf(object.format, '$.data.format', ['png', 'jpeg', 'webp']) }) }
    },
    response: value => ({ asset: validateAssetRef(exact(value, '$.result.data', ['asset']).asset) }),
  },
  'tabs.printPdf': {
    name: 'tabs.printPdf', direction: 'dsh-to-host', capability: 'screenshot', idempotent: true, enabledByDefault: false,
    requiredParams: ['sessionId', 'callId'], request: value => strictLeaseRef(value),
    response: value => ({ asset: validateAssetRef(exact(value, '$.result.data', ['asset']).asset) }),
  },
  'cdp.send': {
    name: 'cdp.send', direction: 'dsh-to-host', capability: 'fullCdp', idempotent: false, enabledByDefault: false,
    requiredParams: ['sessionId', 'turnId', 'callId', 'deadlineMs'], request: cdpSendRequest,
    response: value => ({ result: json(exact(value, '$.result.data', ['result']).result, '$.result.data.result') }),
  },
  'cdp.readEvents': {
    name: 'cdp.readEvents', direction: 'dsh-to-host', capability: 'read', idempotent: true, enabledByDefault: false,
    requiredParams: ['sessionId', 'callId'],
    request: value => {
      const object = exact(value, '$.data', ['leaseId', 'fence'], ['cursor'])
      return { ...leaseRef(value), ...(object.cursor === undefined ? {} : { cursor: integer(object.cursor, '$.data.cursor') }) }
    },
    response: validateCdpEventPage,
  },
  'content.captureSelection': {
    name: 'content.captureSelection', direction: 'host-to-dsh', capability: 'read', idempotent: true, enabledByDefault: true,
    requiredParams: ['sessionId', 'callId'], request: value => strictLeaseRef(value),
    response: value => ({ text: string(exact(value, '$.result.data', ['text']).text, '$.result.data.text', 20_000) }),
  },
  'policy.get': {
    name: 'policy.get', direction: 'bidirectional', idempotent: true, enabledByDefault: true,
    requiredParams: [], request: tabsListRequest,
    response: value => {
      const object = exact(value, '$.result.data', ['policyVersion', 'grants'])
      return {
        policyVersion: integer(object.policyVersion, '$.result.data.policyVersion', 1),
        grants: (object.grants as unknown[]).map(validateOriginGrant),
      }
    },
  },
  'policy.grantOnce': {
    name: 'policy.grantOnce', direction: 'dsh-to-host', idempotent: true, enabledByDefault: true,
    requiredParams: ['sessionId', 'callId'], request: grantOnceRequest,
    response: value => ({ grantId: string(exact(value, '$.result.data', ['grantId', 'consumed']).grantId, '$.result.data.grantId', 1024), consumed: boolean(exact(value, '$.result.data', ['grantId', 'consumed']).consumed, '$.result.data.consumed') }),
  },
  'policy.revoke': {
    name: 'policy.revoke', direction: 'bidirectional', idempotent: true, enabledByDefault: true,
    requiredParams: [], request: revokeRequest,
    response: value => ({ policyVersion: integer(exact(value, '$.result.data', ['policyVersion']).policyVersion, '$.result.data.policyVersion', 1) }),
  },
  'assets.put': {
    name: 'assets.put', direction: 'host-to-dsh', capability: 'screenshot', idempotent: true, enabledByDefault: true,
    requiredParams: ['sessionId', 'callId'], request: assetPutRequest,
    response: value => ({ asset: validateAssetRef(exact(value, '$.result.data', ['asset']).asset) }),
  },
  'assets.export': {
    name: 'assets.export', direction: 'dsh-to-host', idempotent: false, enabledByDefault: false,
    requiredParams: ['sessionId', 'turnId', 'callId', 'deadlineMs'],
    request: value => {
      const object = exact(value, '$.data', ['assetId'], ['approvalGrant'])
      return {
        assetId: string(object.assetId, '$.data.assetId', 1024),
        ...(object.approvalGrant === undefined ? {} : { approvalGrant: validateApprovalGrant(object.approvalGrant) }),
      }
    },
    response: value => ({ asset: validateAssetRef(exact(value, '$.result.data', ['asset']).asset) }),
  },
  'assets.delete': {
    name: 'assets.delete', direction: 'dsh-to-host', idempotent: true, enabledByDefault: true,
    requiredParams: ['sessionId', 'callId'],
    request: value => ({ assetId: string(exact(value, '$.data', ['assetId']).assetId, '$.data.assetId', 1024) }),
    response: value => ({ deleted: boolean(exact(value, '$.result.data', ['deleted']).deleted, '$.result.data.deleted') }),
  },
  'sidepanel.submitPrompt': {
    name: 'sidepanel.submitPrompt', direction: 'host-to-dsh', idempotent: false, enabledByDefault: true,
    requiredParams: [], request: submitPromptRequest,
    response: value => ({ sessionId: string(exact(value, '$.result.data', ['sessionId']).sessionId, '$.result.data.sessionId', 1024) }),
  },
  'sidepanel.watch': {
    name: 'sidepanel.watch', direction: 'host-to-dsh', idempotent: true, enabledByDefault: true,
    requiredParams: [], request: emptyData, response: emptyData,
    notification: value => ({ sessionId: string(exact(value, '$.params.data', ['sessionId', 'status']).sessionId, '$.params.data.sessionId', 1024), status: string(exact(value, '$.params.data', ['sessionId', 'status']).status, '$.params.data.status', 256) }),
  },
  'lease.revoked': {
    name: 'lease.revoked', direction: 'host-to-dsh', idempotent: true, enabledByDefault: true,
    requiredParams: [], request: emptyData, response: emptyData, notification: leaseRevokedNotification,
  },
  'connection.state': {
    name: 'connection.state', direction: 'bidirectional', idempotent: true, enabledByDefault: true,
    requiredParams: [], request: emptyData, response: emptyData,
    notification: value => ({ state: oneOf(exact(value, '$.params.data', ['state']).state, '$.params.data.state', ['closed', 'connecting', 'authenticating', 'ready', 'reconnecting', 'failed', 'closing']) }),
  },
} satisfies Record<string, MethodDefinition>

export type MethodName = keyof typeof METHOD_DEFINITIONS

export const METHODS: Readonly<Record<string, MethodDefinition>> = METHOD_DEFINITIONS

export function getMethodDefinition(name: string): MethodDefinition | undefined {
  return Object.hasOwn(METHODS, name) ? METHODS[name] : undefined
}

export function validateMethodRequest<T = unknown>(method: MethodName, value: unknown): RequestEnvelope<T> {
  const definition = getMethodDefinition(method)
  if (!definition) fail('$.method', 'unknown method')
  const request = validateRequestEnvelope<T>(value)
  if (request.method !== method) fail('$.method', `expected ${method}`)
  for (const param of definition.requiredParams) {
    if (request.params[param] === undefined) fail(`$.params.${param}`, `required by ${method}`)
  }
  return { ...request, params: { ...request.params, data: definition.request(request.params.data) as T } }
}

export function validateMethodResponse<T = unknown>(method: MethodName, value: unknown): ResponseEnvelope<T> {
  const definition = getMethodDefinition(method)
  if (!definition) fail('$.method', 'unknown method')
  const response = validateResponseEnvelope<T>(value)
  if (!response.result) return response
  return { ...response, result: { ...response.result, data: definition.response(response.result.data) as T } }
}

export function validateMethodNotification<T = unknown>(method: MethodName, value: unknown): NotificationEnvelope<T> {
  const definition = getMethodDefinition(method)
  if (!definition) fail('$.method', 'unknown method')
  const notification = validateNotificationEnvelope<T>(value)
  if (notification.method !== method) fail('$.method', `expected ${method}`)
  if (!definition.notification) fail('$.method', `${method} is not a notification method`)
  return { ...notification, params: { ...notification.params, data: definition.notification(notification.params.data) as T } }
}

export const P1_METHOD_NAMES: readonly MethodName[] = Object.keys(METHOD_DEFINITIONS)
  .filter(name => METHOD_DEFINITIONS[name as MethodName].enabledByDefault) as MethodName[]

