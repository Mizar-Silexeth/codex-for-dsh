import {
  APPROVAL_MAX_TTL_MS,
  ASSET_MIME_ALLOWLIST,
  ERROR_CODES,
  MAX_ASSET_BYTES,
  MAX_DEADLINE_MS,
  MAX_FRAME_BYTES,
  MAX_HEARTBEAT_INTERVAL_MS,
  MAX_HEARTBEAT_TIMEOUT_MS,
  MAX_SNAPSHOT_CHARS,
  MAX_SNAPSHOT_NODES,
  MAX_TABS_PER_SESSION,
  PROTOCOL_VERSION,
  isRetryableErrorCode,
  type ApprovalGrant,
  type AssetRef,
  type BrowserFamily,
  type BrowserInfo,
  type Capability,
  type CdpEventPage,
  type ContentRequest,
  type ContentResponse,
  type LeaseState,
  type NotificationEnvelope,
  type OriginGrant,
  type PageSnapshot,
  type ProtocolEnvelope,
  type ProtocolError,
  type ProtocolLimits,
  type RequestEnvelope,
  type ResponseEnvelope,
  type SidePanelRequest,
  type SnapshotNode,
  type TabInfo,
  type TabLease,
} from './core.js'
import { JsonValueError, assertJsonValue } from './json.js'
import { isCanonicalOrigin } from './policy.js'

const BROWSER_FAMILIES: ReadonlySet<string> = new Set(['chrome', 'edge', 'brave', 'chromium', 'vivaldi', 'opera'])
const CAPABILITIES: ReadonlySet<string> = new Set(['read', 'interact', 'navigate', 'screenshot', 'download', 'upload', 'fullCdp'])
const LEASE_STATES: ReadonlySet<string> = new Set([
  'available', 'claimed', 'attached', 'handoff', 'deliverable', 'released', 'expired', 'revoked',
])
const SENSITIVE_CREDENTIAL_ATTRIBUTES: ReadonlySet<string> = new Set([
  'password', 'passwd', 'pwd', 'otp', 'token', 'secret', 'credential', 'username', 'user',
  'email', 'phone', 'autocomplete',
])
const BLOCKED_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  'app', 'bat', 'cmd', 'com', 'deb', 'dmg', 'exe', 'fish', 'htm', 'html', 'jar', 'js',
  'cjs', 'mjs', 'msi', 'pkg', 'ps1', 'rpm', 'scr', 'sh', 'bash', 'zsh', 'svg', 'lnk', 'url',
])

function assetName(value: unknown, path: string): string {
  const name = string(value, path, 255)
  if (name === '.' || name === '..' || name !== name.trim() || /[\\/\u0000-\u001f\u007f]/.test(name)) {
    fail(path, 'must be a plain file name without path components or control characters')
  }
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
  if (BLOCKED_ASSET_EXTENSIONS.has(extension)) fail(path, 'executable or active-content file names are not allowed')
  return name
}

export class SchemaValidationError extends Error {
  readonly code = ERROR_CODES.INVALID_MESSAGE
  readonly path: string

  constructor(path: string, message: string) {
    super(`${path}: ${message}`)
    this.name = 'SchemaValidationError'
    this.path = path
  }
}

function fail(path: string, message: string): never {
  throw new SchemaValidationError(path, message)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainRecord(value)) fail(path, 'must be a plain object')
  return value
}

function exactKeys(
  value: unknown,
  path: string,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  const object = record(value, path)
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) fail(`${path}.${key}`, 'unknown field')
  }
  if (Object.getOwnPropertySymbols(object).length > 0) fail(path, 'symbol fields are not allowed')
  for (const key of required) {
    if (!Object.hasOwn(object, key)) fail(`${path}.${key}`, 'required field is missing')
  }
  return object
}

function string(value: unknown, path: string, maxLength = 4096): string {
  if (typeof value !== 'string' || value.length === 0) fail(path, 'must be a non-empty string')
  if (value.length > maxLength) fail(path, `must be at most ${maxLength} characters`)
  return value
}

