import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment';
/** Current visible in-app page state for one exact live Agent. */
export interface AgentBrowserStatusCapabilities {
    back: boolean;
    forward: boolean;
    /**
     * 0.2.13 · Whether a **fresh live frame** is available right now, and if not, why.
     * Reported by the Host on `status` so a caller can decide *before* asking for
     * `livePreview` instead of paying for a failed round trip.
     */
    livePreview?: {
        available: boolean;
        reason: 'ok' | 'no-session' | 'no-frame' | 'frame-too-old' | 'generation-stale';
        frameAgeMs: number | null;
    };
}
export interface AgentBrowserStatus {
    sessionId: string;
    url: string;
    title: string;
    ready: boolean;
    revision: number;
    fence: number;
    origin?: string;
    control?: 'agent' | 'user';
    generation?: number;
    targetId?: string | null;
    capabilities?: AgentBrowserStatusCapabilities;
    approvedOrigins?: string[];
}
/** One bounded accessibility/DOM snapshot node. */
export interface AgentBrowserNode {
    nodeId: string;
    role?: string;
    name?: string;
    value?: string;
    bounds?: {
        x: number;
        y: number;
        width: number;
        height: number;
    };
    credential: boolean;
    blocked?: boolean;
}
/** Snapshot identity bound to one document revision and lease fence. */
export interface AgentBrowserSnapshot {
    snapshotId: string;
    sessionId: string;
    targetId: string;
    generation: number;
    revision: number;
    fence: number;
    origin?: string;
    url: string;
    title: string;
    nodes: AgentBrowserNode[];
    truncated: boolean;
    createdAt?: number;
    expiresAt?: number;
}
/** Short-lived proof that DSH approved one Session's first navigation to an origin. */
export interface NavigationApproval {
    sessionId: string;
    origin: string;
    approvalRequestId: string;
    nonce: string;
    actionHash: string;
    expiresAt: number;
    singleUse: true;
}
export interface AgentBrowserOpenInput {
    url?: string;
    approval?: NavigationApproval;
}
export interface AgentBrowserClickInput {
    snapshotId: string;
    sessionId: string;
    targetId: string;
    generation: number;
    revision: number;
    fence: number;
    nodeId: string;
}
export interface AgentBrowserTypeInput {
    snapshotId: string;
    sessionId: string;
    targetId: string;
    generation: number;
    revision: number;
    fence: number;
    nodeId: string;
    text: string;
    append?: boolean;
}
export interface AgentBrowserScrollInput {
    snapshotId: string;
    sessionId: string;
    targetId: string;
    generation: number;
    revision: number;
    fence: number;
    deltaX: number;
    deltaY: number;
}
export interface AgentBrowserPressInput {
    snapshotId: string;
    sessionId: string;
    targetId: string;
    generation: number;
    revision: number;
    fence: number;
    key: string;
    modifiers?: number;
}
export interface AgentBrowserScreenshotInput {
    snapshotId?: string;
    sessionId?: string;
    targetId?: string;
    generation?: number;
    revision?: number;
    fence?: number;
    persist?: boolean;
    /**
     * Ask for the **live screencast frame** instead of a fresh static capture.
     *
     * Semantics are all-or-nothing: if no frame is available (and none arrives within the
     * Host's `liveFrameWaitMs` budget), the call fails with `NO_LIVE_SCREENCAST_FRAME`.
     * It never silently falls back to a static capture — a caller that asked for the live
     * picture must not receive a picture from another moment.
     */
    livePreview?: boolean;
}
export type AgentBrowserTakeoverReason = 'authentication' | 'captcha' | 'user_requested' | 'other';
export interface AgentBrowserTakeoverInput {
    reason: AgentBrowserTakeoverReason;
}
export interface AgentBrowserTakeoverResult {
    ok: boolean;
    control: 'user';
    revision: number;
    fence: number;
}
export interface AgentBrowserActionResult {
    ok: boolean;
    revision: number;
    fence: number;
    snapshot?: AgentBrowserSnapshot;
}
/** Host-owned immutable screenshot metadata. */
export interface AgentBrowserAssetRef {
    assetId: string;
    name: string;
    mime: ImageMediaType;
    bytes: number;
    sha256: string;
    origin?: string;
    createdAt: number;
    expiresAt: number;
    path?: string;
    sessionId?: string;
}
/** Temporary Host spool metadata returned when Tools does not persist an attachment. */
export interface AgentBrowserTemporaryScreenshot {
    path: string;
    mime: ImageMediaType;
    bytes: number;
    expiresAt: number;
}
/** Host-owned screenshot bytes; tools validate and optionally import them into DSH attachments. */
export type AgentBrowserScreenshot = {
    asset: AgentBrowserAssetRef;
    bytes?: Uint8Array;
    path?: string;
} | {
    data: Uint8Array;
    mime: ImageMediaType;
    name?: string;
};
export type AgentBrowserScreenshotResult = AgentBrowserScreenshot | AgentBrowserTemporaryScreenshot;
/**
 * Narrow same-process Host contract used by the tools package.
 * The Host remains responsible for CDP allowlisting, live-Agent checks, origin policy,
 * DSH application-origin blocking, and final enforcement of approval/revision/fence.
 */
export interface AgentBrowserObservationOptions {
    includeUrlDetails?: boolean;
}
export interface AgentBrowserService {
    status(agent: Agent, signal?: AbortSignal, options?: AgentBrowserObservationOptions): Promise<AgentBrowserStatus>;
    open(agent: Agent, input: AgentBrowserOpenInput, signal?: AbortSignal): Promise<AgentBrowserStatus>;
    navigateUser(agent: Agent, url: string, signal?: AbortSignal): Promise<AgentBrowserStatus>;
    reveal(agent: Agent, signal?: AbortSignal): Promise<void>;
    snapshot(agent: Agent, signal?: AbortSignal, options?: AgentBrowserObservationOptions): Promise<AgentBrowserSnapshot>;
    click(agent: Agent, input: AgentBrowserClickInput, signal?: AbortSignal): Promise<AgentBrowserActionResult>;
    type(agent: Agent, input: AgentBrowserTypeInput, signal?: AbortSignal): Promise<AgentBrowserActionResult>;
    scroll(agent: Agent, input: AgentBrowserScrollInput, signal?: AbortSignal): Promise<AgentBrowserActionResult>;
    press(agent: Agent, input: AgentBrowserPressInput, signal?: AbortSignal): Promise<AgentBrowserActionResult>;
    screenshot(agent: Agent, input: AgentBrowserScreenshotInput, signal?: AbortSignal): Promise<AgentBrowserScreenshotResult>;
    requestUserTakeover(agent: Agent, input: AgentBrowserTakeoverInput, signal?: AbortSignal): Promise<AgentBrowserTakeoverResult>;
    readAsset?(asset: AgentBrowserAssetRef, signal?: AbortSignal): Promise<Uint8Array>;
    disposeSession(sessionId: string, signal?: AbortSignal): Promise<void>;
}
//# sourceMappingURL=host-contract.d.ts.map