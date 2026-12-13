import {
  APPROVAL_MAX_TTL_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_ASSET_BYTES,
  MAX_FRAME_BYTES,
  MAX_SNAPSHOT_CHARS,
  MAX_SNAPSHOT_NODES,
  MAX_TABS_PER_SESSION,
  NATIVE_HOST_NAME,
  PROTOCOL_VERSION,
  PROVIDER_NAME,
} from './vendor/contracts/browser.js'

export {
  APPROVAL_MAX_TTL_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_ASSET_BYTES,
  MAX_FRAME_BYTES,
  MAX_SNAPSHOT_CHARS,
  MAX_SNAPSHOT_NODES,
  MAX_TABS_PER_SESSION,
  NATIVE_HOST_NAME,
  PROTOCOL_VERSION,
  PROVIDER_NAME,
}

export const EXTENSION_VERSION = '0.1.0'

export const LIMITS = Object.freeze({
  maxFrameBytes: MAX_FRAME_BYTES,
  maxTabsPerSession: MAX_TABS_PER_SESSION,
  maxSnapshotNodes: MAX_SNAPSHOT_NODES,
  maxSnapshotChars: MAX_SNAPSHOT_CHARS,
  maxAssetBytes: MAX_ASSET_BYTES,
  heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
  heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS,
  snapshotTtlMs: 30_000,
  leaseTtlMs: 60_000,
  approvalTtlMs: APPROVAL_MAX_TTL_MS,
  maxActionTextChars: 20_000,
  maxScrollDelta: 10_000,
})

export const CONTENT_MESSAGE = Object.freeze({
  PING: 'dsh.content.ping',
  SNAPSHOT: 'dsh.content.snapshot',
  RESOLVE_NODE: 'dsh.content.resolveNode',
  FOCUS_STATUS: 'dsh.content.focusStatus',
  CAPTURE_SELECTION: 'dsh.content.captureSelection',
  STOP_CONTROL: 'dsh.content.stopControl',
  RESULT: 'dsh.content.result',
  FOCUS_LOST: 'dsh.content.focusLost',
})

export const SIDEPANEL_MESSAGE = Object.freeze({
  STATUS: 'dsh.sidepanel.status',
  SHARE_ACTIVE_TAB: 'dsh.sidepanel.shareActiveTab',
  LIST_SHARED_TABS: 'dsh.sidepanel.listSharedTabs',
  CAPTURE_SELECTION: 'dsh.sidepanel.captureSelection',
  STOP_ALL: 'dsh.sidepanel.stopAll',
  SUBMIT_PROMPT: 'dsh.sidepanel.submitPrompt',
})

export const DEFAULT_DENIED_METHODS = Object.freeze([
  'cdp.send',
  'cdp.readEvents',
  'tabs.listAll',
  'tabs.upload',
  'tabs.download',
  'content.evaluate',
  'content.setFileInputFiles',
  'assets.export',
])

export const BUSINESS_METHODS = Object.freeze(new Set([
  'browsers.list',
  'tabs.list',
  'tabs.claim',
  'tabs.release',
  'tabs.navigate',
  'tabs.snapshot',
  'tabs.act',
  'tabs.click',
  'tabs.type',
  'tabs.scroll',
  'tabs.screenshot',
  'tabs.heartbeat',
  'policy.get',
  'policy.grantOnce',
  'policy.revoke',
  'sidepanel.submitPrompt',
  'sidepanel.watch',
]))