function optionalString(value: unknown, path: string, maxLength = 4096): string | undefined {
  if (typeof value !== 'string' || value.length === 0) fail(path, 'must be a non-empty string')
  if (value.length > maxLength) fail(path, `must be at most ${maxLength} characters`)
  return value
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'must be a boolean')
  return value
}

function safeInteger(value: unknown, path: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    fail(path, `must be a safe integer >= ${minimum}`)
  }
  return value
}

function finiteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0)) {
    fail(path, 'must be a finite non-negative-zero number')
  }
  return value
}

function oneOf<T extends string>(value: unknown, path: string, allowed: ReadonlySet<string>): T {
  if (typeof value !== 'string' || !allowed.has(value)) fail(path, `must be one of ${[...allowed].join(', ')}`)
  return value as T
}

function capabilities(value: unknown, path: string): Capability[] {
  if (!Array.isArray(value) || value.length === 0) fail(path, 'must be a non-empty array')
  const result: Capability[] = []
  const seen = new Set<string>()
  for (let index = 0; index < value.length; index += 1) {
    const capability = oneOf<Capability>(value[index], `${path}[${index}]`, CAPABILITIES)
    if (seen.has(capability)) fail(`${path}[${index}]`, 'duplicate capability')
    seen.add(capability)
    result.push(capability)
  }
  return result
}

function canonicalOrigin(value: unknown, path: string): string {
  const origin = string(value, path, 2048)
  if (!isCanonicalOrigin(origin)) fail(path, 'must be an exact canonical HTTP(S) origin')
  return origin
}

function optionalCanonicalOrigin(value: unknown, path: string): string | undefined {
  return canonicalOrigin(value, path)
}

function jsonData(value: unknown, path: string): void {
  try {
    assertJsonValue(value, path)
  } catch (error) {
    if (error instanceof JsonValueError) fail(path, error.message)
    throw error
  }
}

function protocolError(value: unknown, path = '$.error'): ProtocolError {
  const object = exactKeys(value, path, ['code', 'message', 'retryable'], ['details'])
  const code = string(object.code, `${path}.code`, 128)
  if (!Object.hasOwn(ERROR_CODES, code)) fail(`${path}.code`, 'unknown protocol error code')
  const message = string(object.message, `${path}.message`)
  const retryable = boolean(object.retryable, `${path}.retryable`)
  if (retryable !== isRetryableErrorCode(code)) fail(`${path}.retryable`, 'must match the error-code retry policy')
  let details: Record<string, unknown> | undefined
  if (Object.hasOwn(object, 'details')) {
    details = record(object.details, `${path}.details`)
    jsonData(details, `${path}.details`)
  }
  return details === undefined ? { code, message, retryable } : { code, message, retryable, details }
}

export function validateProtocolError(value: unknown): ProtocolError {
  return protocolError(value)
}

export function validateRequestEnvelope<T = unknown>(value: unknown): RequestEnvelope<T> {
  const object = exactKeys(value, '$', ['jsonrpc', 'id', 'method', 'params'])
  if (object.jsonrpc !== '2.0') fail('$.jsonrpc', 'must be "2.0"')
  const id = string(object.id, '$.id', 1024)
  const method = string(object.method, '$.method', 256)
  const params = exactKeys(
    object.params,
    '$.params',
    ['v', 'connectionId', 'data'],
    ['sessionId', 'turnId', 'callId', 'deadlineMs'],
  )
  if (params.v !== PROTOCOL_VERSION) fail('$.params.v', `must be ${PROTOCOL_VERSION}`)
  const connectionId = string(params.connectionId, '$.params.connectionId', 1024)
  const sessionId = Object.hasOwn(params, 'sessionId')
    ? optionalString(params.sessionId, '$.params.sessionId', 1024)
    : undefined
  const turnId = Object.hasOwn(params, 'turnId')
    ? optionalString(params.turnId, '$.params.turnId', 1024)
    : undefined
  const callId = Object.hasOwn(params, 'callId')
    ? optionalString(params.callId, '$.params.callId', 1024)
    : undefined
  const deadlineMs = Object.hasOwn(params, 'deadlineMs')
    ? safeInteger(params.deadlineMs, '$.params.deadlineMs', 1)
    : undefined
  if (deadlineMs !== undefined && deadlineMs > MAX_DEADLINE_MS) {
    fail('$.params.deadlineMs', `must not exceed ${MAX_DEADLINE_MS}`)
  }
  jsonData(params.data, '$.params.data')
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: {
      v: PROTOCOL_VERSION,
      connectionId,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(turnId === undefined ? {} : { turnId }),
      ...(callId === undefined ? {} : { callId }),
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
      data: params.data as T,
    },
  }
}

