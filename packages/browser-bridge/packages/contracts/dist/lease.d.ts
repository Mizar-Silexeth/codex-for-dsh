import { type Capability, type LeaseState, type TabLease } from './core.js';
export type LeaseEvent = 'claim' | 'attach' | 'handoff' | 'deliverable' | 'release' | 'expire' | 'revoke' | 'navigate' | 'reconnect' | 'user-takeover' | 'heartbeat';
export interface LeaseTransitionOptions {
    expectedFence?: number;
    currentPolicyVersion?: number;
    origin?: string;
    capabilities?: readonly Capability[];
}
export interface LeaseCommandContext {
    leaseId: string;
    fence: number;
    policyVersion: number;
    origin?: string;
    capability?: Capability;
}
export declare class LeaseError extends Error {
    readonly code: string;
    readonly details?: Record<string, unknown>;
    constructor(code: string, message: string, details?: Record<string, unknown>);
}
export declare function canTransition(from: LeaseState, event: LeaseEvent): boolean;
export declare function transition(lease: TabLease, event: LeaseEvent, now?: number, options?: LeaseTransitionOptions): TabLease;
export declare function validateLeaseCommand(lease: TabLease, command: LeaseCommandContext, now?: number): TabLease;
export declare function expireIfNeeded(lease: TabLease, now?: number): TabLease;
export declare function isLeaseActive(lease: TabLease, now?: number): boolean;
