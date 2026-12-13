import Schema from '@deepseek-ai/schemastery';
import { MAX_ASSET_BYTES } from './validation.js';
export const Config = Schema.object({
    enabled: Schema.boolean().default(true),
    blockedOrigins: Schema.array(Schema.string()).default([]),
    navigationPolicy: Schema.union([Schema.const('policy'), Schema.const('ask-always')]).default('policy'),
    approvalLifetime: Schema.union([Schema.const('turn'), Schema.const('session')]).default('session'),
    allowObservationDuringUserControl: Schema.boolean().default(false),
    deferAdvancedTools: Schema.boolean().default(false),
    maxScreenshotBytes: Schema.number().step(1).min(1).max(MAX_ASSET_BYTES).default(MAX_ASSET_BYTES),
    approvalTtlMs: Schema.number().step(1).min(1_000).max(120_000).default(60_000),
    snapshotTtlMs: Schema.number().step(1).min(1_000).max(300_000).default(120_000),
    requestTimeoutMs: Schema.number().step(1).min(100).max(120_000).default(120_000),
});
//# sourceMappingURL=config.js.map