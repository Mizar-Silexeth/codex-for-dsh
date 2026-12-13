import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef, SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import BrowserUseRegistry from '@deepseek-ai/dsh-browser-use'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolsService from '@deepseek-ai/dsh-tools'
import {
  ERROR_CODES,
  FrameDecoder,
  PROTOCOL_VERSION,
  encodeFrame,
  validateNotification,
  validateRequest,
  type ApprovalGrant,
  type AssetRef,
  type BrowserInfo,
  type PageSnapshot,
  type RequestEnvelope,
  type TabInfo,
  type TabLease,
} from 'dsh-browser-contracts'
import * as Provider from '../src/index.js'
import { hashAction } from '../src/util.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)
const PNG_SHA256 = createHash('sha256').update(PNG).digest('hex')
const BROWSER: BrowserInfo = {
  browserId: 'browser-1',
  family: 'chrome',
  browserBootId: 'boot-1',
  extensionInstanceId: 'extension-1',
  displayName: 'Isolated Chromium',
}
const LIMITS = {
  maxFrameBytes: 8 * 1024 * 1024,
  maxTabsPerSession: 8,
  maxSnapshotNodes: 200,
  maxSnapshotChars: 20_000,
  maxAssetBytes: 32 * 1024 * 1024,
  heartbeatIntervalMs: 50,
  heartbeatTimeoutMs: 200,
}

interface RecordedRequest {
  method: string
  data: Record<string, unknown>
  connectionId: string
  sessionId?: string
  callId?: string
}

class FakeNativeHost {
  readonly requests: RecordedRequest[] = []
  readonly approvalCalls: Array<{ toolName: string; callId?: string; reason?: string }> = []
  readonly savedImages: Array<{ input: SaveImageAttachment; ref: ImageAttachmentRef }> = []
  readonly pongs: Array<{ connectionId: string; data: unknown }> = []
  connections = 0
  hellos = 0
  activeBusiness = 0
  maxActiveBusiness = 0
  approvalOutcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable' = 'unavailable'
  beforeRespond: ((request: RequestEnvelope) => void | Promise<void>) | undefined
  onGoodbye: (() => void) | undefined
  private readonly sockets = new Set<Socket>()
  private readonly connectionIds = new Map<Socket, string>()
  private readonly leases = new Map<string, TabLease>()
  private server: Server | undefined
  private runtimeDir = ''
  private socketPath = ''
  private nextConnection = 0
  private nextLease = 0
  private revision = 0

  async start(): Promise<void> {
    this.runtimeDir = await mkdtemp(join(tmpdir(), 'dsh-browser-provider-'))
    this.socketPath = join(this.runtimeDir, 'host.sock')
    this.server = createServer(socket => this.accept(socket))
    await new Promise<void>((resolveListen, rejectListen) => {
      this.server!.once('error', rejectListen)
      this.server!.listen(this.socketPath, resolveListen)
    })
    if (process.platform !== 'win32') await chmod(this.socketPath, 0o600)
    await writeFile(join(this.runtimeDir, 'daemon.json'), JSON.stringify({
      version: 1,
      socketPath: this.socketPath,
      daemonInstanceId: 'daemon-1',
      daemonPid: process.pid,
      parentPid: process.pid,
      bootstrapSecret: 'bootstrap-secret-that-is-long-enough',
      chromiumCapabilityToken: 'chromium-token-that-is-long-enough',
      protocolVersion: PROTOCOL_VERSION,
      createdAt: Date.now(),
      limits: LIMITS,
    }), { mode: 0o600 })
  }

  get directory(): string {
    return this.runtimeDir
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    if (this.server !== undefined) {
      await new Promise<void>(resolveClose => this.server!.close(() => resolveClose()))
      this.server = undefined
    }
    if (this.runtimeDir !== '') await rm(this.runtimeDir, { recursive: true, force: true })
  }

  dropConnections(): void {
    for (const socket of this.sockets) socket.destroy()
  }

