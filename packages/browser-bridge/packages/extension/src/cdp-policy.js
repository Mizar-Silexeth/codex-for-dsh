import { BridgeError } from './errors.js'

export const RAW_CDP_ENABLED = false

export const INTERNAL_CDP_ALLOWLIST = Object.freeze(new Set([
  'Page.enable',
  'Runtime.enable',
  'DOM.enable',
  'Accessibility.enable',
  'Page.getFrameTree',
  'Page.getLayoutMetrics',
  'Page.captureScreenshot',
  'Accessibility.getFullAXTree',
  'Input.dispatchMouseEvent',
  'Input.insertText',
  'DOM.scrollIntoViewIfNeeded',
]))

const INTERNAL_PARAM_LIMITS = Object.freeze({
  'Page.captureScreenshot': 2 * 1024 * 1024,
  'Accessibility.getFullAXTree': 0,
  'Input.insertText': 20_000,
})

export function assertInternalCdpMethod(method) {
  if (typeof method !== 'string' || !INTERNAL_CDP_ALLOWLIST.has(method)) {
    throw new BridgeError('CDP_METHOD_DENIED', `Internal CDP method is not allowed: ${String(method)}`)
  }
  return method
}

export function assertRawCdpDenied(method) {
  throw new BridgeError('CDP_DENIED', `Raw CDP is disabled in P1: ${String(method)}`)
}

export function validateInternalCdpParams(method, params = {}) {
  assertInternalCdpMethod(method)
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new BridgeError('INVALID_MESSAGE', 'CDP params must be an object')
  }
  const serialized = JSON.stringify(params)
  const limit = INTERNAL_PARAM_LIMITS[method] ?? 64 * 1024
  if (limit > 0 && serialized.length > limit) throw new BridgeError('INVALID_MESSAGE', 'CDP params exceed the method limit')
  return params
}

export function isSensitiveCdpMethod(method) {
  return /^(Browser|Target|Fetch|Network|Storage|IndexedDB|Cookie|Debugger|HeapProfiler|Profiler|Tracing|Memory)\./.test(method)
}