export function validateRequest<T = unknown>(value: unknown): RequestEnvelope<T> {
  return validateRequestEnvelope<T>(value)
}

export function validateResponseEnvelope<T = unknown>(value: unknown): ResponseEnvelope<T> {
  const object = exactKeys(value, '$', ['jsonrpc', 'id'], ['result', 'error'])
  if (object.jsonrpc !== '2.0') fail('$.jsonrpc', 'must be "2.0"')
  const id = string(object.id, '$.id', 1024)
  const hasResult = Object.hasOwn(object, 'result')
  const hasError = Object.hasOwn(object, 'error')
  if (hasResult === hasError) fail('$', 'must contain exactly one of result or error')

  if (hasError) {
    return { jsonrpc: '2.0', id, error: protocolError(object.error) }
  }

  const result = exactKeys(object.result, '$.result', ['v', 'data'])
  if (result.v !== PROTOCOL_VERSION) fail('$.result.v', `must be ${PROTOCOL_VERSION}`)
  jsonData(result.data, '$.result.data')
  return { jsonrpc: '2.0', id, result: { v: PROTOCOL_VERSION, data: result.data as T } }
}

export function validateResponse<T = unknown>(value: unknown): ResponseEnvelope<T> {
  return validateResponseEnvelope<T>(value)
}

export function validateNotificationEnvelope<T = unknown>(value: unknown): NotificationEnvelope<T> {
  const object = exactKeys(value, '$', ['jsonrpc', 'method', 'params'])
  if (object.jsonrpc !== '2.0') fail('$.jsonrpc', 'must be "2.0"')
  const method = string(object.method, '$.method', 256)
  const params = exactKeys(object.params, '$.params', ['v', 'connectionId', 'data'])
  if (params.v !== PROTOCOL_VERSION) fail('$.params.v', `must be ${PROTOCOL_VERSION}`)
  const connectionId = string(params.connectionId, '$.params.connectionId', 1024)
  jsonData(params.data, '$.params.data')
  return {
    jsonrpc: '2.0',
    method,
    params: { v: PROTOCOL_VERSION, connectionId, data: params.data as T },
  }
}

export function validateNotification<T = unknown>(value: unknown): NotificationEnvelope<T> {
  return validateNotificationEnvelope<T>(value)
}

export function parseEnvelope<T = unknown>(value: unknown): ProtocolEnvelope<T> {
  const object = record(value, '$')
  if (Object.hasOwn(object, 'method')) {
    return Object.hasOwn(object, 'id')
      ? validateRequestEnvelope<T>(value)
      : validateNotificationEnvelope<T>(value)
  }
  if (Object.hasOwn(object, 'id')) return validateResponseEnvelope<T>(value)
  return fail('$', 'must be a request, response, or notification envelope')
}

export function validateEnvelope(value: unknown): value is ProtocolEnvelope {
  try {
    parseEnvelope(value)
    return true
  } catch {
    return false
  }
}

export function validateBrowserInfo(value: unknown): BrowserInfo {
  const object = exactKeys(value, '$', ['browserId', 'family', 'browserBootId', 'extensionInstanceId'], ['displayName'])
  const family = oneOf<BrowserFamily>(object.family, '$.family', BROWSER_FAMILIES)
  const displayName = Object.hasOwn(object, 'displayName')
    ? optionalString(object.displayName, '$.displayName')
    : undefined
  return {
    browserId: string(object.browserId, '$.browserId', 1024),
    family,
    browserBootId: string(object.browserBootId, '$.browserBootId', 1024),
    extensionInstanceId: string(object.extensionInstanceId, '$.extensionInstanceId', 1024),
    ...(displayName === undefined ? {} : { displayName }),
  }
}