  sendHostPing(connectionId?: string): void {
    for (const socket of this.sockets) {
      socket.write(encodeFrame({
        jsonrpc: '2.0',
        method: 'system.ping',
        params: {
          v: PROTOCOL_VERSION,
          connectionId: connectionId ?? this.connectionIds.get(socket),
          data: {},
        },
      }))
    }
  }

  private accept(socket: Socket): void {
    this.connections += 1
    this.sockets.add(socket)
    const decoder = new FrameDecoder()
    socket.on('data', chunk => {
      let frames: unknown[]
      try {
        frames = decoder.push(chunk)
      } catch {
        socket.destroy()
        return
      }
      for (const frame of frames) {
        if (isRecord(frame) && typeof frame.method === 'string' && !Object.hasOwn(frame, 'id')) {
          let notification
          try {
            notification = validateNotification(frame)
          } catch {
            socket.destroy()
            return
          }
          if (notification.method !== 'system.pong' || notification.params.connectionId !== this.connectionIds.get(socket)) {
            socket.destroy()
            return
          }
          this.pongs.push({ connectionId: notification.params.connectionId, data: notification.params.data })
          continue
        }
        let request: RequestEnvelope
        try {
          request = validateRequest(frame)
        } catch {
          socket.destroy()
          return
        }
        void this.handle(socket, request)
      }
    })
    socket.on('close', () => {
      this.sockets.delete(socket)
      this.connectionIds.delete(socket)
    })
    socket.on('error', () => {})
  }

