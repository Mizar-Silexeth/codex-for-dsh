import { type AssetRef, type BrowserInfo, type Capability, type NotificationEnvelope, type PageSnapshot, type RequestEnvelope, type ResponseEnvelope, type TabInfo, type TabLease } from './core.js';
import { validateCdpEventPage } from './schema.js';
export type MethodDirection = 'dsh-to-host' | 'host-to-dsh' | 'bidirectional';
export type RequestParamName = 'sessionId' | 'turnId' | 'callId' | 'deadlineMs';
export interface MethodDefinition {
    name: string;
    direction: MethodDirection;
    capability?: Capability;
    idempotent: boolean;
    enabledByDefault: boolean;
    requiredParams: readonly RequestParamName[];
    request: (data: unknown) => unknown;
    response: (data: unknown) => unknown;
    notification?: (data: unknown) => unknown;
}
declare function emptyData(value: unknown): Record<string, unknown>;
declare function tabsListRequest(value: unknown): Record<string, unknown>;
declare function helloRequest(value: unknown): Record<string, unknown>;
declare function welcomeResponse(value: unknown): Record<string, unknown>;
declare function claimRequest(value: unknown): Record<string, unknown>;
declare function navigateRequest(value: unknown): Record<string, unknown>;
declare function actRequest(value: unknown): Record<string, unknown>;
declare function cdpSendRequest(value: unknown): Record<string, unknown>;
declare function assetPutRequest(value: unknown): Record<string, unknown>;
declare function grantOnceRequest(value: unknown): Record<string, unknown>;
declare function revokeRequest(value: unknown): Record<string, unknown>;
declare function submitPromptRequest(value: unknown): Record<string, unknown>;
declare function leaseRevokedNotification(value: unknown): Record<string, unknown>;
declare const METHOD_DEFINITIONS: {
    'system.hello': {
        name: string;
        direction: "bidirectional";
        idempotent: false;
        enabledByDefault: true;
        requiredParams: never[];
        request: typeof helloRequest;
        response: typeof welcomeResponse;
    };
    'system.welcome': {
        name: string;
        direction: "host-to-dsh";
        idempotent: false;
        enabledByDefault: true;
        requiredParams: never[];
        request: typeof helloRequest;
        response: typeof welcomeResponse;
    };
    'system.ping': {
        name: string;
        direction: "bidirectional";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: never[];
        request: typeof emptyData;
        response: typeof emptyData;
        notification: typeof emptyData;
    };
    'system.pong': {
        name: string;
        direction: "bidirectional";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: never[];
        request: typeof emptyData;
        response: typeof emptyData;
        notification: typeof emptyData;
    };
    'system.goodbye': {
        name: string;
        direction: "bidirectional";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: never[];
        request: typeof emptyData;
        response: typeof emptyData;
    };
    'browsers.list': {
        name: string;
        direction: "dsh-to-host";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: "sessionId"[];
        request: typeof emptyData;
        response: (value: unknown) => {
            browsers: BrowserInfo[];
        };
    };
    'tabs.list': {
        name: string;
        direction: "dsh-to-host";
        capability: "read";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: "sessionId"[];
        request: typeof tabsListRequest;
        response: (value: unknown) => {
            tabs: TabInfo[];
        };
    };
    'tabs.listAll': {
        name: string;
        direction: "dsh-to-host";
        capability: "read";
        idempotent: true;
        enabledByDefault: false;
        requiredParams: ("sessionId" | "callId")[];
        request: typeof emptyData;
        response: (value: unknown) => {
            tabs: TabInfo[];
        };
    };
    'tabs.claim': {
        name: string;
        direction: "dsh-to-host";
        capability: "interact";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: ("sessionId" | "callId" | "turnId" | "deadlineMs")[];
        request: typeof claimRequest;
        response: (value: unknown) => {
            lease: TabLease;
        };
    };
    'tabs.release': {
        name: string;
        direction: "dsh-to-host";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: ("sessionId" | "callId")[];
        request: (value: unknown) => {
            leaseId: string;
            fence: number;
        };
        response: (value: unknown) => {
            released: boolean;
        };
    };
    'tabs.create': {
        name: string;
        direction: "dsh-to-host";
        capability: "navigate";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: ("sessionId" | "callId" | "turnId" | "deadlineMs")[];
        request: (value: unknown) => {
            idempotencyKey?: string | undefined;
            browserId?: string | undefined;
            url: string;
            targetOrigin: string;
            requestedCapabilities: Capability[];
        };
        response: (value: unknown) => {
            lease?: TabLease | undefined;
            tab: TabInfo;
        };
    };
    'tabs.close': {
        name: string;
        direction: "dsh-to-host";
        capability: "interact";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: ("sessionId" | "callId")[];
        request: (value: unknown) => {
            leaseId: string;
            fence: number;
        };
        response: (value: unknown) => {
            closed: boolean;
        };
    };
    'tabs.navigate': {
        name: string;
        direction: "dsh-to-host";
        capability: "navigate";
        idempotent: false;
        enabledByDefault: true;
        requiredParams: ("sessionId" | "callId" | "turnId" | "deadlineMs")[];
        request: typeof navigateRequest;
        response: (value: unknown) => {
            lease: TabLease;
        };
    };
    'tabs.snapshot': {
        name: string;
        direction: "dsh-to-host";
        capability: "read";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: ("sessionId" | "callId")[];
        request: (value: unknown) => {
            frameId?: string | undefined;
            leaseId: string;
            fence: number;
        };
        response: (value: unknown) => {
            leaseId: string;
            fence: number;
            snapshot: PageSnapshot;
        };
    };
    'tabs.act': {
        name: string;
        direction: "dsh-to-host";
        capability: "interact";
        idempotent: false;
        enabledByDefault: true;
        requiredParams: ("sessionId" | "callId" | "turnId" | "deadlineMs")[];
        request: typeof actRequest;
        response: (value: unknown) => {
            ok: boolean;
        };
    };
    'tabs.screenshot': {
        name: string;
        direction: "dsh-to-host";
        capability: "screenshot";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: ("sessionId" | "callId")[];
        request: (value: unknown) => {
            format?: string | undefined;
            leaseId: string;
            fence: number;
        };
        response: (value: unknown) => {
            asset: AssetRef;
        };
    };
    'tabs.printPdf': {
        name: string;
        direction: "dsh-to-host";
        capability: "screenshot";
        idempotent: true;
        enabledByDefault: false;
        requiredParams: ("sessionId" | "callId")[];
        request: (value: unknown) => {
            leaseId: string;
            fence: number;
        };
        response: (value: unknown) => {
            asset: AssetRef;
        };
    };
    'cdp.send': {
        name: string;
        direction: "dsh-to-host";
        capability: "fullCdp";
        idempotent: false;
        enabledByDefault: false;
        requiredParams: ("sessionId" | "callId" | "turnId" | "deadlineMs")[];
        request: typeof cdpSendRequest;
        response: (value: unknown) => {
            result: unknown;
        };
    };
    'cdp.readEvents': {
        name: string;
        direction: "dsh-to-host";
        capability: "read";
        idempotent: true;
        enabledByDefault: false;
        requiredParams: ("sessionId" | "callId")[];
        request: (value: unknown) => {
            cursor?: number | undefined;
            leaseId: string;
            fence: number;
        };
        response: typeof validateCdpEventPage;
    };
    'content.captureSelection': {
        name: string;
        direction: "host-to-dsh";
        capability: "read";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: ("sessionId" | "callId")[];
        request: (value: unknown) => {
            leaseId: string;
            fence: number;
        };
        response: (value: unknown) => {
            text: string;
        };
    };
    'policy.get': {
        name: string;
        direction: "bidirectional";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: never[];
        request: typeof tabsListRequest;
        response: (value: unknown) => {
            policyVersion: number;
            grants: import("./core.js").OriginGrant[];
        };
    };
    'policy.grantOnce': {
        name: string;
        direction: "dsh-to-host";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: ("sessionId" | "callId")[];
        request: typeof grantOnceRequest;
        response: (value: unknown) => {
            grantId: string;
            consumed: boolean;
        };
    };
    'policy.revoke': {
        name: string;
        direction: "bidirectional";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: never[];
        request: typeof revokeRequest;
        response: (value: unknown) => {
            policyVersion: number;
        };
    };
    'assets.put': {
        name: string;
        direction: "host-to-dsh";
        capability: "screenshot";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: ("sessionId" | "callId")[];
        request: typeof assetPutRequest;
        response: (value: unknown) => {
            asset: AssetRef;
        };
    };
    'assets.export': {
        name: string;
        direction: "dsh-to-host";
        idempotent: false;
        enabledByDefault: false;
        requiredParams: ("sessionId" | "callId" | "turnId" | "deadlineMs")[];
        request: (value: unknown) => {
            approvalGrant?: import("./core.js").ApprovalGrant | undefined;
            assetId: string;
        };
        response: (value: unknown) => {
            asset: AssetRef;
        };
    };
    'assets.delete': {
        name: string;
        direction: "dsh-to-host";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: ("sessionId" | "callId")[];
        request: (value: unknown) => {
            assetId: string;
        };
        response: (value: unknown) => {
            deleted: boolean;
        };
    };
    'sidepanel.submitPrompt': {
        name: string;
        direction: "host-to-dsh";
        idempotent: false;
        enabledByDefault: true;
        requiredParams: never[];
        request: typeof submitPromptRequest;
        response: (value: unknown) => {
            sessionId: string;
        };
    };
    'sidepanel.watch': {
        name: string;
        direction: "host-to-dsh";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: never[];
        request: typeof emptyData;
        response: typeof emptyData;
        notification: (value: unknown) => {
            sessionId: string;
            status: string;
        };
    };
    'lease.revoked': {
        name: string;
        direction: "host-to-dsh";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: never[];
        request: typeof emptyData;
        response: typeof emptyData;
        notification: typeof leaseRevokedNotification;
    };
    'connection.state': {
        name: string;
        direction: "bidirectional";
        idempotent: true;
        enabledByDefault: true;
        requiredParams: never[];
        request: typeof emptyData;
        response: typeof emptyData;
        notification: (value: unknown) => {
            state: string;
        };
    };
};
export type MethodName = keyof typeof METHOD_DEFINITIONS;
export declare const METHODS: Readonly<Record<string, MethodDefinition>>;
export declare function getMethodDefinition(name: string): MethodDefinition | undefined;
export declare function validateMethodRequest<T = unknown>(method: MethodName, value: unknown): RequestEnvelope<T>;
export declare function validateMethodResponse<T = unknown>(method: MethodName, value: unknown): ResponseEnvelope<T>;
export declare function validateMethodNotification<T = unknown>(method: MethodName, value: unknown): NotificationEnvelope<T>;
export declare const P1_METHOD_NAMES: readonly MethodName[];
export {};
