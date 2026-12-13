import { BridgeError, asBridgeError } from './errors.js'
import { PROTOCOL_VERSION } from './constants.js'
import {
  ERROR_CODES,
  ApprovalGrantConsumer as ContractApprovalGrantConsumer,
  assertJsonValue,
  isRetryableErrorCode,
  parseEnvelope as parseContractEnvelope,
  validateApprovalGrant as validateContractApprovalGrant,
  validateNotification as validateContractNotification,
  validateRequest as validateContractRequest,
  validateResponse as validateContractResponse,
} from './vendor/contracts/browser.js'
import { isPlainObject, sha256Hex, stableStringify } from './util.js'
import { exactOriginMatches, validateCapabilities } from './origin-policy.js'

export { ERROR_CODES }

function wrapContract(operation) {
  try {
    return operation()
  } catch (error) {
    throw asBridgeError(error, 'INVALID_MESSAGE')
  }
}

export function validateStrictJson(value, path = 'data') {
  return wrapContract(() => {
    assertJsonValue(value, path)
    const visit = (candidate, candidatePath) => {
      if (candidate === null || typeof candidate !== 'object') return
      if (Array.isArray(candidate)) {
        candidate.forEach((item, index) => visit(item, `${candidatePath}[${index}]`))
        return
      }
      for (const key of Object.keys(candidate)) {
        if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
          throw new BridgeError('INVALID_MESSAGE', 'Prototype-polluting key is not allowed', { details: { path: `${candidatePath}.${key}` } })
        }
        visit(candidate[key], `${candidatePath}.${key}`)
      }
    }
    visit(value, path)
    return value
  })
}

export function validateRequest(value) {
  return wrapContract(() => validateContractRequest(value))
}

export function validateResponse(value) {
  return wrapContract(() => validateContractResponse(value))
}

export function validateNotification(value) {
  return wrapContract(() => validateContractNotification(value))
}

export function parseEnvelope(value) {
  const envelope = wrapContract(() => parseContractEnvelope(value))
  const kind = Object.hasOwn(envelope, 'method')
    ? Object.hasOwn(envelope, 'id') ? 'request' : 'notification'
    : 'response'
  return { kind, value: envelope }
}

export function makeRequest({ id, method, connectionId, sessionId, turnId, callId, deadlineMs, data }) {
  const params = { v: PROTOCOL_VERSION, connectionId, data }
  if (sessionId !== undefined) params.sessionId = sessionId
  if (turnId !== undefined) params.turnId = turnId
  if (callId !== undefined) params.callId = callId
  if (deadlineMs !== undefined) params.deadlineMs = deadlineMs
  return validateRequest({ jsonrpc: '2.0', id, method, params })
}

export function makeNotification({ method, connectionId, data }) {
  return validateNotification({ jsonrpc: '2.0', method, params: { v: PROTOCOL_VERSION, connectionId, data } })
}

export function makeResponse(id, data) {
  return validateResponse({ jsonrpc: '2.0', id, result: { v: PROTOCOL_VERSION, data } })
}

export function makeErrorResponse(id, error) {
  const normalized = error instanceof BridgeError ? error : asBridgeError(error)
  const code = Object.hasOwn(ERROR_CODES, normalized.code) ? normalized.code : 'INTERNAL'
  return validateResponse({
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message: normalized.message,
      retryable: isRetryableErrorCode(code),
      ...(normalized.details === undefined ? {} : { details: normalized.details }),
    },
  })
}

export async function validateApprovalGrant(grant, request, now = Date.now()) {
  const checked = wrapContract(() => validateContractApprovalGrant(grant))
  if (checked.expiresAt <= now) throw new BridgeError('APPROVAL_EXPIRED', 'Approval grant has expired')
  if (checked.sessionId !== request.sessionId || checked.callId !== request.callId) {
    throw new BridgeError('APPROVAL_MISMATCH', 'Approval grant is not bound to this session/call')
  }
  if (!exactOriginMatches(checked.origin, request.expectedOrigin)) {
    throw new BridgeError('ORIGIN_DENIED', 'Approval grant origin does not match the requested origin')
  }
  const requestedCapabilities = validateCapabilities(request.requestedCapabilities)
  if (requestedCapabilities.some(capability => !checked.capabilities.includes(capability))) {
    throw new BridgeError('APPROVAL_MISMATCH', 'Approval grant does not cover all requested capabilities')
  }
  const { approvalGrant: ignored, ...data } = request.data
  const expectedHash = `sha256:${await sha256Hex(stableStringify({ method: request.method, data }))}`
  if (checked.actionHash !== expectedHash) throw new BridgeError('APPROVAL_MISMATCH', 'Approval action hash does not match')
  return checked
}

export class ApprovalGrantConsumer {
  constructor(nowOrOptions = Date.now) {
    this.now = typeof nowOrOptions === 'function' ? nowOrOptions : nowOrOptions.now || Date.now
    this.consumer = new ContractApprovalGrantConsumer({
      consumerId: typeof nowOrOptions === 'object' && nowOrOptions.consumerId ? nowOrOptions.consumerId : 'dsh-extension-process',
      ...(typeof nowOrOptions === 'object' && nowOrOptions.replayStore ? { replayStore: nowOrOptions.replayStore } : {}),
    })
  }

  async consume(grant, request, now = this.now()) {
    const checked = await validateApprovalGrant(grant, request, now)
    const contractRequest = {
      stage: checked.leaseId ? 'action' : 'claim',
      approvalRequestId: checked.approvalRequestId,
      sessionId: checked.sessionId,
      callId: checked.callId,
      tabKey: checked.tabKey,
      actionHash: checked.actionHash,
      nonce: checked.nonce,
      ...(checked.leaseId ? { leaseId: checked.leaseId } : {}),
      origin: checked.origin,
      capabilities: request.requestedCapabilities,
    }
    return this.consumer.consume(checked, contractRequest, now)
  }
}

export function validateProtocolError(error) {
  return validateResponse({ jsonrpc: '2.0', id: 'validation', error }).error
}

export function safeOrigin(input) {
  return input
}

export function safeNumber(value) {
  return value
}