  private async handle(socket: Socket, request: RequestEnvelope): Promise<void> {
    const data = isRecord(request.params.data) ? request.params.data : {}
    if (request.method !== 'system.hello' && request.method !== 'system.ping' && request.method !== 'system.goodbye') {
      this.activeBusiness += 1
      this.maxActiveBusiness = Math.max(this.maxActiveBusiness, this.activeBusiness)
    }
    try {
      await this.beforeRespond?.(request)
      this.requests.push({
        method: request.method,
        data,
        connectionId: request.params.connectionId,
        ...(request.params.sessionId === undefined ? {} : { sessionId: request.params.sessionId }),
        ...(request.params.callId === undefined ? {} : { callId: request.params.callId }),
      })
      if (request.method === 'system.hello') {
        this.hellos += 1
        const connectionId = `conn-${++this.nextConnection}`
        this.connectionIds.set(socket, connectionId)
        this.respond(socket, request.id, {
          connectionId,
          daemonInstanceId: 'daemon-1',
          serverNonce: 'server-nonce-that-is-long-enough',
          policyVersion: 1,
          limits: LIMITS,
        })
        return
      }
      if (request.method === 'system.ping') {
        this.respond(socket, request.id, {})
        return
      }
      if (request.method === 'system.goodbye') {
        this.onGoodbye?.()
        this.respond(socket, request.id, {})
        socket.end()
        return
      }
      if (request.params.connectionId !== this.connectionIds.get(socket)) {
        this.error(socket, request.id, ERROR_CODES.AUTH_FAILED)
        return
      }
      switch (request.method) {
        case 'browsers.list':
          this.respond(socket, request.id, { browsers: [BROWSER] })
          return
        case 'policy.get':
          this.respond(socket, request.id, { policyVersion: 1, grants: [] })
          return
        case 'tabs.list':
          this.respond(socket, request.id, { tabs: this.tabs() })
          return
        case 'tabs.claim':
          this.claim(socket, request, data)
          return
        case 'tabs.release': {
          const lease = this.leases.get(String(data.leaseId))
          if (lease === undefined) this.error(socket, request.id, ERROR_CODES.LEASE_NOT_FOUND)
          else {
            this.leases.delete(lease.leaseId)
            this.respond(socket, request.id, { released: true, leaseId: lease.leaseId, fence: lease.fence })
          }
          return
        }
        case 'tabs.navigate': {
          const lease = this.requireLease(socket, request, data)
          if (lease === undefined) return
          const origin = new URL(String(data.url)).origin
          const next: TabLease = { ...lease, origin, fence: lease.fence + 1, lastHeartbeatAt: Date.now() }
          this.leases.set(next.leaseId, next)
          this.respond(socket, request.id, { lease: next })
          return
        }
        case 'tabs.snapshot': {
          const lease = this.requireLease(socket, request, data)
          if (lease === undefined) return
          this.respond(socket, request.id, { leaseId: lease.leaseId, fence: lease.fence, snapshot: this.snapshot(lease) })
          return
        }
        case 'tabs.act': {
          const lease = this.requireLease(socket, request, data)
          if (lease === undefined) return
          if (data.action !== 'click' && data.action !== 'type' && data.action !== 'scroll' && data.action !== 'press') {
            this.error(socket, request.id, ERROR_CODES.INVALID_MESSAGE)
            return
          }
          this.respond(socket, request.id, { ok: true })
          return
        }
        case 'policy.grantOnce':
          if (!isRecord(data.grant)) this.error(socket, request.id, ERROR_CODES.INVALID_MESSAGE)
          else this.respond(socket, request.id, { grantId: String(data.grant.approvalRequestId), consumed: true })
          return
        case 'tabs.screenshot': {
          const lease = this.requireLease(socket, request, data)
          if (lease === undefined) return
          const now = Date.now()
          const asset: AssetRef = {
            assetId: 'asset-1',
            name: 'shot.png',
            mime: 'image/png',
            bytes: PNG.byteLength,
            sha256: PNG_SHA256,
            origin: lease.origin,
            leaseId: lease.leaseId,
            createdAt: now,
            expiresAt: now + 900_000,
          }
          this.respond(socket, request.id, { asset })
          return
        }
        case 'assets.read':
          this.respond(socket, request.id, {
            asset: {
              assetId: String(data.assetId), name: 'shot.png', mime: 'image/png', bytes: PNG.byteLength,
              sha256: PNG_SHA256, createdAt: Date.now() - 1, expiresAt: Date.now() + 900_000,
            },
            dataBase64: PNG.toString('base64'),
          })
          return
        default:
          this.error(socket, request.id, ERROR_CODES.POLICY_DENIED)
      }
    } catch (error) {
      this.error(socket, request.id, isRecord(error) && typeof error.code === 'string' ? error.code : ERROR_CODES.INTERNAL)
    } finally {
      if (!['system.hello', 'system.ping', 'system.goodbye'].includes(request.method)) this.activeBusiness -= 1
    }
  }

  private claim(socket: Socket, request: RequestEnvelope, data: Record<string, unknown>): void {
    for (const lease of this.leases.values()) {
      if (lease.tabKey === data.tabKey) {
        this.error(socket, request.id, ERROR_CODES.LEASE_CONFLICT)
        return
      }
    }
    const now = Date.now()
    const lease: TabLease = {
      leaseId: `lease-${++this.nextLease}`,
      tabKey: String(data.tabKey),
      browserId: String(data.browserId),
      sessionId: String(request.params.sessionId),
      owner: 'dsh',
      state: 'attached',
      fence: 1,
      origin: String(data.expectedOrigin),
      capabilities: Array.isArray(data.requestedCapabilities) ? data.requestedCapabilities as TabLease['capabilities'] : ['read', 'interact'],
      policyVersion: 1,
      createdAt: now,
      expiresAt: now + 300_000,
      lastHeartbeatAt: now,
    }
    this.leases.set(lease.leaseId, lease)
    this.respond(socket, request.id, { lease })
  }

  private requireLease(socket: Socket, request: RequestEnvelope, data: Record<string, unknown>): TabLease | undefined {
    const lease = this.leases.get(String(data.leaseId))
    if (lease === undefined) {
      this.error(socket, request.id, ERROR_CODES.LEASE_NOT_FOUND)
      return undefined
    }
    if (lease.fence !== data.fence) {
      this.error(socket, request.id, ERROR_CODES.FENCE_MISMATCH)
      return undefined
    }
    if (lease.sessionId !== request.params.sessionId) {
      this.error(socket, request.id, ERROR_CODES.LEASE_CONFLICT)
      return undefined
    }
    return lease
  }

