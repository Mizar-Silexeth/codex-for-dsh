import { type ApprovalGrant, type AssetRef, type BrowserInfo, type CdpEventPage, type ContentRequest, type ContentResponse, type NotificationEnvelope, type OriginGrant, type PageSnapshot, type ProtocolEnvelope, type ProtocolError, type ProtocolLimits, type RequestEnvelope, type ResponseEnvelope, type SidePanelRequest, type SnapshotNode, type TabInfo, type TabLease } from './core.js';
export declare class SchemaValidationError extends Error {
    readonly code: "INVALID_MESSAGE";
    readonly path: string;
    constructor(path: string, message: string);
}
export declare function validateProtocolError(value: unknown): ProtocolError;
export declare function validateRequestEnvelope<T = unknown>(value: unknown): RequestEnvelope<T>;
export declare function validateRequest<T = unknown>(value: unknown): RequestEnvelope<T>;
export declare function validateResponseEnvelope<T = unknown>(value: unknown): ResponseEnvelope<T>;
export declare function validateResponse<T = unknown>(value: unknown): ResponseEnvelope<T>;
export declare function validateNotificationEnvelope<T = unknown>(value: unknown): NotificationEnvelope<T>;
export declare function validateNotification<T = unknown>(value: unknown): NotificationEnvelope<T>;
export declare function parseEnvelope<T = unknown>(value: unknown): ProtocolEnvelope<T>;
export declare function validateEnvelope(value: unknown): value is ProtocolEnvelope;
export declare function validateBrowserInfo(value: unknown): BrowserInfo;
export declare function validateTabInfo(value: unknown): TabInfo;
export declare function validateOriginGrant(value: unknown): OriginGrant;
export declare function validateTabLease(value: unknown): TabLease;
export declare function validateSnapshotNode(value: unknown): SnapshotNode;
export declare function validatePageSnapshot(value: unknown): PageSnapshot;
export declare function validateCdpEventPage(value: unknown): CdpEventPage;
export declare function validateAssetRef(value: unknown): AssetRef;
export declare function validateApprovalGrant(value: unknown): ApprovalGrant;
export declare function validateProtocolLimits(value: unknown): ProtocolLimits;
export declare function validateContentRequest(value: unknown): ContentRequest;
export declare function validateContentResponse(value: unknown): ContentResponse;
export declare function validateSidePanelRequest(value: unknown): SidePanelRequest;