export function validateTabInfo(value: unknown): TabInfo {
  const object = exactKeys(
    value,
    '$',
    ['tabKey', 'tabId', 'windowId', 'active', 'sharedByUser', 'leaseState'],
    ['title', 'url', 'origin'],
  )
  const title = Object.hasOwn(object, 'title') ? optionalString(object.title, '$.title') : undefined
  const url = Object.hasOwn(object, 'url') ? optionalString(object.url, '$.url', 8192) : undefined
  const origin = Object.hasOwn(object, 'origin') ? optionalCanonicalOrigin(object.origin, '$.origin') : undefined
  return {
    tabKey: string(object.tabKey, '$.tabKey', 1024),
    tabId: safeInteger(object.tabId, '$.tabId'),
    windowId: safeInteger(object.windowId, '$.windowId'),
    ...(title === undefined ? {} : { title }),
    ...(url === undefined ? {} : { url }),
    ...(origin === undefined ? {} : { origin }),
    active: boolean(object.active, '$.active'),
    sharedByUser: boolean(object.sharedByUser, '$.sharedByUser'),
    leaseState: oneOf<LeaseState>(object.leaseState, '$.leaseState', LEASE_STATES),
  }
}

export function validateOriginGrant(value: unknown): OriginGrant {
  const object = exactKeys(
    value,
    '$',
    ['grantId', 'origin', 'capabilities', 'scope', 'createdAt', 'expiresAt', 'singleUse', 'policyVersion'],
    ['sessionId', 'leaseId', 'approvalRequestId', 'actionHash'],
  )
  const scope = oneOf<'user-persistent' | 'approval-once'>(object.scope, '$.scope', new Set(['user-persistent', 'approval-once']))
  const singleUse = boolean(object.singleUse, '$.singleUse')
  if ((scope === 'approval-once') !== singleUse) fail('$.singleUse', 'must match grant scope')
  const createdAt = safeInteger(object.createdAt, '$.createdAt')
  const expiresAt = safeInteger(object.expiresAt, '$.expiresAt')
  if (expiresAt <= createdAt) fail('$.expiresAt', 'must be after createdAt')
  const sessionId = Object.hasOwn(object, 'sessionId') ? optionalString(object.sessionId, '$.sessionId', 1024) : undefined
  const leaseId = Object.hasOwn(object, 'leaseId') ? optionalString(object.leaseId, '$.leaseId', 1024) : undefined
  const approvalRequestId = Object.hasOwn(object, 'approvalRequestId')
    ? optionalString(object.approvalRequestId, '$.approvalRequestId', 1024)
    : undefined
  const actionHash = Object.hasOwn(object, 'actionHash') ? optionalString(object.actionHash, '$.actionHash', 1024) : undefined
  return {
    grantId: string(object.grantId, '$.grantId', 1024),
    origin: canonicalOrigin(object.origin, '$.origin'),
    capabilities: capabilities(object.capabilities, '$.capabilities'),
    scope,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(leaseId === undefined ? {} : { leaseId }),
    ...(approvalRequestId === undefined ? {} : { approvalRequestId }),
    ...(actionHash === undefined ? {} : { actionHash }),
    createdAt,
    expiresAt,
    singleUse,
    policyVersion: safeInteger(object.policyVersion, '$.policyVersion', 1),
  }
}

export function validateTabLease(value: unknown): TabLease {
  const object = exactKeys(value, '$', [
    'leaseId', 'tabKey', 'browserId', 'sessionId', 'owner', 'state', 'fence', 'origin',
    'capabilities', 'policyVersion', 'createdAt', 'expiresAt', 'lastHeartbeatAt',
  ])
  const createdAt = safeInteger(object.createdAt, '$.createdAt')
  const expiresAt = safeInteger(object.expiresAt, '$.expiresAt')
  if (expiresAt <= createdAt) fail('$.expiresAt', 'must be after createdAt')
  return {
    leaseId: string(object.leaseId, '$.leaseId', 1024),
    tabKey: string(object.tabKey, '$.tabKey', 1024),
    browserId: string(object.browserId, '$.browserId', 1024),
    sessionId: string(object.sessionId, '$.sessionId', 1024),
    owner: oneOf<'dsh' | 'user'>(object.owner, '$.owner', new Set(['dsh', 'user'])),
    state: oneOf<LeaseState>(object.state, '$.state', LEASE_STATES),
    fence: safeInteger(object.fence, '$.fence', 1),
    origin: canonicalOrigin(object.origin, '$.origin'),
    capabilities: capabilities(object.capabilities, '$.capabilities'),
    policyVersion: safeInteger(object.policyVersion, '$.policyVersion', 1),
    createdAt,
    expiresAt,
    lastHeartbeatAt: safeInteger(object.lastHeartbeatAt, '$.lastHeartbeatAt'),
  }
}