  private tabs(): TabInfo[] {
    const sharedLease = [...this.leases.values()].find(lease => lease.tabKey === 'tab-1')
    return [
      {
        tabKey: 'tab-1', tabId: 1, windowId: 1, title: 'Shared fixture', url: 'https://example.test/path?secret=1',
        origin: sharedLease?.origin ?? 'https://example.test', active: true, sharedByUser: true,
        leaseState: sharedLease === undefined ? 'available' : sharedLease.state,
      },
      {
        tabKey: 'tab-2', tabId: 2, windowId: 1, title: 'Do not enumerate', url: 'https://private.test/secret',
        origin: 'https://private.test', active: false, sharedByUser: false, leaseState: 'available',
      },
    ]
  }

  private snapshot(lease: TabLease): PageSnapshot {
    const now = Date.now()
    this.revision += 1
    return {
      snapshotId: `snapshot-${this.revision}`,
      leaseId: lease.leaseId,
      fence: lease.fence,
      documentKey: 'document-1',
      frameId: 'frame-1',
      loaderId: 'loader-1',
      origin: lease.origin,
      revision: this.revision,
      nodes: [
        { nodeId: 'button-1', role: 'button', name: 'Continue', frameId: 'frame-1', credential: false },
        { nodeId: 'input-1', role: 'textbox', name: 'Message', frameId: 'frame-1', credential: false },
        { nodeId: 'password-1', role: 'textbox', frameId: 'frame-1', credential: true },
      ],
      truncated: false,
      createdAt: now,
      expiresAt: now + 30_000,
    }
  }

  private respond(socket: Socket, id: string, data: unknown): void {
    try {
      socket.write(encodeFrame({ jsonrpc: '2.0', id, result: { v: PROTOCOL_VERSION, data } }))
    } catch {
      socket.destroy()
    }
  }

  private error(socket: Socket, id: string, code: string): void {
    try {
      socket.write(encodeFrame({
        jsonrpc: '2.0', id,
        error: { code, message: code, retryable: false },
      }))
    } catch {
      socket.destroy()
    }
  }
}

interface Harness {
  ctx: Context
  host: FakeNativeHost
  agents: Map<string, Agent>
  provider: { dispose(): Promise<void> } | undefined
  mount(config?: Record<string, unknown>): Promise<{ dispose(): Promise<void> }>
  agent(id: string): Promise<Agent>
  execute(agent: Agent, name: string, args: unknown, callId?: string): ReturnType<typeof executeToolFixture>
}

let harness: Harness | undefined
let callSequence = 0

