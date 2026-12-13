import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  ERROR_CODES,
  ApprovalGrantConsumer,
  expireIfNeeded,
  normalizeOrigin,
  validateLeaseCommand,
  validateOriginGrant,
  type Capability,
  type OriginGrant,
  type PageSnapshot,
  type SnapshotNode,
  type TabInfo,
  type TabLease,
} from 'dsh-browser-contracts'
import type { ResolvedConfig } from './config.js'
import { BrowserBridgeError } from './errors.js'
import type { HostConnection } from './host.js'
import { integerValue, isRecord, sanitizeTitle } from './util.js'

export interface LeaseCommandArgs {
  browserId: string
  leaseId: string
  fence: number
}

/** Provider-private state for one exact live Agent activation. */
export class BrowserSession {
  readonly sessionId: string
  readonly tabs = new Map<string, TabInfo>()
  readonly leases = new Map<string, TabLease>()
  readonly snapshots = new Map<string, PageSnapshot>()
  readonly approvalConsumer = new ApprovalGrantConsumer()
  grants: OriginGrant[] = []
  blockedOrigins: string[] = []
  policyVersion = 0
  requiresReclaim = false
  closed = false

  constructor(readonly agent: Agent, readonly host: HostConnection, private readonly config: ResolvedConfig) {
    this.sessionId = String(agent.session.id)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.invalidateAll()
    await this.host.close()
  }

  handleDisconnect(): void {
    this.invalidateAll()
    this.requiresReclaim = true
  }

  handleNotification(method: string, data: unknown): void {
    if (!isRecord(data)) return
    if (method === 'lease.revoked' || method === 'lease.expired') {
      const leaseId = typeof data.leaseId === 'string' ? data.leaseId : undefined
      const fence = typeof data.fence === 'number' ? data.fence : undefined
      for (const [id, lease] of this.leases) {
        if ((leaseId === undefined || lease.leaseId === leaseId) && (fence === undefined || lease.fence <= fence)) {
          this.invalidateLease(id)
        }
      }
      return
    }
    if (method === 'policy.revoked' || method === 'policy.changed' || method === 'policy.revoke') {
      const nextVersion = typeof data.policyVersion === 'number' ? integerValue(data.policyVersion, 'policyVersion', 1) : undefined
      if (nextVersion !== undefined && nextVersion > this.policyVersion) {
        this.policyVersion = nextVersion
        this.invalidateAll()
        this.requiresReclaim = true
      }
    }
  }

