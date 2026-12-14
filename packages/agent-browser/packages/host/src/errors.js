export class HostError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'HostError'
    this.code = code
    this.details = details
  }
}

export function fail(code, message, details) {
  throw new HostError(code, message, details)
}

export function throwIfAborted(signal) {
  if (!signal?.aborted) return
  throw new HostError(ERROR_CODES.CANCELLED, 'Operation cancelled', { cause: signal.reason })
}

export function asHostError(error) {
  if (error instanceof HostError) return error
  return new HostError(ERROR_CODES.INTERNAL, 'Operation failed', { cause: error })
}

export const ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  SESSION_NOT_LIVE: 'SESSION_NOT_LIVE',
  SESSION_EXISTS: 'SESSION_EXISTS',
  USER_CONTROL: 'USER_CONTROL',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  APPROVAL_REJECTED: 'APPROVAL_REJECTED',
  APPROVAL_EXPIRED: 'APPROVAL_EXPIRED',
  APPROVAL_REPLAYED: 'APPROVAL_REPLAYED',
  APPROVAL_MISMATCH: 'APPROVAL_MISMATCH',
  ORIGIN_DENIED: 'ORIGIN_DENIED',
  // 批过之后页面自己换了 origin（与「从没批过」的 ORIGIN_DENIED 分家，见 docs/ORIGIN-C-20261214.md）。
  ORIGIN_CHANGED: 'ORIGIN_CHANGED',
  NAVIGATION_BLOCKED: 'NAVIGATION_BLOCKED',
  NAVIGATION_TIMEOUT: 'NAVIGATION_TIMEOUT',
  STALE_SNAPSHOT: 'STALE_SNAPSHOT',
  NODE_NOT_FOUND: 'NODE_NOT_FOUND',
  CREDENTIAL_VISIBLE: 'CREDENTIAL_VISIBLE',
  // R1（d01）：live 帧缺失时必须可区分地失败，不得静默回退成静态截图。
  // 与 CDP_ERROR 分家的理由：调用方要能据此判定"这次没拿到实时画面"是**能力事实**而非浏览器故障。
  NO_LIVE_SCREENCAST_FRAME: 'NO_LIVE_SCREENCAST_FRAME',
  INPUT_BLOCKED: 'INPUT_BLOCKED',
  CDP_ERROR: 'CDP_ERROR',
  BROWSER_UNAVAILABLE: 'BROWSER_UNAVAILABLE',
  BROWSER_CRASHED: 'BROWSER_CRASHED',
  FIREWALL_UNAVAILABLE: 'FIREWALL_UNAVAILABLE',
  CONNECTION_LOST: 'CONNECTION_LOST',
  SLOW_CLIENT: 'SLOW_CLIENT',
  CANCELLED: 'CANCELLED',
  INTERNAL: 'INTERNAL',
})

const PUBLIC_MESSAGES = Object.freeze({
  [ERROR_CODES.INVALID_ARGUMENT]: 'Invalid arguments',
  [ERROR_CODES.SESSION_NOT_LIVE]: 'Session is not live',
  [ERROR_CODES.SESSION_EXISTS]: 'Session already exists',
  [ERROR_CODES.USER_CONTROL]: 'The user currently controls this page',
  [ERROR_CODES.APPROVAL_REQUIRED]: 'Origin approval is required',
  [ERROR_CODES.APPROVAL_REJECTED]: 'Origin approval was rejected',
  [ERROR_CODES.APPROVAL_EXPIRED]: 'Origin approval has expired',
  [ERROR_CODES.APPROVAL_REPLAYED]: 'Origin approval has already been used',
  [ERROR_CODES.APPROVAL_MISMATCH]: 'Origin approval does not match this request',
  [ERROR_CODES.ORIGIN_DENIED]: 'The requested origin is not allowed',
  [ERROR_CODES.ORIGIN_CHANGED]: 'The page moved to a different origin after it was approved; re-approve before acting',
  [ERROR_CODES.NAVIGATION_BLOCKED]: 'Navigation was blocked by policy',
  [ERROR_CODES.NAVIGATION_TIMEOUT]: 'Navigation timed out',
  [ERROR_CODES.STALE_SNAPSHOT]: 'The snapshot is stale; capture a fresh snapshot',
  [ERROR_CODES.NODE_NOT_FOUND]: 'The snapshot node is no longer available',
  [ERROR_CODES.CREDENTIAL_VISIBLE]: 'Screenshot blocked because sensitive fields are visible or could not be ruled out',
  [ERROR_CODES.NO_LIVE_SCREENCAST_FRAME]: 'No live screencast frame is available; the capture was refused instead of falling back to a static screenshot',
  [ERROR_CODES.INPUT_BLOCKED]: 'This input is blocked',
  [ERROR_CODES.CDP_ERROR]: 'The browser command failed',
  [ERROR_CODES.BROWSER_UNAVAILABLE]: 'The browser is unavailable',
  [ERROR_CODES.BROWSER_CRASHED]: 'The browser crashed',
  [ERROR_CODES.FIREWALL_UNAVAILABLE]: 'The required process firewall is unavailable or failed verification',
  [ERROR_CODES.CONNECTION_LOST]: 'The browser connection was lost',
  [ERROR_CODES.SLOW_CLIENT]: 'The client is too slow',
  [ERROR_CODES.CANCELLED]: 'Operation cancelled',
  [ERROR_CODES.INTERNAL]: 'Operation failed',
})

export function publicErrorMessage(code) {
  return PUBLIC_MESSAGES[code] ?? PUBLIC_MESSAGES[ERROR_CODES.INTERNAL]
}