beforeEach(async () => {
  callSequence = 0
  const host = new FakeNativeHost()
  await host.start()
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  await ctx.plugin(BrowserUseRegistry)
  const agents = new Map<string, Agent>()
  ctx.provide('agents', { get: (id: string) => agents.get(id) } as never)
  ctx.provide('approval', {
    async request(request: { agent: Agent; toolName: string; callId?: string; reason?: string }) {
      harness!.host.approvalCalls.push({ toolName: request.toolName, callId: request.callId, reason: request.reason })
      return ctx.waterfall(request.agent as never, 'approval/request' as never, request, async () => host.approvalOutcome) as Promise<never>
    },
  } as never)
  ctx.provide('attachments', {
    async saveImage(input: SaveImageAttachment) {
      const ref: ImageAttachmentRef = {
        attachmentId: `attachment-${host.savedImages.length + 1}` as ImageAttachmentRef['attachmentId'],
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1,
        height: 1,
        ...(input.name === undefined ? {} : { name: input.name }),
      }
      host.savedImages.push({ input, ref })
      return ref
    },
  } as never)
  let provider: { dispose(): Promise<void> } | undefined
  const value: Harness = {
    ctx,
    host,
    agents,
    get provider() { return provider },
    set provider(next) { provider = next },
    async mount(config = {}) {
      const mounted = ctx.plugin(Provider, {
        enabled: true,
        runtimeDir: host.directory,
        heartbeatIntervalMs: 50,
        heartbeatTimeoutMs: 200,
        requestTimeoutMs: 2_000,
        connectTimeoutMs: 2_000,
        maxReconnectDelayMs: 100,
        ...config,
      })
      await mounted
      provider = mounted
      return mounted
    },
    async agent(id) {
      const fiber = ctx.plugin({ name: `fake-agent-${id}`, apply() {} })
      await fiber
      const agent = { id, session: { id }, ctx: fiber.ctx } as unknown as Agent
      agents.set(id, agent)
      return agent
    },
    execute(agent, name, args, callId = `call-${++callSequence}`) {
      return executeToolFixture(ctx, {
        agent,
        name,
        arguments: args,
        callId: ToolCallId(callId),
        signal: new AbortController().signal,
      })
    },
  }
  harness = value
})

afterEach(async () => {
  const current = harness
  harness = undefined
  if (current === undefined) return
  await current.provider?.dispose()
  await current.ctx.fiber.dispose()
  await current.host.close()
})

test('disabled provider registers no slot or tools and opens no socket', async () => {
  const current = harness!
  await current.mount({ enabled: false })
  assert.equal(current.ctx.browserUse.providerName, undefined)
  assert.equal(current.ctx.tools.schemas().filter(tool => tool.name.startsWith('browser_')).length, 0)
  assert.equal(current.host.connections, 0)
})

test('provider connects lazily, owns one slot, and removes tools before closing the host', async () => {
  const current = harness!
  const provider = await current.mount()
  assert.equal(current.ctx.browserUse.providerName, 'dsh-browser-extension')
  assert.equal(current.ctx.tools.schemas().filter(tool => tool.name.startsWith('browser_')).length, 10)
  assert.equal(current.host.connections, 0)
  await assert.rejects(async () => current.mount(), /already registered/u)

  const agent = await current.agent('lazy')
  const result = await current.execute(agent, 'browser_status', {})
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.connections, 1)

  let observedTools = -1
  let observedProvider: string | undefined
  current.host.onGoodbye = () => {
    observedTools = current.ctx.tools.schemas().filter(tool => tool.name.startsWith('browser_')).length
    observedProvider = current.ctx.browserUse.providerName
  }
  await provider.dispose()
  assert.equal(observedTools, 0)
  assert.equal(observedProvider, 'dsh-browser-extension')
  assert.equal(current.ctx.browserUse.providerName, undefined)
})

