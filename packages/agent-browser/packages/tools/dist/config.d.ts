import Schema from '@deepseek-ai/schemastery';
export interface Config {
    enabled?: boolean;
    blockedOrigins?: string[];
    navigationPolicy?: 'policy' | 'ask-always';
    approvalLifetime?: 'turn' | 'session';
    allowObservationDuringUserControl?: boolean;
    deferAdvancedTools?: boolean;
    maxScreenshotBytes?: number;
    approvalTtlMs?: number;
    snapshotTtlMs?: number;
    requestTimeoutMs?: number;
}
export interface ResolvedConfig {
    enabled: boolean;
    blockedOrigins: string[];
    navigationPolicy: 'policy' | 'ask-always';
    approvalLifetime: 'turn' | 'session';
    allowObservationDuringUserControl: boolean;
    deferAdvancedTools: boolean;
    maxScreenshotBytes: number;
    approvalTtlMs: number;
    snapshotTtlMs: number;
    requestTimeoutMs: number;
}
export declare const Config: Schema<Config, ResolvedConfig>;
//# sourceMappingURL=config.d.ts.map