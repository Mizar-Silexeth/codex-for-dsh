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
/**
 * 0.2.14 · 截断/降载的可观测性（SWIFT-PORT-20261213）。
 * 存在的理由：接手态只有一个 `truncated` 布尔，把"候选窗/节点数/字符数"三种原因压成同一个 true，
 * 调用方无法判断该滚动、该换页还是该放弃。这里给的是**判读材料**，不是新能力。
 */
export interface AgentBrowserTruncation {
    /** 最先触发的上限；null = 本拍没截断。 */
    reason: 'candidates' | 'nodes' | 'characters' | string | null;
    limits: {
        candidates: number;
        nodes: number;
        characters: number;
    };
    /** 过滤后可参与本拍的候选总数（降载**之后**的口径）。 */
    candidatesTotal?: number;
    /** 本拍真正遍历到的候选数（= min(candidatesTotal, limits.candidates)）。 */
    considered?: number;
    /** 降载**之前**的候选总数。与 candidatesTotal 之差 = 清扫省下的量。 */
    preSweepTotal?: number;
    dropped?: {
        hidden: number;
        geometry: number;
        candidateWindow: number;
        nodeCap: number;
        charCap: number;
        /** 规则3 pruneEmptyDisabledElements 确认删掉的数量（属性核过：非凭据、非文件、非隐藏）。 */
        prunedBySweep?: number;
        /** SYNC-ID-20261214 · 不可寻址（bnd 非整数 / 同拍重复认领）被挡在画面外的节点数。 */
        unaddressable?: number;
    };
}
/** 0.2.14 · 九道清扫中实际生效那几道的逐道计数（顺序证据 = runOrder）。 */
export interface AgentBrowserReduction {
    /** false ⇒ AX 载荷投影不出父子关系，一条都没动（不是"没省"，是"不适用"）。 */
    applied: boolean;
    reason: 'swept' | 'unprojectable-tree' | string;
    eligibleBefore?: number;
    eligibleAfter?: number;
    markedEmptyDisabled?: number;
    removedEmptyDisabled?: number;
    rescuedEmptyDisabled?: number;
    replacedSingleItemGroups?: number;
    replacedRestarts?: number;
    flattenedRedundantHierarchy?: number;
    mergedTextSiblingRuns?: number;
    mergedTextMembers?: number;
    unmergedTextRuns?: number;
    /** 实际执行序列（Codex 九元组里生效的那几道，顺序照 O 级结论）。 */
    runOrder: string[];
}
/**
 * 0.2.14 · 相对上一拍的差分行。形状抄自 Codex `differenceLines`
 * （空差=交白卷；**超预算=交全量而不交残片**），阈值数值是 DSH 侧自定的（Codex 的未关账）。
 */
export interface AgentBrowserDifference {
    /** true ⇒ 差分行可用（`changed`/`unchanged`）；false ⇒ 本拍必须按全量 nodes 判读。
     * F-07（2026-12-14）：`unchanged` 的判据含**位置号与几何**——同元素、同顺序、同框位才算没变；
     * 兄弟互换或整页滚动都会报 `changed`（nodeId 仍是位置身份时的保守方向，防"旧几何点新页面"）。 */
    available: boolean;
    reason: 'changed' | 'unchanged' | 'no-base' | 'generation-changed' | 'document-changed' | 'budget-exceeded' | 'below-byte-floor' | 'over-byte-ratio' | 'disabled' | string;
    lines: string[];
    /** **本拍**位置号（n<pos>），只在随行的这份快照里有效。 */
    added: string[];
    /**
     * F-06（2026-12-14 修复轮）· removed 行携带的是**可读身份**（role + name + 几何摘要），
     * 它描述的是 `baseSnapshotId` 那一拍里消失的元素——**不是**本拍的 n<pos>（上一拍的
     * n1 在本拍往往指向另一个活元素，审查实测证据件里甚至出现 added 与 removed 同为 'n3'）。
     * 跨拍稳定 nodeId（a09/b01/b02 族）就位前，这里不承诺任何可寻址 ID；要动作句柄必须重新拍一张。
     */
    removed: string[];
    /** 被改动节点的身份集合。差分化交付靠它决定"谁保留全文、谁退化成骨架"。 */
    updated?: string[];
    addedCount?: number;
    removedCount?: number;
    updatedCount?: number;
    baseSnapshotId?: string | null;
    /** 条数闸（DSH 自定工程数）的账；'byte'/'shadow' 模式下仍在位，只是不再单独决定交付。 */
    budget?: {
        limit: number;
        used: number;
    };
    /**
     * 差量闸 · 渲染字节账：`full`=全量 nodes 的 UTF-8 字节，`diff`=骨架+变更节点+差分行的 UTF-8 字节。
     * 预算与判决必须读**同一个量**，否则会出现"省额很大的那一拍被条数闸打回全量"。
     */
    bytes?: {
        full: number;
        diff: number;
        saved: number;
        ratioMilli: number;
    };
    /** 判决由哪条闸给出（'byte' 时在场）。 */
    gate?: {
        mode: 'byte';
        floorBytes: number;
        ratioNumerator: number;
        ratioDenominator: number;
    };
    /** 'shadow' 模式：条数闸决定交付，字节闸的判决只记账（先量收益再改行为）。 */
    shadow?: {
        mode: 'shadow';
        wouldDeliver: boolean;
        wouldReason: string;
    };
    /** 差量闸 · 本拍是否只回了差分投影（true ⇒ nodes 里未变更项是骨架）。 */
    delivered?: boolean;
    /** tools 侧尺寸闸截过时为 true（静默少给是不可接受的）。 */
    truncated?: boolean;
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
    truncation?: AgentBrowserTruncation;
    reduction?: AgentBrowserReduction;
    difference?: AgentBrowserDifference;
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