test('shared tab claim, snapshot binding, fence checks, and credential redaction', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('shared')
  const listed = await current.execute(agent, 'browser_tabs_list', {})
  assert.equal(listed.isError, false, JSON.stringify(listed))
  const listedValue = JSON.parse((listed.content[0] as { text: string }).text) as { tabs: Array<Record<string, unknown>> }
  assert.deepEqual(listedValue.tabs.map(tab => tab.tabKey), ['tab-1'])

  const claimed = await current.execute(agent, 'browser_tab_claim', {
    browserId: 'browser-1', tabKey: 'tab-1', expectedOrigin: 'https://example.test',
  })
  assert.equal(claimed.isError, false, JSON.stringify(claimed))
  assert.equal(current.host.approvalCalls.length, 0)
  const claimRequest = current.host.requests.find(request => request.method === 'tabs.claim')!
  assert.equal(claimRequest.data.approvalGrant, undefined)

  const claimedValue = JSON.parse((claimed.content[0] as { text: string }).text) as { lease: TabLease }
  const snapshot = await current.execute(agent, 'browser_snapshot', {
    browserId: 'browser-1', leaseId: claimedValue.lease.leaseId, fence: claimedValue.lease.fence,
  })
  assert.equal(snapshot.isError, false, JSON.stringify(snapshot))
  const snapshotValue = JSON.parse((snapshot.content[0] as { text: string }).text) as { snapshot: PageSnapshot }
  assert.equal(snapshotValue.snapshot.nodes.find(node => node.nodeId === 'password-1')?.value, undefined)
  assert.equal(snapshotValue.snapshot.nodes.find(node => node.nodeId === 'password-1')?.name, '[credential field]')

  const wrongFence = await current.execute(agent, 'browser_click', {
    browserId: 'browser-1', leaseId: claimedValue.lease.leaseId, fence: claimedValue.lease.fence + 1,
    snapshotId: snapshotValue.snapshot.snapshotId, nodeId: 'button-1',
  })
  assert.equal(wrongFence.isError, true)
  assert.equal(wrongFence.error?.info?.code, ERROR_CODES.FENCE_MISMATCH, JSON.stringify(wrongFence))
  assert.equal(current.host.requests.filter(request => request.method === 'tabs.act').length, 0)

  const credential = await current.execute(agent, 'browser_type', {
    browserId: 'browser-1', leaseId: claimedValue.lease.leaseId, fence: claimedValue.lease.fence,
    snapshotId: snapshotValue.snapshot.snapshotId, nodeId: 'password-1', text: 'hunter2',
  })
  assert.equal(credential.isError, true)
  assert.equal(credential.error?.info?.code, ERROR_CODES.POLICY_DENIED)

  const clicked = await current.execute(agent, 'browser_click', {
    browserId: 'browser-1', leaseId: claimedValue.lease.leaseId, fence: claimedValue.lease.fence,
    snapshotId: snapshotValue.snapshot.snapshotId, nodeId: 'button-1',
  })
  assert.equal(clicked.isError, false)
})

test('one-shot approval is bound to call, origin, capabilities, policy version, and action hash', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const agent = await current.agent('approval')
  await current.execute(agent, 'browser_tabs_list', {})
  const claimed = await current.execute(agent, 'browser_tab_claim', {
    browserId: 'browser-1', tabKey: 'tab-1', expectedOrigin: 'https://example.test', capabilities: ['read', 'screenshot'],
  })
  assert.equal(claimed.isError, false)
  assert.equal(current.host.approvalCalls.length, 1)
  const request = current.host.requests.find(item => item.method === 'tabs.claim')!
  const grant = request.data.approvalGrant as ApprovalGrant
  assert.equal(grant.sessionId, 'approval')
  assert.equal(grant.callId, request.callId)
  assert.equal(grant.origin, 'https://example.test')
  assert.deepEqual(grant.capabilities, ['read', 'screenshot'])
  assert.equal(grant.policyVersion, 1)
  assert.equal(grant.singleUse, true)
  assert.equal(grant.actionHash, hashAction('tabs.claim', {
    browserId: 'browser-1', tabKey: 'tab-1', expectedOrigin: 'https://example.test', requestedCapabilities: ['read', 'screenshot'],
  }))
})

for (const outcome of ['rejected', 'cancelled', 'unavailable'] as const) {
  test(`approval ${outcome} fails closed before claim reaches the host`, async () => {
    const current = harness!
    current.host.approvalOutcome = outcome
    await current.mount()
    const agent = await current.agent(`approval-${outcome}`)
    await current.execute(agent, 'browser_tabs_list', {})
    const result = await current.execute(agent, 'browser_tab_claim', {
      browserId: 'browser-1', tabKey: 'tab-1', expectedOrigin: 'https://example.test', capabilities: ['read', 'screenshot'],
    })
    assert.equal(result.isError, true)
    assert.equal(current.host.requests.filter(request => request.method === 'tabs.claim').length, 0)
  })
}