export function validateSnapshotNode(value: unknown): SnapshotNode {
  const object = exactKeys(
    value,
    '$',
    ['nodeId', 'frameId', 'credential'],
    ['role', 'name', 'value', 'attributes', 'bounds'],
  )
  const credential = boolean(object.credential, '$.credential')
  if (credential && Object.hasOwn(object, 'name')) fail('$.name', 'credential nodes must not expose a plaintext name')
  if (credential && Object.hasOwn(object, 'value')) fail('$.value', 'credential nodes must not expose a plaintext value')
  const role = Object.hasOwn(object, 'role') ? optionalString(object.role, '$.role', 256) : undefined
  const name = Object.hasOwn(object, 'name') ? optionalString(object.name, '$.name', 160) : undefined
  const nodeValue = Object.hasOwn(object, 'value') ? optionalString(object.value, '$.value', 160) : undefined
  let attributes: Record<string, string> | undefined
  if (Object.hasOwn(object, 'attributes')) {
    const source = record(object.attributes, '$.attributes')
    attributes = {}
    for (const [key, item] of Object.entries(source)) {
      if (credential && SENSITIVE_CREDENTIAL_ATTRIBUTES.has(key.toLowerCase())) {
        fail(`$.attributes.${key}`, 'credential nodes must not expose sensitive attributes')
      }
      attributes[key] = string(item, `$.attributes.${key}`, 4096)
    }
  }
  let bounds: SnapshotNode['bounds']
  if (Object.hasOwn(object, 'bounds')) {
    const source = exactKeys(object.bounds, '$.bounds', ['x', 'y', 'width', 'height'])
    const width = finiteNumber(source.width, '$.bounds.width')
    const height = finiteNumber(source.height, '$.bounds.height')
    if (width < 0 || height < 0) fail('$.bounds', 'width and height must be non-negative')
    bounds = {
      x: finiteNumber(source.x, '$.bounds.x'),
      y: finiteNumber(source.y, '$.bounds.y'),
      width,
      height,
    }
  }
  return {
    nodeId: string(object.nodeId, '$.nodeId', 1024),
    ...(role === undefined ? {} : { role }),
    ...(name === undefined ? {} : { name }),
    ...(nodeValue === undefined ? {} : { value: nodeValue }),
    ...(attributes === undefined ? {} : { attributes }),
    ...(bounds === undefined ? {} : { bounds }),
    frameId: string(object.frameId, '$.frameId', 1024),
    credential,
  }
}

export function validatePageSnapshot(value: unknown): PageSnapshot {
  const object = exactKeys(value, '$', [
    'snapshotId', 'leaseId', 'fence', 'documentKey', 'frameId', 'loaderId', 'origin',
    'revision', 'nodes', 'truncated', 'createdAt', 'expiresAt',
  ])
  if (!Array.isArray(object.nodes)) fail('$.nodes', 'must be an array')
  if (object.nodes.length > MAX_SNAPSHOT_NODES) fail('$.nodes', `must contain at most ${MAX_SNAPSHOT_NODES} nodes`)
  const nodes = object.nodes.map((node, index) => validateSnapshotNode(node))
  const characters = nodes.reduce((total, node) => {
    const attributeCharacters = Object.entries(node.attributes ?? {})
      .reduce((sum, [key, value]) => sum + key.length + value.length, 0)
    return total + (node.role?.length ?? 0) + (node.name?.length ?? 0) + (node.value?.length ?? 0) + attributeCharacters
  }, 0)
  if (characters > MAX_SNAPSHOT_CHARS) fail('$.nodes', `visible text exceeds ${MAX_SNAPSHOT_CHARS} characters`)
  const createdAt = safeInteger(object.createdAt, '$.createdAt')
  const expiresAt = safeInteger(object.expiresAt, '$.expiresAt')
  if (expiresAt <= createdAt) fail('$.expiresAt', 'must be after createdAt')
  return {
    snapshotId: string(object.snapshotId, '$.snapshotId', 1024),
    leaseId: string(object.leaseId, '$.leaseId', 1024),
    fence: safeInteger(object.fence, '$.fence', 1),
    documentKey: string(object.documentKey, '$.documentKey', 1024),
    frameId: string(object.frameId, '$.frameId', 1024),
    loaderId: string(object.loaderId, '$.loaderId', 1024),
    origin: canonicalOrigin(object.origin, '$.origin'),
    revision: safeInteger(object.revision, '$.revision'),
    nodes,
    truncated: boolean(object.truncated, '$.truncated'),
    createdAt,
    expiresAt,
  }
}

