import { type Capability, type ConsumedApprovalGrant, type OriginAuthorization, type OriginGrant } from './core.js';
export interface OriginDecision {
    kind: 'allow' | 'ask' | 'deny';
    reason: string;
    normalizedOrigin?: string;
    code?: string;
}
export declare function normalizeOrigin(input: string): string | null;
export declare function isCanonicalOrigin(input: string): boolean;
export declare function exactOriginMatches(grantOrigin: string, candidateOrigin: string): boolean;
export declare function isConsumedApprovalGrant(value: OriginAuthorization): value is ConsumedApprovalGrant;
export declare function consumedApprovalAllowsAction(grant: ConsumedApprovalGrant, capability: Capability, now?: number, currentPolicyVersion?: number): boolean;
export declare function evaluateOrigin(candidateOrigin: string, capability: Capability, grants: readonly OriginAuthorization[], now?: number, blockedOrigins?: readonly string[], currentPolicyVersion?: number): OriginDecision;
export declare function evaluateRedirectChain(origins: readonly string[], capability: Capability, grants: readonly OriginAuthorization[], now?: number, blockedOrigins?: readonly string[], currentPolicyVersion?: number): OriginDecision;
export declare function grantAllowsAction(grant: OriginGrant, capability: Capability, now?: number, currentPolicyVersion?: number): boolean;