test('navigation asks for the target origin without exposing URL query and invalidates old snapshots', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const agent = await current.agent('navigate')
  await current.execute(agent, 'browser_tabs_list', {})
  const claimed = await current.execute(agent, 'browser_tab_claim', {
    browserId: 'browser-1', tabKey: 'tab-1', expectedOrigin: 'https://example.test', capabilities: ['read', 'interact', 'navigate'],
  })
  assert.equal(claimed.isError, false)
  const claimedValue = JSON.parse((claimed.content[0] as { text: string }).text) as { lease: TabLease }
  const snapshot = await current.execute(agent, 'browser_snapshot', {
    browserId: 'browser-1', leaseId: claimedValue.lease.leaseId, fence: claimedValue.lease.fence,
  })
  assert.equal(snapshot.isError, false, JSON.stringify(snapshot))
  const snapshotValue = JSON.parse((snapshot.content[0] as { text: string }).text) as { snapshot: PageSnapshot }
  const navigated = await current.execute(agent, 'browser_navigate', {
    browserId: 'browser-1', leaseId: claimedValue.lease.leaseId, fence: claimedValue.lease.fence,
    url: 'https://other.test/path?secret=do-not-show#fragment',
  })
  assert.equal(navigated.isError, false, JSON.stringify(navigated))
  const navigationApproval = current.host.approvalCalls.find(call => call.reason?.includes('Navigate tab'))
  assert.ok(navigationApproval)
  assert.match(navigationApproval.reason!, /other\.test/u)
  assert.doesNotMatch(navigationApproval.reason!, /secret=do-not-show|#fragment|https:\/\/other\.test\/path/u)
  const grantRequest = current.host.requests.find(request => request.method === 'policy.grantOnce')!
  assert.equal((grantRequest.data.grant as ApprovalGrant).origin, 'https://other.test')

  const stale = await current.execute(agent, 'browser_click', {
    browserId: 'browser-1', leaseId: claimedValue.lease.leaseId, fence: claimedValue.lease.fence,
    snapshotId: snapshotValue.snapshot.snapshotId, nodeId: 'button-1',
  })
  assert.equal(stale.isError, true)
  assert.equal(stale.error?.info?.code, ERROR_CODES.FENCE_MISMATCH)
})

test('heartbeat reconnect clears leases and never replays side effects', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('reconnect')
  await current.execute(agent, 'browser_tabs_list', {})
  const claimed = await current.execute(agent, 'browser_tab_claim', {
    browserId: 'browser-1', tabKey: 'tab-1', expectedOrigin: 'https://example.test',
  })
  assert.equal(claimed.isError, false)
  const claimedValue = JSON.parse((claimed.content[0] as { text: string }).text) as { lease: TabLease }
  current.host.dropConnections()
  await waitFor(async () => {
    const status = await current.execute(agent, 'browser_status', {})
    if (status.isError) return false
    const value = JSON.parse((status.content[0] as { text: string }).text) as { state: string; requiresReclaim: boolean }
    return value.state === 'ready' && value.requiresReclaim
  })
  assert.ok(current.host.hellos >= 2)
  assert.equal(current.host.requests.filter(request => request.method === 'tabs.act').length, 0)
  const stale = await current.execute(agent, 'browser_snapshot', {
    browserId: 'browser-1', leaseId: claimedValue.lease.leaseId, fence: claimedValue.lease.fence,
  })
  assert.equal(stale.isError, true)
  assert.equal(stale.error?.info?.code, ERROR_CODES.LEASE_REQUIRED)
})

test('host ping is answered and ping responses keep a short heartbeat alive', async () => {
  const current = harness!
  await current.mount({ heartbeatIntervalMs: 50, heartbeatTimeoutMs: 200 })
  const agent = await current.agent('host-ping')
  const first = await current.execute(agent, 'browser_status', {})
  assert.equal(first.isError, false, JSON.stringify(first))

  current.host.sendHostPing()
  await waitFor(() => current.host.pongs.length === 1)
  assert.equal(current.host.pongs[0]?.connectionId, 'conn-1')
  assert.deepEqual(current.host.pongs[0]?.data, {})

  await new Promise(resolve => setTimeout(resolve, 350))
  const second = await current.execute(agent, 'browser_status', {})
  assert.equal(second.isError, false, JSON.stringify(second))
  const value = JSON.parse((second.content[0] as { text: string }).text) as { state: string }
  assert.equal(value.state, 'ready')
  assert.equal(current.host.hellos, 1)
})

