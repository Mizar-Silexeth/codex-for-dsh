export const PROTOCOL_VERSION = 'dsh.browser/1';
export const INITIAL_POLICY_VERSION = 1;
export const PROVIDER_NAME = 'dsh-browser-extension';
export const NATIVE_HOST_NAME = 'dev.dsh.browserbridge';
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_FRAME_HEADER_BYTES = 4;
export const MAX_BUFFERED_FRAME_BYTES = MAX_FRAME_BYTES + MAX_FRAME_HEADER_BYTES;
export const MAX_TABS_PER_SESSION = 8;
export const MAX_SNAPSHOT_NODES = 200;
export const MAX_SNAPSHOT_CHARS = 20_000;
export const MAX_ASSET_BYTES = 32 * 1024 * 1024;
export const HEARTBEAT_INTERVAL_MS = 2_000;
export const HEARTBEAT_TIMEOUT_MS = 6_000;
export const MAX_HEARTBEAT_INTERVAL_MS = 60_000;
export const MAX_HEARTBEAT_TIMEOUT_MS = 120_000;
export const MAX_DEADLINE_MS = 120_000;
export const APPROVAL_MAX_TTL_MS = 60_000;
export const APPROVAL_NONCE_BYTES = 32;
export const ASSET_MIME_ALLOWLIST = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'application/pdf',
    'text/plain',
    'text/csv',
    'application/json',
]);
export const CDP_METHOD_ALLOWLIST = new Set([
    'Page.captureScreenshot',
    'Page.printToPDF',
    'Input.dispatchMouseEvent',
    'Input.dispatchKeyEvent',
    'DOM.getDocument',
    'DOM.querySelector',
    'DOM.getBoxModel',
    'Accessibility.getFullAXTree',
    'Emulation.setDeviceMetricsOverride',
]);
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
};
const RETRYABLE_ERROR_CODES = new Set([
    ERROR_CODES.HOST_UNAVAILABLE,
    ERROR_CODES.CONNECTION_LOST,
    ERROR_CODES.HEARTBEAT_TIMEOUT,
    ERROR_CODES.RATE_LIMITED,
]);
export function isErrorCode(value) {
    return Object.hasOwn(ERROR_CODES, value);
}
export function isRetryableErrorCode(value) {
    return RETRYABLE_ERROR_CODES.has(value);
}
export * from './json.js';
export * from './policy.js';
export * from './lease.js';
export * from './schema.js';
export * from './approval.js';
export * from './methods.js';