export function validateCdpEventPage(value: unknown): CdpEventPage {
  const object = exactKeys(value, '$', ['leaseId', 'fence', 'cursor', 'events', 'hasMore', 'truncated'])
  if (!Array.isArray(object.events)) fail('$.events', 'must be an array')
  if (object.events.length > 1000) fail('$.events', 'must contain at most 1000 events')
  const events = object.events.map((event, index) => {
    const item = exactKeys(event, `$.events[${index}]`, ['sequence', 'sessionId', 'targetId', 'method', 'params', 'timestamp'])
    jsonData(item.params, `$.events[${index}].params`)
    return {
      sequence: safeInteger(item.sequence, `$.events[${index}].sequence`, 1),
      sessionId: string(item.sessionId, `$.events[${index}].sessionId`, 1024),
      targetId: string(item.targetId, `$.events[${index}].targetId`, 1024),
      method: string(item.method, `$.events[${index}].method`, 256),
      params: item.params,
      timestamp: safeInteger(item.timestamp, `$.events[${index}].timestamp`),
    }
  })
  return {
    leaseId: string(object.leaseId, '$.leaseId', 1024),
    fence: safeInteger(object.fence, '$.fence', 1),
    cursor: safeInteger(object.cursor, '$.cursor'),
    events,
    hasMore: boolean(object.hasMore, '$.hasMore'),
    truncated: boolean(object.truncated, '$.truncated'),
  }
}

export function validateAssetRef(value: unknown): AssetRef {
  const object = exactKeys(
    value,
    '$',
    ['assetId', 'name', 'mime', 'bytes', 'sha256', 'createdAt', 'expiresAt'],
    ['origin', 'leaseId', 'attachmentId'],
  )
  const bytes = safeInteger(object.bytes, '$.bytes')
  if (bytes > MAX_ASSET_BYTES) fail('$.bytes', `must not exceed ${MAX_ASSET_BYTES}`)
  const sha256 = string(object.sha256, '$.sha256', 64)
  if (!/^[a-f0-9]{64}$/i.test(sha256)) fail('$.sha256', 'must be a 64-character hexadecimal digest')
  const name = assetName(object.name, '$.name')
  const mime = string(object.mime, '$.mime', 256)
  if (!ASSET_MIME_ALLOWLIST.has(mime)) fail('$.mime', 'MIME type is not on the safe asset allowlist')
  const origin = Object.hasOwn(object, 'origin') ? optionalCanonicalOrigin(object.origin, '$.origin') : undefined
  const leaseId = Object.hasOwn(object, 'leaseId') ? optionalString(object.leaseId, '$.leaseId', 1024) : undefined
  const attachmentId = Object.hasOwn(object, 'attachmentId')
    ? optionalString(object.attachmentId, '$.attachmentId', 1024)
    : undefined
  const createdAt = safeInteger(object.createdAt, '$.createdAt')
  const expiresAt = safeInteger(object.expiresAt, '$.expiresAt')
  if (expiresAt <= createdAt) fail('$.expiresAt', 'must be after createdAt')
  return {
    assetId: string(object.assetId, '$.assetId', 1024),
    name,
    mime,
    bytes,
    sha256,
    ...(origin === undefined ? {} : { origin }),
    ...(leaseId === undefined ? {} : { leaseId }),
    createdAt,
    expiresAt,
    ...(attachmentId === undefined ? {} : { attachmentId }),
  }
}

