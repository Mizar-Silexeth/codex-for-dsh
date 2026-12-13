import { homedir } from 'node:os'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_ASSET_BYTES,
  MAX_TABS_PER_SESSION,
} from 'dsh-browser-contracts'

/** Profile-owned configuration for the native browser provider. */
export interface Config {
  enabled?: boolean
  runtimeDir?: string
  allowRawCdp?: boolean
  allowArbitraryEvaluation?: boolean
  allowUploads?: boolean
  allowDownloads?: boolean
  allowFullTabEnumeration?: boolean
  allowTabGroups?: boolean
  allowAssetExport?: boolean
  allowPersistentOriginGrants?: boolean
  telemetry?: boolean
  maxTabsPerSession?: number
  leaseTtlMs?: number
  snapshotTtlMs?: number
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  maxAssetBytes?: number
  assetTtlMs?: number
  approvalTtlMs?: number
  requestTimeoutMs?: number
  connectTimeoutMs?: number
  maxReconnectDelayMs?: number
}

/** Fully defaulted configuration used by the provider runtime. */
export interface ResolvedConfig {
  enabled: boolean
  runtimeDir: string
  allowRawCdp: false
  allowArbitraryEvaluation: false
  allowUploads: false
  allowDownloads: false
  allowFullTabEnumeration: false
  allowTabGroups: false
  allowAssetExport: false
  allowPersistentOriginGrants: boolean
  telemetry: false
  maxTabsPerSession: number
  leaseTtlMs: number
  snapshotTtlMs: number
  heartbeatIntervalMs: number
  heartbeatTimeoutMs: number
  maxAssetBytes: number
  assetTtlMs: number
  approvalTtlMs: number
  requestTimeoutMs: number
  connectTimeoutMs: number
  maxReconnectDelayMs: number
}

const unavailableFlag = (name: string) => Schema.const(false).default(false).description(`${name} is not implemented in P1 and must remain false`)

/** Loader defaults; every high-risk capability is hard-disabled in P1. */
export const Config: Schema<Config, ResolvedConfig> = Schema.object({
  enabled: Schema.boolean().default(false),
  runtimeDir: Schema.string().pattern(/\S/u).default(join(homedir(), '.dsh', 'browser-extension')),
  allowRawCdp: unavailableFlag('allowRawCdp'),
  allowArbitraryEvaluation: unavailableFlag('allowArbitraryEvaluation'),
  allowUploads: unavailableFlag('allowUploads'),
  allowDownloads: unavailableFlag('allowDownloads'),
  allowFullTabEnumeration: unavailableFlag('allowFullTabEnumeration'),
  allowTabGroups: unavailableFlag('allowTabGroups'),
  allowAssetExport: unavailableFlag('allowAssetExport'),
  allowPersistentOriginGrants: Schema.boolean().default(true),
  telemetry: unavailableFlag('telemetry'),
  maxTabsPerSession: Schema.number().step(1).min(1).max(MAX_TABS_PER_SESSION).default(MAX_TABS_PER_SESSION),
  leaseTtlMs: Schema.number().step(1).min(1_000).max(3_600_000).default(300_000),
  snapshotTtlMs: Schema.number().step(1).min(1_000).max(300_000).default(30_000),
  heartbeatIntervalMs: Schema.number().step(1).min(50).max(60_000).default(HEARTBEAT_INTERVAL_MS),
  heartbeatTimeoutMs: Schema.number().step(1).min(100).max(120_000).default(HEARTBEAT_TIMEOUT_MS),
  maxAssetBytes: Schema.number().step(1).min(1).max(MAX_ASSET_BYTES).default(MAX_ASSET_BYTES),
  assetTtlMs: Schema.number().step(1).min(1_000).max(3_600_000).default(900_000),
  approvalTtlMs: Schema.number().step(1).min(1_000).max(120_000).default(60_000),
  requestTimeoutMs: Schema.number().step(1).min(100).max(120_000).default(30_000),
  connectTimeoutMs: Schema.number().step(1).min(100).max(30_000).default(5_000),
  maxReconnectDelayMs: Schema.number().step(1).min(10).max(120_000).default(30_000),
}) as Schema<Config, ResolvedConfig>

/** Validate cross-field timer relationships before any provider effect is registered. */
export function resolveConfig(input: Config): ResolvedConfig {
  const config = Config(input)
  if (config.heartbeatTimeoutMs <= config.heartbeatIntervalMs) {
    throw new Error('heartbeatTimeoutMs must be greater than heartbeatIntervalMs')
  }
  if (config.maxReconnectDelayMs < config.heartbeatIntervalMs) {
    throw new Error('maxReconnectDelayMs must be at least heartbeatIntervalMs')
  }
  return config
}
