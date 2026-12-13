export const PROTOCOL_VERSION = 'dsh.browser/1' as const
export const INITIAL_POLICY_VERSION = 1
export const PROVIDER_NAME = 'dsh-browser-extension' as const
export const NATIVE_HOST_NAME = 'dev.dsh.browserbridge' as const
export const MAX_FRAME_BYTES = 8 * 1024 * 1024
export const MAX_FRAME_HEADER_BYTES = 4
export const MAX_BUFFERED_FRAME_BYTES = MAX_FRAME_BYTES + MAX_FRAME_HEADER_BYTES
export const MAX_TABS_PER_SESSION = 8
export const MAX_SNAPSHOT_NODES = 200
export const MAX_SNAPSHOT_CHARS = 20_000
export const MAX_ASSET_BYTES = 32 * 1024 * 1024
export const HEARTBEAT_INTERVAL_MS = 2_000
export const HEARTBEAT_TIMEOUT_MS = 6_000
export const MAX_HEARTBEAT_INTERVAL_MS = 60_000
export const MAX_HEARTBEAT_TIMEOUT_MS = 120_000
export const MAX_DEADLINE_MS = 120_000
export const APPROVAL_MAX_TTL_MS = 60_000
export const APPROVAL_NONCE_BYTES = 32

export const ASSET_MIME_ALLOWLIST: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/json',
])

export const CDP_METHOD_ALLOWLIST: ReadonlySet<string> = new Set([
  'Page.captureScreenshot',
  'Page.printToPDF',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'DOM.getDocument',
  'DOM.querySelector',
  'DOM.getBoxModel',
  'Accessibility.getFullAXTree',
  'Emulation.setDeviceMetricsOverride',
])

export type BrowserFamily = 'chrome' | 'edge' | 'brave' | 'chromium' | 'vivaldi' | 'opera'
export type Capability = 'read' | 'interact' | 'navigate' | 'screenshot' | 'download' | 'upload' | 'fullCdp'
export type LeaseState = 'available' | 'claimed' | 'attached' | 'handoff' | 'deliverable' | 'released' | 'expired' | 'revoked'

export interface ProtocolError {
  code: string
  message: string
  retryable: boolean
  details?: Record<string, unknown>
}

export interface RequestEnvelope<T = unknown> {
  jsonrpc: '2.0'
  id: string
  method: string
  params: {
    v: typeof PROTOCOL_VERSION
    connectionId: string
    sessionId?: string
    turnId?: string
    callId?: string
    deadlineMs?: number
    data: T
  }
}

export interface ResponseEnvelope<T = unknown> {
  jsonrpc: '2.0'
  id: string
  result?: { v: typeof PROTOCOL_VERSION; data: T }
  error?: ProtocolError
}

export interface NotificationEnvelope<T = unknown> {
  jsonrpc: '2.0'
  method: string
  params: { v: typeof PROTOCOL_VERSION; connectionId: string; data: T }
}

export type ProtocolEnvelope<T = unknown> =
  | RequestEnvelope<T>
  | ResponseEnvelope<T>
  | NotificationEnvelope<T>

export interface ProtocolLimits {
  maxFrameBytes: number
  maxTabsPerSession: number
  maxSnapshotNodes: number
  maxSnapshotChars: number
  maxAssetBytes: number
  heartbeatIntervalMs: number
  heartbeatTimeoutMs: number
}

export interface BrowserInfo {
  browserId: string
  family: BrowserFamily
  browserBootId: string
  extensionInstanceId: string
  displayName?: string
}

export interface TabInfo {
  tabKey: string
  tabId: number
  windowId: number
  title?: string
  url?: string
  origin?: string
  active: boolean
  sharedByUser: boolean
  leaseState: LeaseState
}

export interface OriginGrant {
  grantId: string
  origin: string
  capabilities: Capability[]
  scope: 'user-persistent' | 'approval-once'
  sessionId?: string
  leaseId?: string
  approvalRequestId?: string
  actionHash?: string
  createdAt: number
  expiresAt: number
  singleUse: boolean
  policyVersion: number
}

export interface TabLease {
  leaseId: string
  tabKey: string
  browserId: string
  sessionId: string
  owner: 'dsh' | 'user'
  state: LeaseState
  fence: number
  origin: string
  capabilities: Capability[]
  policyVersion: number
  createdAt: number
  expiresAt: number
  lastHeartbeatAt: number
}

export interface SnapshotNode {
  nodeId: string
  role?: string
  name?: string
  value?: string
  attributes?: Record<string, string>
  bounds?: { x: number; y: number; width: number; height: number }
  frameId: string
  credential: boolean
}

export interface PageSnapshot {
  snapshotId: string
  leaseId: string
  fence: number
  documentKey: string
  frameId: string
  loaderId: string
  origin: string
  revision: number
  nodes: SnapshotNode[]
  truncated: boolean
  createdAt: number
  expiresAt: number
}

export interface CdpEventPage {
  leaseId: string
  fence: number
  cursor: number
  events: Array<{
    sequence: number
    sessionId: string
    targetId: string
    method: string
    params: unknown
    timestamp: number
  }>
  hasMore: boolean
  truncated: boolean
}

export interface AssetRef {
  assetId: string
  name: string
  mime: string
  bytes: number
  sha256: string
  origin?: string
  leaseId?: string
  createdAt: number
  expiresAt: number
  attachmentId?: string
}

