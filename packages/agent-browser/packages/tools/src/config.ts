import Schema from '@deepseek-ai/schemastery'
import { MAX_ASSET_BYTES } from './validation.js'

export interface Config {
  enabled?: boolean
  blockedOrigins?: string[]
  navigationPolicy?: 'policy' | 'ask-always'
  approvalLifetime?: 'turn' | 'session'
  allowObservationDuringUserControl?: boolean
  deferAdvancedTools?: boolean
  maxScreenshotBytes?: number
  approvalTtlMs?: number
  snapshotTtlMs?: number
  requestTimeoutMs?: number
}

export interface ResolvedConfig {
  enabled: boolean
  blockedOrigins: string[]
  navigationPolicy: 'policy' | 'ask-always'
  approvalLifetime: 'turn' | 'session'
  allowObservationDuringUserControl: boolean
  deferAdvancedTools: boolean
  maxScreenshotBytes: number
  approvalTtlMs: number
  snapshotTtlMs: number
  requestTimeoutMs: number
}

export const Config: Schema<Config, ResolvedConfig> = Schema.object({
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
}) as Schema<Config, ResolvedConfig>
