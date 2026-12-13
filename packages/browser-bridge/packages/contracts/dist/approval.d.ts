import { type ApprovalGrant, type Capability } from './core.js';
export interface ApprovalConsumeRequest {
    approvalRequestId: string;
    sessionId: string;
    callId: string;
    tabKey: string;
    leaseId?: string;
    origin: string;
    capabilities: Capability[];
    actionHash: string;
    nonce: string;
    stage: 'claim' | 'action';
}
/**
 * Durable replay guard implemented by the single authority boundary (native
 * host or extension). It must be shared by every process that can consume the
 * same approval grant. Returning false means the ID or nonce was already used.
 */
export interface ApprovalReplayStore {
    tryConsume(approvalRequestId: string, nonce: string): boolean;
}
export interface ApprovalConsumerOptions {
    consumerId?: string;
    replayStore?: ApprovalReplayStore;
}
export interface ApprovalConsumption extends ApprovalGrant {
    consumedAt: number;
    consumerId: string;
    authority: boolean;
    replayScope: 'process' | 'shared';
}
export declare class ApprovalError extends Error {
    readonly code: string;
    readonly details?: Record<string, unknown>;
    constructor(code: string, message: string, details?: Record<string, unknown>);
}
/**
 * Process-local helper by default. Only a consumer constructed with both a
 * stable consumerId and a shared ApprovalReplayStore produces an authoritative
 * token accepted by evaluateOrigin().
 */
export declare class ApprovalGrantConsumer {
    private readonly consumedIds;
    private readonly consumedNonces;
    private readonly consumerId;
    private readonly replayStore?;
    private readonly authority;
    constructor(options?: ApprovalConsumerOptions);
    consume(grant: ApprovalGrant, request: ApprovalConsumeRequest, now?: number): ApprovalConsumption;
    isConsumed(approvalRequestId: string): boolean;
}