export interface ApprovalGrant {
  approvalRequestId: string
  sessionId: string
  callId: string
  tabKey: string
  leaseId?: string
  origin: string
  capabilities: Capability[]
  actionHash: string
  nonce: string
  createdAt: number
  expiresAt: number
  singleUse: true
  policyVersion: number
}

export interface ConsumedApprovalGrant extends ApprovalGrant {
  consumedAt: number
  consumerId: string
  authority: true
  replayScope: 'shared'
}

export type OriginAuthorization = OriginGrant | ConsumedApprovalGrant

export type ContentRequest =
  | { type: 'dsh.content.ping'; requestId: string; leaseId: string; fence: number }
  | { type: 'dsh.content.captureSelection'; requestId: string; leaseId: string; fence: number }
  | { type: 'dsh.content.focusStatus'; requestId: string; leaseId: string; fence: number }
  | { type: 'dsh.content.stopControl'; requestId: string; leaseId: string; fence: number }

export interface ContentResponse {
  type: 'dsh.content.result'
  requestId: string
  ok: boolean
  data?: unknown
  error?: ProtocolError
}

export type SidePanelRequest =
  | { type: 'dsh.sidepanel.status'; requestId: string }
  | { type: 'dsh.sidepanel.shareActiveTab'; requestId: string }
  | { type: 'dsh.sidepanel.listSharedTabs'; requestId: string }
  | { type: 'dsh.sidepanel.captureSelection'; requestId: string; tabKey: string }
  | { type: 'dsh.sidepanel.stopAll'; requestId: string }
  | { type: 'dsh.sidepanel.submitPrompt'; requestId: string; sessionId?: string; text: string; context?: unknown }

export const ERROR_CODES = {
  FRAME_TOO_LARGE: 'FRAME_TOO_LARGE',
  INPUT_TOO_LARGE: 'INPUT_TOO_LARGE',
  INVALID_MESSAGE: 'INVALID_MESSAGE',
  HOST_UNAVAILABLE: 'HOST_UNAVAILABLE',
  CONNECTION_LOST: 'CONNECTION_LOST',
  POLICY_DENIED: 'POLICY_DENIED',
  ORIGIN_DENIED: 'ORIGIN_DENIED',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  APPROVAL_DENIED: 'APPROVAL_DENIED',
  LEASE_REQUIRED: 'LEASE_REQUIRED',
  LEASE_EXPIRED: 'LEASE_EXPIRED',
  TAB_BUSY: 'TAB_BUSY',
  SNAPSHOT_EXPIRED: 'SNAPSHOT_EXPIRED',
  CDP_DENIED: 'CDP_DENIED',
  ASSET_TOO_LARGE: 'ASSET_TOO_LARGE',
  PROTOCOL_VERSION_MISMATCH: 'PROTOCOL_VERSION_MISMATCH',
  POLICY_VERSION_MISMATCH: 'POLICY_VERSION_MISMATCH',
  AUTH_FAILED: 'AUTH_FAILED',
  PEER_UNAUTHORIZED: 'PEER_UNAUTHORIZED',
  HEARTBEAT_TIMEOUT: 'HEARTBEAT_TIMEOUT',
  ORIGIN_GRANT_REQUIRED: 'ORIGIN_GRANT_REQUIRED',
  CAPABILITY_DENIED: 'CAPABILITY_DENIED',
  APPROVAL_REJECTED: 'APPROVAL_REJECTED',
  APPROVAL_UNAVAILABLE: 'APPROVAL_UNAVAILABLE',
  APPROVAL_EXPIRED: 'APPROVAL_EXPIRED',
  APPROVAL_REPLAYED: 'APPROVAL_REPLAYED',
  APPROVAL_MISMATCH: 'APPROVAL_MISMATCH',
  LEASE_NOT_FOUND: 'LEASE_NOT_FOUND',
  LEASE_CONFLICT: 'LEASE_CONFLICT',
  FENCE_MISMATCH: 'FENCE_MISMATCH',
  TAB_STALE: 'TAB_STALE',
  CDP_METHOD_DENIED: 'CDP_METHOD_DENIED',
  CDP_COMMAND_FAILED: 'CDP_COMMAND_FAILED',
  ASSET_TYPE_DENIED: 'ASSET_TYPE_DENIED',
  RATE_LIMITED: 'RATE_LIMITED',
  CANCELLED: 'CANCELLED',
  INTERNAL: 'INTERNAL',
  DUPLICATE_REQUEST: 'DUPLICATE_REQUEST',
} as const

export type ErrorCode = typeof ERROR_CODES[keyof typeof ERROR_CODES]

const RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  ERROR_CODES.HOST_UNAVAILABLE,
  ERROR_CODES.CONNECTION_LOST,
  ERROR_CODES.HEARTBEAT_TIMEOUT,
  ERROR_CODES.RATE_LIMITED,
])

export function isErrorCode(value: string): value is ErrorCode {
  return Object.hasOwn(ERROR_CODES, value)
}

export function isRetryableErrorCode(value: string): boolean {
  return RETRYABLE_ERROR_CODES.has(value)
}

export * from './json.js'
export * from './policy.js'
export * from './lease.js'
export * from './schema.js'
export * from './approval.js'
export * from './methods.js'