  recordPolicy(data: unknown): void {
    if (!isRecord(data)) throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'The browser policy response is invalid')
    const policyVersion = integerValue(data.policyVersion, 'policyVersion', 1)
    if (!Array.isArray(data.grants)) throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'The browser policy grants are invalid')
    const grants: OriginGrant[] = []
    for (const [index, grant] of data.grants.entries()) {
      if (!isRecord(grant)) throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, `grants[${index}] must be an object`)
      const validated = validateOriginGrant(grant)
      if (validated.scope === 'user-persistent' && validated.singleUse === false && this.config.allowPersistentOriginGrants) {
        grants.push(validated)
      }
    }
    const blockedOrigins: string[] = []
    if (data.blockedOrigins !== undefined) {
      if (!Array.isArray(data.blockedOrigins)) throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'blockedOrigins must be an array')
      for (const [index, origin] of data.blockedOrigins.entries()) {
        const normalized = typeof origin === 'string' ? normalizeOrigin(origin) : null
        if (normalized === null) throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, `blockedOrigins[${index}] is invalid`)
        blockedOrigins.push(normalized)
      }
    }
    if (policyVersion < this.policyVersion) {
      throw new BrowserBridgeError(ERROR_CODES.POLICY_VERSION_MISMATCH, 'The browser policy version moved backwards')
    }
    if (policyVersion > this.policyVersion) this.invalidateAll()
    this.policyVersion = policyVersion
    this.grants = grants
    this.blockedOrigins = blockedOrigins
  }

  recordTabs(browserId: string, tabs: readonly TabInfo[]): void {
    for (const tab of tabs) {
      if (tab.tabKey.length === 0) continue
      const { title: _title, ...rest } = tab
      const title = sanitizeTitle(tab.title)
      this.tabs.set(tab.tabKey, { ...rest, ...(title === undefined ? {} : { title }) })
    }
    for (const [tabKey, lease] of this.leases) {
      if (lease.browserId !== browserId) continue
      const tab = this.tabs.get(tabKey)
      if (tab === undefined) this.invalidateLease(lease.leaseId)
    }
  }

  addLease(lease: TabLease, snapshot?: PageSnapshot): TabLease {
    if (lease.sessionId !== this.sessionId) {
      throw new BrowserBridgeError(ERROR_CODES.LEASE_CONFLICT, 'The browser host returned a lease for another Session')
    }
    const now = Date.now()
    const bounded: TabLease = { ...lease, expiresAt: Math.min(lease.expiresAt, now + this.config.leaseTtlMs) }
    if (bounded.expiresAt <= now) throw new BrowserBridgeError(ERROR_CODES.LEASE_EXPIRED, 'The browser host returned an expired lease')
    for (const [id, current] of this.leases) {
      if (id !== bounded.leaseId && current.tabKey === bounded.tabKey) this.invalidateLease(id)
    }
    this.leases.set(bounded.leaseId, bounded)
    this.requiresReclaim = false
    if (snapshot !== undefined) this.storeSnapshot(snapshot, bounded)
    return bounded
  }

  requireLease(args: LeaseCommandArgs, capability?: Capability): TabLease {
    const current = this.leases.get(args.leaseId)
    if (current === undefined) throw new BrowserBridgeError(ERROR_CODES.LEASE_REQUIRED, 'No active tab lease; list and claim the tab first')
    const lease = expireIfNeeded(current)
    if (lease !== current) {
      this.invalidateLease(current.leaseId)
      throw new BrowserBridgeError(ERROR_CODES.LEASE_EXPIRED, 'The tab lease expired; list and claim the tab again')
    }
    if (lease.browserId !== args.browserId) {
      throw new BrowserBridgeError(ERROR_CODES.LEASE_CONFLICT, 'The lease belongs to another browser')
    }
    try {
      return validateLeaseCommand(lease, {
        leaseId: args.leaseId,
        fence: args.fence,
        policyVersion: this.policyVersion > 0 ? this.policyVersion : lease.policyVersion,
        origin: lease.origin,
        ...(capability === undefined ? {} : { capability }),
      })
    } catch (error) {
      throw new BrowserBridgeError(
        isRecord(error) && typeof error.code === 'string' ? error.code : ERROR_CODES.LEASE_CONFLICT,
        error instanceof Error ? error.message : 'The tab lease command was rejected',
        undefined,
        { cause: error },
      )
    }
  }

  requireSnapshot(snapshotId: string, lease: TabLease): PageSnapshot {
    const snapshot = this.snapshots.get(snapshotId)
    if (snapshot === undefined || snapshot.expiresAt <= Date.now()) {
      throw new BrowserBridgeError(ERROR_CODES.SNAPSHOT_EXPIRED, 'The snapshot is missing or expired; take a fresh snapshot')
    }
    if (snapshot.leaseId !== lease.leaseId || snapshot.fence !== lease.fence || snapshot.origin !== lease.origin) {
      throw new BrowserBridgeError(ERROR_CODES.SNAPSHOT_EXPIRED, 'The snapshot belongs to an older lease or document')
    }
    return snapshot
  }

  storeSnapshot(snapshot: PageSnapshot, lease: TabLease): PageSnapshot {
    if (snapshot.leaseId !== lease.leaseId || snapshot.fence !== lease.fence || snapshot.origin !== lease.origin) {
      throw new BrowserBridgeError(ERROR_CODES.SNAPSHOT_EXPIRED, 'The browser host returned a snapshot for an older lease or document')
    }
    const now = Date.now()
    const bounded: PageSnapshot = {
      ...snapshot,
      expiresAt: Math.min(snapshot.expiresAt, now + this.config.snapshotTtlMs),
      nodes: snapshot.nodes.map(node => sanitizeNode(node)),
    }
    if (bounded.expiresAt <= now) throw new BrowserBridgeError(ERROR_CODES.SNAPSHOT_EXPIRED, 'The browser host returned an expired snapshot')
    this.snapshots.set(bounded.snapshotId, bounded)
    return bounded
  }

  invalidateSnapshots(leaseId: string): void {
    for (const [id, snapshot] of this.snapshots) {
      if (snapshot.leaseId === leaseId) this.snapshots.delete(id)
    }
  }

  invalidateLease(leaseId: string): void {
    this.leases.delete(leaseId)
    this.invalidateSnapshots(leaseId)
  }

  invalidateAll(): void {
    this.leases.clear()
    this.snapshots.clear()
    this.grants = []
    this.blockedOrigins = []
  }

  leaseSummaries(): Array<{ tabKey: string; leaseId: string; fence: number; origin: string; state: TabLease['state']; capabilities: Capability[]; expiresAt: number }> {
    return [...this.leases.values()].map(lease => ({
      tabKey: lease.tabKey,
      leaseId: lease.leaseId,
      fence: lease.fence,
      origin: lease.origin,
      state: lease.state,
      capabilities: [...lease.capabilities],
      expiresAt: lease.expiresAt,
    }))
  }
}

function sanitizeNode(node: SnapshotNode): SnapshotNode {
  const attributes = node.attributes === undefined ? undefined : Object.fromEntries(
    Object.entries(node.attributes)
      .filter(([key]) => !/value|password|passwd|token|secret|credential|otp|cookie/i.test(key))
      .map(([key, value]) => [key, value.slice(0, 256)]),
  )
  const { value: _value, attributes: _attributes, ...rest } = node
  return {
    ...rest,
    // Ordinary snapshots never expose current input values.
    ...(node.credential ? { name: '[credential field]' } : {}),
    ...(attributes === undefined ? {} : { attributes }),
  }
}