export function validateApprovalGrant(value: unknown): ApprovalGrant {
  const object = exactKeys(
    value,
    '$',
    [
      'approvalRequestId', 'sessionId', 'callId', 'tabKey', 'origin', 'capabilities',
      'actionHash', 'nonce', 'createdAt', 'expiresAt', 'singleUse', 'policyVersion',
    ],
    ['leaseId'],
  )
  if (object.singleUse !== true) fail('$.singleUse', 'must be true')
  const leaseId = Object.hasOwn(object, 'leaseId') ? optionalString(object.leaseId, '$.leaseId', 1024) : undefined
  const actionHash = string(object.actionHash, '$.actionHash', 71)
  if (!/^sha256:[a-f0-9]{64}$/.test(actionHash)) fail('$.actionHash', 'must be sha256:<64 lowercase hex>')
  const nonce = string(object.nonce, '$.nonce', 43)
  if (!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(nonce)) {
    fail('$.nonce', 'must be 32 random bytes encoded as canonical unpadded base64url')
  }
  const createdAt = safeInteger(object.createdAt, '$.createdAt', 1)
  const expiresAt = safeInteger(object.expiresAt, '$.expiresAt', 1)
  if (expiresAt <= createdAt) fail('$.expiresAt', 'must be after createdAt')
  if (expiresAt - createdAt > APPROVAL_MAX_TTL_MS) fail('$.expiresAt', `TTL must not exceed ${APPROVAL_MAX_TTL_MS}ms`)
  return {
    approvalRequestId: string(object.approvalRequestId, '$.approvalRequestId', 1024),
    sessionId: string(object.sessionId, '$.sessionId', 1024),
    callId: string(object.callId, '$.callId', 1024),
    tabKey: string(object.tabKey, '$.tabKey', 1024),
    ...(leaseId === undefined ? {} : { leaseId }),
    origin: canonicalOrigin(object.origin, '$.origin'),
    capabilities: capabilities(object.capabilities, '$.capabilities'),
    actionHash,
    nonce,
    createdAt,
    expiresAt,
    singleUse: true,
    policyVersion: safeInteger(object.policyVersion, '$.policyVersion', 1),
  }
}

export function validateProtocolLimits(value: unknown): ProtocolLimits {
  const object = exactKeys(value, '$', [
    'maxFrameBytes', 'maxTabsPerSession', 'maxSnapshotNodes', 'maxSnapshotChars',
    'maxAssetBytes', 'heartbeatIntervalMs', 'heartbeatTimeoutMs',
  ])
  const limits: ProtocolLimits = {
    maxFrameBytes: safeInteger(object.maxFrameBytes, '$.maxFrameBytes', 1),
    maxTabsPerSession: safeInteger(object.maxTabsPerSession, '$.maxTabsPerSession', 1),
    maxSnapshotNodes: safeInteger(object.maxSnapshotNodes, '$.maxSnapshotNodes', 1),
    maxSnapshotChars: safeInteger(object.maxSnapshotChars, '$.maxSnapshotChars', 1),
    maxAssetBytes: safeInteger(object.maxAssetBytes, '$.maxAssetBytes', 1),
    heartbeatIntervalMs: safeInteger(object.heartbeatIntervalMs, '$.heartbeatIntervalMs', 1),
    heartbeatTimeoutMs: safeInteger(object.heartbeatTimeoutMs, '$.heartbeatTimeoutMs', 1),
  }
  if (limits.maxFrameBytes > MAX_FRAME_BYTES) fail('$.maxFrameBytes', `must not exceed ${MAX_FRAME_BYTES}`)
  if (limits.maxTabsPerSession > MAX_TABS_PER_SESSION) fail('$.maxTabsPerSession', `must not exceed ${MAX_TABS_PER_SESSION}`)
  if (limits.maxSnapshotNodes > MAX_SNAPSHOT_NODES) fail('$.maxSnapshotNodes', `must not exceed ${MAX_SNAPSHOT_NODES}`)
  if (limits.maxSnapshotChars > MAX_SNAPSHOT_CHARS) fail('$.maxSnapshotChars', `must not exceed ${MAX_SNAPSHOT_CHARS}`)
  if (limits.maxAssetBytes > MAX_ASSET_BYTES) fail('$.maxAssetBytes', `must not exceed ${MAX_ASSET_BYTES}`)
  if (limits.heartbeatIntervalMs > MAX_HEARTBEAT_INTERVAL_MS) {
    fail('$.heartbeatIntervalMs', `must not exceed ${MAX_HEARTBEAT_INTERVAL_MS}`)
  }
  if (limits.heartbeatTimeoutMs > MAX_HEARTBEAT_TIMEOUT_MS) {
    fail('$.heartbeatTimeoutMs', `must not exceed ${MAX_HEARTBEAT_TIMEOUT_MS}`)
  }
  if (limits.heartbeatTimeoutMs <= limits.heartbeatIntervalMs) {
    fail('$.heartbeatTimeoutMs', 'must be greater than heartbeatIntervalMs')
  }
  return limits
}