test('host ping with a mismatched connection id fails closed', async () => {
  const current = harness!
  await current.mount({ heartbeatIntervalMs: 50, heartbeatTimeoutMs: 200 })
  const agent = await current.agent('host-ping-wrong-id')
  const first = await current.execute(agent, 'browser_status', {})
  assert.equal(first.isError, false, JSON.stringify(first))

  current.host.sendHostPing('wrong-connection')
  await waitFor(() => current.host.hellos >= 2)
  assert.equal(current.host.pongs.length, 0)
})

test('screenshot bytes are verified and imported as an attachment without base64 or paths', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const agent = await current.agent('screenshot')
  await current.execute(agent, 'browser_tabs_list', {})
  const claimed = await current.execute(agent, 'browser_tab_claim', {
    browserId: 'browser-1', tabKey: 'tab-1', expectedOrigin: 'https://example.test', capabilities: ['read', 'screenshot'],
  })
  assert.equal(claimed.isError, false)
  const claimedValue = JSON.parse((claimed.content[0] as { text: string }).text) as { lease: TabLease }
  const result = await current.execute(agent, 'browser_screenshot', {
    browserId: 'browser-1', leaseId: claimedValue.lease.leaseId, fence: claimedValue.lease.fence,
  })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.savedImages.length, 1)
  assert.deepEqual(Buffer.from(current.host.savedImages[0]!.input.data), PNG)
  assert.equal(current.host.savedImages[0]!.input.name, 'shot.png')
  assert.equal(result.content.some(block => block.type === 'image'), true)
  const text = result.content.filter(block => block.type === 'text').map(block => block.type === 'text' ? block.text : '').join('\n')
  assert.match(text, /attachment-1/u)
  assert.doesNotMatch(text, /dataBase64|iVBOR|host\.sock|daemon\.json/u)
})

test('high-risk configuration is rejected and no high-risk tools are registered', async () => {
  const current = harness!
  await assert.rejects(async () => current.mount({ allowRawCdp: true }))
  assert.equal(current.ctx.browserUse.providerName, undefined)
  await current.mount()
  const names = current.ctx.tools.schemas().map(tool => tool.name)
  assert.equal(names.some(name => /cdp|upload|download|list_all|asset_export/u.test(name)), false)
})

test('SessionResources serializes one Session and isolates competing Sessions', async () => {
  const current = harness!
  await current.mount()
  const first = await current.agent('serial')
  const second = await current.agent('parallel')
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  current.host.beforeRespond = async request => {
    if (request.method === 'browsers.list') await gate
  }
  const firstCall = current.execute(first, 'browser_status', {})
  const secondCall = current.execute(second, 'browser_status', {})
  await waitFor(() => current.host.activeBusiness === 2)
  assert.equal(current.host.maxActiveBusiness, 2)
  release!()
  assert.equal((await firstCall).isError, false)
  assert.equal((await secondCall).isError, false)

  current.host.beforeRespond = undefined
  await current.execute(first, 'browser_tabs_list', {})
  await current.execute(second, 'browser_tabs_list', {})
  const [firstClaim, secondClaim] = await Promise.all([
    current.execute(first, 'browser_tab_claim', { browserId: 'browser-1', tabKey: 'tab-1', expectedOrigin: 'https://example.test' }),
    current.execute(second, 'browser_tab_claim', { browserId: 'browser-1', tabKey: 'tab-1', expectedOrigin: 'https://example.test' }),
  ])
  assert.equal([firstClaim.isError, secondClaim.isError].filter(Boolean).length, 1)
})

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail('condition did not become true before the deadline')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
