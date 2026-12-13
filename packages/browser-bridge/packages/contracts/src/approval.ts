import {
  ERROR_CODES,
  type ApprovalGrant,
  type Capability,
} from './core.js'
import { normalizeOrigin } from './policy.js'
import { validateApprovalGrant } from './schema.js'

export interface ApprovalConsumeRequest {
  approvalRequestId: string
  sessionId: string
  callId: string
  tabKey: string
  leaseId?: string
  origin: string
  capabilities: Capability[]
  actionHash: string
  nonce: string
  stage: 'claim' | 'action'
}

/**
 * Durable replay guard implemented by the single authority boundary (native
 * host or extension). It must be shared by every process that can consume the
 * same approval grant. Returning false means the ID or nonce was already used.
 */
export interface ApprovalReplayStore {
  tryConsume(approvalRequestId: string, nonce: string): boolean
}

export interface ApprovalConsumerOptions {
  consumerId?: string
  replayStore?: ApprovalReplayStore
}

export interface ApprovalConsumption extends ApprovalGrant {
  consumedAt: number
  consumerId: string
  authority: boolean
  replayScope: 'process' | 'shared'
}

export class ApprovalError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'ApprovalError'
    this.code = code
    this.details = details
  }
}

/**
 * Process-local helper by default. Only a consumer constructed with both a
 * stable consumerId and a shared ApprovalReplayStore produces an authoritative
 * token accepted by evaluateOrigin().
 */
export class ApprovalGrantConsumer {
  private readonly consumedIds = new Set<string>()
  private readonly consumedNonces = new Set<string>()
  private readonly consumerId: string
  private readonly replayStore?: ApprovalReplayStore
  private readonly authority: boolean

  constructor(options: ApprovalConsumerOptions = {}) {
    this.consumerId = options.consumerId ?? 'in-process-test-consumer'
    this.replayStore = options.replayStore
    this.authority = Boolean(options.consumerId && options.replayStore)
  }

  consume(grant: ApprovalGrant, request: ApprovalConsumeRequest, now = Date.now()): ApprovalConsumption {
    const checked = validateApprovalGrant(grant)
    if (this.consumedIds.has(checked.approvalRequestId) || this.consumedNonces.has(checked.nonce)) {
      throw new ApprovalError(
        ERROR_CODES.APPROVAL_REPLAYED,
        'Approval grant has already been consumed',
        { approvalRequestId: checked.approvalRequestId },
      )
    }
    if (checked.createdAt > now) {
      throw new ApprovalError(
        ERROR_CODES.APPROVAL_MISMATCH,
        'Approval grant is not yet valid',
        { approvalRequestId: checked.approvalRequestId, createdAt: checked.createdAt, now },
      )
    }
    if (checked.expiresAt <= now) {
      throw new ApprovalError(
        ERROR_CODES.APPROVAL_EXPIRED,
        'Approval grant has expired',
        { approvalRequestId: checked.approvalRequestId, expiresAt: checked.expiresAt, now },
      )
    }
    if (!request || typeof request !== 'object') {
      throw new ApprovalError(ERROR_CODES.APPROVAL_MISMATCH, 'Approval request is missing')
    }
    if (request.stage !== 'claim' && request.stage !== 'action') {
      throw new ApprovalError(ERROR_CODES.APPROVAL_MISMATCH, 'Approval stage must be claim or action')
    }

    const stringFields = [
      'approvalRequestId', 'sessionId', 'callId', 'tabKey', 'actionHash', 'nonce',
    ] as const
    for (const field of stringFields) {
      if (typeof request[field] !== 'string' || request[field].length === 0 || request[field] !== checked[field]) {
        throw new ApprovalError(
          ERROR_CODES.APPROVAL_MISMATCH,
          `Approval grant does not match request field ${field}`,
          { field },
        )
      }
    }

    if (request.stage === 'claim') {
      if (checked.leaseId !== undefined || request.leaseId !== undefined) {
        throw new ApprovalError(ERROR_CODES.APPROVAL_MISMATCH, 'Claim-stage approval must not bind a leaseId')
      }
    } else if (!checked.leaseId || checked.leaseId !== request.leaseId) {
      throw new ApprovalError(ERROR_CODES.APPROVAL_MISMATCH, 'Action-stage approval must bind the same leaseId', {
        field: 'leaseId',
      })
    }

    const requestOrigin = normalizeOrigin(request.origin)
    if (!requestOrigin) {
      throw new ApprovalError(ERROR_CODES.ORIGIN_DENIED, 'Approval request origin is invalid')
    }
    if (requestOrigin !== checked.origin) {
      throw new ApprovalError(ERROR_CODES.APPROVAL_MISMATCH, 'Approval grant does not match request origin', {
        field: 'origin',
      })
    }

    if (!Array.isArray(request.capabilities) || request.capabilities.length === 0) {
      throw new ApprovalError(ERROR_CODES.APPROVAL_MISMATCH, 'Approval request capabilities are missing')
    }
    const requested = new Set(request.capabilities)
    if (requested.size !== request.capabilities.length || request.capabilities.some(capability => !checked.capabilities.includes(capability))) {
      throw new ApprovalError(ERROR_CODES.APPROVAL_MISMATCH, 'Approval request exceeds granted capabilities', {
        field: 'capabilities',
      })
    }

    if (this.replayStore) {
      let accepted = false
      try {
        accepted = this.replayStore.tryConsume(checked.approvalRequestId, checked.nonce)
      } catch (error) {
        throw new ApprovalError(ERROR_CODES.APPROVAL_UNAVAILABLE, 'Authoritative approval replay store failed', {
          cause: error instanceof Error ? error.message : String(error),
        })
      }
      if (!accepted) {
        throw new ApprovalError(ERROR_CODES.APPROVAL_REPLAYED, 'Approval grant was already consumed by the authority')
      }
    }

    this.consumedIds.add(checked.approvalRequestId)
    this.consumedNonces.add(checked.nonce)
    return {
      ...checked,
      consumedAt: now,
      consumerId: this.consumerId,
      authority: this.authority,
      replayScope: this.authority ? 'shared' : 'process',
    }
  }

  isConsumed(approvalRequestId: string): boolean {
    return this.consumedIds.has(approvalRequestId)
  }
}