export function validateContentRequest(value: unknown): ContentRequest {
  const object = record(value, '$')
  const type = string(object.type, '$.type', 128)
  if (!['dsh.content.ping', 'dsh.content.captureSelection', 'dsh.content.focusStatus', 'dsh.content.stopControl'].includes(type)) {
    fail('$.type', 'unknown content request type')
  }
  const request = exactKeys(value, '$', ['type', 'requestId', 'leaseId', 'fence'])
  return {
    type: type as ContentRequest['type'],
    requestId: string(request.requestId, '$.requestId', 1024),
    leaseId: string(request.leaseId, '$.leaseId', 1024),
    fence: safeInteger(request.fence, '$.fence', 1),
  }
}

export function validateContentResponse(value: unknown): ContentResponse {
  const object = exactKeys(value, '$', ['type', 'requestId', 'ok'], ['data', 'error'])
  if (object.type !== 'dsh.content.result') fail('$.type', 'must be dsh.content.result')
  const hasData = Object.hasOwn(object, 'data')
  const hasError = Object.hasOwn(object, 'error')
  if (hasData === hasError) fail('$', 'must contain exactly one of data or error')
  const requestId = string(object.requestId, '$.requestId', 1024)
  const ok = boolean(object.ok, '$.ok')
  if (hasError) {
    if (ok) fail('$.ok', 'must be false when error is present')
    return { type: 'dsh.content.result', requestId, ok, error: protocolError(object.error) }
  }
  if (!ok) fail('$.ok', 'must be true when data is present')
  jsonData(object.data, '$.data')
  return { type: 'dsh.content.result', requestId, ok, data: object.data }
}

export function validateSidePanelRequest(value: unknown): SidePanelRequest {
  const object = record(value, '$')
  const type = string(object.type, '$.type', 128)
  if (type === 'dsh.sidepanel.submitPrompt') {
    const request = exactKeys(value, '$', ['type', 'requestId', 'text'], ['sessionId', 'context'])
    const sessionId = Object.hasOwn(request, 'sessionId') ? optionalString(request.sessionId, '$.sessionId', 1024) : undefined
    if (Object.hasOwn(request, 'context')) jsonData(request.context, '$.context')
    return {
      type,
      requestId: string(request.requestId, '$.requestId', 1024),
      text: string(request.text, '$.text', 20_000),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(Object.hasOwn(request, 'context') ? { context: request.context } : {}),
    }
  }
  if (type === 'dsh.sidepanel.captureSelection') {
    const request = exactKeys(value, '$', ['type', 'requestId', 'tabKey'])
    return {
      type,
      requestId: string(request.requestId, '$.requestId', 1024),
      tabKey: string(request.tabKey, '$.tabKey', 1024),
    }
  }
  if (['dsh.sidepanel.status', 'dsh.sidepanel.shareActiveTab', 'dsh.sidepanel.listSharedTabs', 'dsh.sidepanel.stopAll'].includes(type)) {
    const request = exactKeys(value, '$', ['type', 'requestId'])
    return { type, requestId: string(request.requestId, '$.requestId', 1024) } as SidePanelRequest
  }
  return fail('$.type', 'unknown sidepanel request type')
}
