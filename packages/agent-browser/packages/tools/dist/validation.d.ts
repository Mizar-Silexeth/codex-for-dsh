import type { ImageMediaType } from '@deepseek-ai/dsh-attachment';
import type { AgentBrowserActionResult, AgentBrowserAssetRef, AgentBrowserScreenshot, AgentBrowserSnapshot, AgentBrowserStatus, AgentBrowserTakeoverResult } from './host-contract.js';
export declare const MAX_ASSET_BYTES: number;
export declare const MAX_SNAPSHOT_NODES = 200;
export declare const MAX_SNAPSHOT_CHARS = 20000;
export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function exactKeys(value: unknown, required: readonly string[], optional?: readonly string[]): Record<string, unknown>;
export declare function stringValue(value: unknown, field: string, maxLength?: number): string;
export declare function optionalString(value: unknown, field: string, maxLength?: number): string | undefined;
export declare function titleValue(value: unknown, field?: string): string;
export declare function booleanValue(value: unknown, field: string): boolean;
export declare function integerValue(value: unknown, field: string, minimum?: number, maximum?: number): number;
export declare function parseHttpUrl(value: unknown): {
    url: string;
    origin: string;
};
export declare function sanitizeAssetName(value: string | undefined, mime: ImageMediaType): string;
export declare function stableStringify(value: unknown): string;
export declare function hashAction(method: string, data: unknown): string;
/** Must stay byte-for-byte compatible with Host navigationActionHash. */
export declare function navigationApprovalHash(sessionId: string, origin: string): string;
export declare function validateStatus(value: unknown): AgentBrowserStatus;
export declare function validateTakeoverResult(value: unknown): AgentBrowserTakeoverResult;
export declare function validateSnapshot(value: unknown): AgentBrowserSnapshot;
export declare function validateActionResult(value: unknown): AgentBrowserActionResult;
export declare function validateScreenshot(value: unknown): AgentBrowserScreenshot;
export declare function validateAsset(value: unknown): AgentBrowserAssetRef;
//# sourceMappingURL=validation.d.ts.map