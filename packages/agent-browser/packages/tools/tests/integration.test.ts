import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef, SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import BrowserUseRegistry from '@deepseek-ai/dsh-browser-use'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolsService from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import * as Provider from '../src/index.js'
import { Config as ToolsConfig } from '../src/config.js'
import { AGENT_BROWSER_ERROR_CODES } from '../src/errors.js'
import type {
  AgentBrowserActionResult,
  AgentBrowserAssetRef,
  AgentBrowserOpenInput,
  AgentBrowserService,
  AgentBrowserSnapshot,
  AgentBrowserStatus,
  AgentBrowserTakeoverInput,
  AgentBrowserTakeoverResult,
  NavigationApproval,
} from '../src/host-contract.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)
const PNG_SHA256 = createHash('sha256').update(PNG).digest('hex')

test('default tool timeout covers cold Chromium startup and navigation', () => {
  assert.equal(ToolsConfig({}).requestTimeoutMs, 120_000)
})

interface RecordedCall {
  method: string
  sessionId: string
  args: unknown
}

class FakeAgentBrowserHost implements AgentBrowserService {
  readonly calls: RecordedCall[] = []
  readonly approvalCalls: Array<{ toolName: string; callId?: string; reason?: string }> = []
  approvalChannelCalls = 0
  readonly savedImages: Array<{ input: SaveImageAttachment; ref: ImageAttachmentRef }> = []
  readonly disposedSessions: string[] = []
  readonly revealedSessions: string[] = []
  approvalOutcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable' = 'unavailable'
  approvalPolicy: 'ask' | 'never' = 'ask'
  approvalDelayMs = 0
  approvalGate: Promise<void> | undefined
  allowUnapprovedOpen = false
  snapshotDelayMs = 0
  snapshotGate: Promise<void> | undefined
  screenshotGate: Promise<void> | undefined
  screenshotPath = '/tmp/agent-browser-test-shot.png'
  takeoverMode: 'normal' | 'malformed' = 'normal'
  screenshotMode: 'bytes' | 'asset-only' = 'bytes'
  private readonly statuses = new Map<string, AgentBrowserStatus>()
  private readonly approvedOrigins = new Map<string, Set<string>>()
  private readonly consumedApprovals = new Set<string>()
  private revision = 0

  async status(agent: Agent, _signal?: AbortSignal, options: { includeUrlDetails?: boolean } = {}): Promise<AgentBrowserStatus> {
    this.record('status', agent, { includeUrlDetails: options.includeUrlDetails === true })
    return this.statuses.get(String(agent.session.id)) ?? this.blankStatus(String(agent.session.id))
  }

  async open(agent: Agent, input: AgentBrowserOpenInput): Promise<AgentBrowserStatus> {
    this.record('open', agent, input)
    const sessionId = String(agent.session.id)
    const current = this.statuses.get(sessionId) ?? this.blankStatus(sessionId)
    if (input.url === undefined) {
      const next = { ...current, url: 'about:blank', title: 'New Page', ready: true, revision: current.revision + 1, fence: current.fence + 1 }
      delete next.origin
      this.statuses.set(sessionId, next)
      return next
    }
    const origin = new URL(input.url).origin
    const approved = this.approvedOrigins.get(sessionId) ?? new Set<string>()
    if (!approved.has(origin) || input.approval !== undefined) {
      if (this.allowUnapprovedOpen && input.approval === undefined) {
        approved.add(origin)
        this.approvedOrigins.set(sessionId, approved)
      } else {
        const approval = input.approval
        if (approval === undefined) throw Object.assign(new Error('APPROVAL_REQUIRED'), { code: 'APPROVAL_REQUIRED' })
        this.validateApproval(approval, sessionId, origin)
        approved.add(origin)
        this.approvedOrigins.set(sessionId, approved)
      }
    }
    const next: AgentBrowserStatus = {
      ...current,
      url: input.url,
      title: `Page at ${origin}`,
      ready: true,
      origin,
      revision: current.revision + 1,
      fence: current.fence + 1,
    }
    this.statuses.set(sessionId, next)
    return next
  }

  async navigateUser(agent: Agent, url: string): Promise<AgentBrowserStatus> {
    this.record('navigateUser', agent, { url })
    const sessionId = String(agent.session.id)
    const current = this.statuses.get(sessionId) ?? this.blankStatus(sessionId)
    const origin = new URL(url).origin
    const next: AgentBrowserStatus = {
      ...current,
      url,
      title: `Page at ${origin}`,
      ready: true,
      origin,
      revision: current.revision + 1,
      fence: current.fence + 1,
    }
    this.statuses.set(sessionId, next)
    this.approvedOrigins.set(sessionId, new Set([origin]))
    return next
  }

  async reveal(agent: Agent): Promise<void> {
    this.revealedSessions.push(String(agent.session.id))
  }

  async snapshot(agent: Agent, _signal?: AbortSignal, options: { includeUrlDetails?: boolean } = {}): Promise<AgentBrowserSnapshot> {
    this.record('snapshot', agent, { includeUrlDetails: options.includeUrlDetails === true })
    if (this.snapshotGate) await this.snapshotGate
    if (this.snapshotDelayMs) await new Promise(resolve => setTimeout(resolve, this.snapshotDelayMs))
    const status = this.statuses.get(String(agent.session.id)) ?? this.blankStatus(String(agent.session.id))
    this.revision += 1
    return {
      snapshotId: `snapshot-${this.revision}`,
      sessionId: String(agent.session.id),
      targetId: status.targetId ?? `target-${String(agent.session.id)}`,
      generation: status.generation ?? 1,
      revision: status.revision,
      fence: status.fence,
      ...(status.origin === undefined ? {} : { origin: status.origin }),
      url: status.url,
      title: status.title,
      nodes: [
        { nodeId: 'button-1', role: 'button', name: 'Continue', credential: false },
        { nodeId: 'input-1', role: 'textbox', name: 'Message', credential: false },
        { nodeId: 'password-1', role: 'textbox', name: 'Password', value: 'do-not-return', credential: true },
      ],
      truncated: false,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    }
  }

  async click(agent: Agent, input: unknown): Promise<AgentBrowserActionResult> {
    this.record('click', agent, input)
    return this.actionResult(agent, input)
  }

  async type(agent: Agent, input: unknown): Promise<AgentBrowserActionResult> {
    this.record('type', agent, input)
    return this.actionResult(agent, input)
  }

  async scroll(agent: Agent, input: unknown): Promise<AgentBrowserActionResult> {
    this.record('scroll', agent, input)
    return this.actionResult(agent, input)
  }

  async press(agent: Agent, input: unknown): Promise<AgentBrowserActionResult> {
    this.record('press', agent, input)
    return this.actionResult(agent, input)
  }

  async screenshot(agent: Agent, input: unknown) {
    this.record('screenshot', agent, input)
    if (this.screenshotGate) await this.screenshotGate
    const now = Date.now()
    const asset: AgentBrowserAssetRef = {
      assetId: 'asset-1',
      name: '../../shot.png',
      mime: 'image/png',
      bytes: PNG.byteLength,
      sha256: PNG_SHA256,
      createdAt: now,
      expiresAt: now + 60_000,
      path: this.screenshotPath,
      sessionId: String(agent.session.id),
    }
    return this.screenshotMode === 'bytes'
      ? { asset, bytes: PNG, path: this.screenshotPath }
      : { asset, path: this.screenshotPath }
  }

  async requestUserTakeover(agent: Agent, input: AgentBrowserTakeoverInput) {
    this.record('request_takeover', agent, input)
    const sessionId = String(agent.session.id)
    const current = this.statuses.get(sessionId) ?? this.blankStatus(sessionId)
    const next = { ...current, control: 'user' as const, revision: current.revision + 1, fence: current.fence + 1 }
    this.statuses.set(sessionId, next)
    this.approvedOrigins.delete(sessionId)
    if (this.takeoverMode === 'malformed') {
      return { ok: true, control: 'user', revision: next.revision, fence: next.fence, sessionId } as unknown as AgentBrowserTakeoverResult
    }
    return { ok: true as const, control: 'user' as const, revision: next.revision, fence: next.fence }
  }

  async readAsset(): Promise<Uint8Array> {
    return PNG
  }

  clearApprovals(sessionId: string): void {
    this.approvedOrigins.delete(sessionId)
  }

  async disposeSession(sessionId: string): Promise<void> {
    this.disposedSessions.push(sessionId)
    this.statuses.delete(sessionId)
    this.approvedOrigins.delete(sessionId)
  }

  private actionResult(agent: Agent, input: unknown): AgentBrowserActionResult {
    const status = this.statuses.get(String(agent.session.id)) ?? this.blankStatus(String(agent.session.id))
    const binding = input as { snapshotId?: string; revision?: number; fence?: number }
    if (typeof binding.snapshotId !== 'string' || binding.revision !== status.revision || binding.fence !== status.fence) {
      throw Object.assign(new Error('AGENT_BROWSER_STALE'), { code: AGENT_BROWSER_ERROR_CODES.STALE })
    }
    const next = { ...status, revision: status.revision + 1, fence: status.fence + 1 }
    this.statuses.set(String(agent.session.id), next)
    return { ok: true, revision: next.revision, fence: next.fence }
  }

  private validateApproval(approval: NavigationApproval, sessionId: string, origin: string): void {
    if (approval.singleUse !== true || approval.sessionId !== sessionId || approval.origin !== origin) {
      throw Object.assign(new Error('APPROVAL_MISMATCH'), { code: 'APPROVAL_MISMATCH' })
    }
    const expectedHash = `sha256:${createHash('sha256')
      .update('agent-browser.navigate\0', 'utf8')
      .update(sessionId, 'utf8')
      .update('\0', 'utf8')
      .update(origin, 'utf8')
      .digest('hex')}`
    if (approval.expiresAt <= Date.now() || approval.nonce.length !== 43 || approval.actionHash !== expectedHash) {
      throw Object.assign(new Error('APPROVAL_MISMATCH'), { code: 'APPROVAL_MISMATCH' })
    }
    if (this.consumedApprovals.has(approval.approvalRequestId)) {
      throw Object.assign(new Error('APPROVAL_REPLAYED'), { code: 'APPROVAL_REPLAYED' })
    }
    this.consumedApprovals.add(approval.approvalRequestId)
  }

  private blankStatus(sessionId: string): AgentBrowserStatus {
    return {
      sessionId,
      url: 'about:blank',
      title: 'New Page',
      ready: true,
      revision: 0,
      fence: 0,
      control: 'agent',
      generation: 1,
      targetId: `target-${sessionId}`,
      capabilities: { back: false, forward: false, websocketPolicy: 'same-origin', crashScope: 'session' } as AgentBrowserStatus['capabilities'],
      approvedOrigins: [],
    }
  }


  /** 测试用：直接种一个 Host 状态（含能力块），避免测试去摸 private 字段。 */
  seedStatus(sessionId: string, over: Partial<AgentBrowserStatus>): void {
    const base = this.statuses.get(sessionId) ?? this.blankStatus(sessionId)
    this.statuses.set(sessionId, { ...base, ...over })
  }
  private record(method: string, agent: Agent, args: unknown): AgentBrowserStatus {
    const sessionId = String(agent.session.id)
    this.calls.push({ method, sessionId, args })
    return this.statuses.get(sessionId) ?? this.blankStatus(sessionId)
  }
}

interface Harness {
  ctx: Context
  host: FakeAgentBrowserHost
  agents: Map<string, Agent>
  provider: { dispose(): Promise<void> } | undefined
  mount(config?: Record<string, unknown>): Promise<{ dispose(): Promise<void> }>
  agent(id: string): Promise<Agent>
  execute(agent: Agent, name: string, args: unknown, callId?: string, signal?: AbortSignal): ReturnType<typeof executeToolFixture>
}

let harness: Harness | undefined
let callSequence = 0

beforeEach(async () => {
  callSequence = 0
  const host = new FakeAgentBrowserHost()
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  ctx.tools.setExecutor({
    describe(tools) {
      return {
        schemas: tools.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
        knownNames: tools.map(tool => tool.name),
      }
    },
    async execute() { throw new Error('The prompt fixture executor does not dispatch batches') },
  })
  await ctx.plugin(BrowserUseRegistry)
  const agents = new Map<string, Agent>()
  ctx.provide('agents', { get: (id: string) => agents.get(id) } as never)
  ctx.provide('agentBrowser', host)
  ctx.provide('approval', {
    overrideOf() { return host.approvalPolicy },
    async request(request: { agent: Agent; toolName: string; callId?: string; reason?: string }) {
      host.approvalCalls.push({ toolName: request.toolName, callId: request.callId, reason: request.reason })
      if (host.approvalGate) await host.approvalGate
      if (host.approvalDelayMs) await new Promise(resolve => setTimeout(resolve, host.approvalDelayMs))
      return ctx.waterfall(request.agent as never, 'approval/request' as never, request, async () => {
        host.approvalChannelCalls += 1
        return host.approvalOutcome
      }) as Promise<never>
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
      const mounted = ctx.plugin(Provider, config)
      await mounted
      provider = mounted
      return mounted
    },
    async agent(id) {
      const fiber = ctx.plugin({ name: `fake-agent-${id}`, apply() {} })
      await fiber
      const agent = { id, session: { id, snapshotEvents: () => [] }, ctx: fiber.ctx } as unknown as Agent
      agents.set(id, agent)
      return agent
    },
    execute(agent, name, args, callId = `call-${++callSequence}`, signal = new AbortController().signal) {
      return executeToolFixture(ctx, {
        agent,
        name,
        arguments: args,
        callId: ToolCallId(callId),
        signal,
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
})

test('registers nine independent tools, keeps advanced actions callable, leaves browserUse empty, and explains proactive use', async () => {
  const current = harness!
  await current.mount()
  const schemas = current.ctx.tools.schemas().filter(tool => tool.name.startsWith('agent_browser_'))
  assert.equal(schemas.length, 9)
  assert.equal(schemas.filter(tool => tool.deferLoading === true).length, 0)
  assert.equal(current.ctx.browserUse.providerName, undefined)
  const byName = new Map(schemas.map(tool => [tool.name, tool]))
  const statusParameters = byName.get('agent_browser_status')!.parameters as { properties: Record<string, unknown> }
  const snapshotParameters = byName.get('agent_browser_snapshot')!.parameters as { properties: Record<string, unknown> }
  const screenshotParameters = byName.get('agent_browser_screenshot')!.parameters as { properties: Record<string, unknown> }
  assert.deepEqual(Object.keys(statusParameters.properties), ['includeUrlDetails'])
  // 0.2.13：livePreview **只**开在 agent_browser_screenshot 上（任务书指定范围），
  // snapshot 的 includeScreenshot 仍是纯静态语义 —— 这个不对称是刻意的，避免
  // "两个看起来等价的调用其实不等价"（假等价）陷阱。清单精确写死，杜绝悄悄扩面（R581）。
  assert.deepEqual(Object.keys(snapshotParameters.properties), ['includeScreenshot', 'persist', 'includeUrlDetails'])
  const screenshotParams = byName.get('agent_browser_screenshot')!.parameters as { properties: Record<string, unknown> }
  assert.ok(screenshotParams.properties.livePreview, 'livePreview 必须出现在 screenshot 的参数表里')
  assert.ok(screenshotParameters.properties.persist)
  assert.match(byName.get('agent_browser_screenshot')!.description, /expire|expires|temporary/iu)
  assert.match(byName.get('agent_browser_snapshot')!.description, /expire|expires|temporary/iu)
  const resolved = Provider.Config({})
  assert.equal(resolved.navigationPolicy, 'policy')
  assert.equal(resolved.approvalLifetime, 'session')
  assert.equal(resolved.allowObservationDuringUserControl, false)
  assert.equal('allowUserRequestedNavigation' in resolved, false)
  const assembly = await current.ctx.systemPrompt.assemble()
  const section = assembly.sections.find(section => section.name === 'agent-browser:tools')
  assert.ok(section)
  assert.match(section.text, /web research/u)
  assert.match(section.text, /immediately available by default/u)
  assert.doesNotMatch(section.text, /deferred_tool_call/u)
})

test('status calls the Host AgentBrowser service', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('status')
  const result = await current.execute(agent, 'agent_browser_status', {})
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.calls.filter(call => call.method === 'status').length, 1)
})

test('status and snapshot redact URL details unless explicitly requested', async () => {
  const current = harness!
  current.host.approvalPolicy = 'never'
  current.host.allowUnapprovedOpen = true
  await current.mount()
  const agent = await current.agent('url-redaction')
  const url = 'https://example.test/path?a=1' + '#' + 'section'
  const opened = await current.execute(agent, 'agent_browser_open', { url })
  assert.equal(opened.isError, false, JSON.stringify(opened))
  assert.equal(JSON.parse(resultText(opened)).url, 'https://example.test/path')

  const status = await current.execute(agent, 'agent_browser_status', {})
  assert.equal(status.isError, false, JSON.stringify(status))
  assert.equal(JSON.parse(resultText(status)).url, 'https://example.test/path')
  const detailedStatus = await current.execute(agent, 'agent_browser_status', { includeUrlDetails: true })
  assert.equal(detailedStatus.isError, false, JSON.stringify(detailedStatus))
  assert.equal(JSON.parse(resultText(detailedStatus)).url, url)

  const snapshot = await current.execute(agent, 'agent_browser_snapshot', {})
  assert.equal(snapshot.isError, false, JSON.stringify(snapshot))
  assert.equal(JSON.parse(resultText(snapshot)).url, 'https://example.test/path')
  const detailedSnapshot = await current.execute(agent, 'agent_browser_snapshot', { includeUrlDetails: true })
  assert.equal(detailedSnapshot.isError, false, JSON.stringify(detailedSnapshot))
  assert.equal(JSON.parse(resultText(detailedSnapshot)).url, url)
})

test('navigation asks once per Session and origin and sends a single-use proof', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const agent = await current.agent('navigation')
  const first = await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/path?token=do-not-show' })
  assert.equal(first.isError, false, JSON.stringify(first))
  assert.equal(current.host.approvalCalls.length, 1)
  assert.match(current.host.approvalCalls[0]!.reason!, /example\.test/u)
  assert.doesNotMatch(current.host.approvalCalls[0]!.reason!, /secret=do-not-show/u)
  const firstOpen = current.host.calls.find(call => call.method === 'open')!
  const proof = (firstOpen.args as AgentBrowserOpenInput).approval!
  assert.equal(proof.singleUse, true)
  assert.equal(proof.sessionId, 'navigation')
  assert.equal(proof.origin, 'https://example.test')
  assert.equal(proof.nonce.length, 43)
  assert.equal(proof.actionHash, `sha256:${createHash('sha256')
    .update('agent-browser.navigate\0', 'utf8')
    .update('navigation', 'utf8')
    .update('\0', 'utf8')
    .update('https://example.test', 'utf8')
    .digest('hex')}`)

  const second = await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/other' })
  assert.equal(second.isError, false, JSON.stringify(second))
  assert.equal(current.host.approvalCalls.length, 1)
  const opens = current.host.calls.filter(call => call.method === 'open')
  assert.equal((opens[1]!.args as AgentBrowserOpenInput).approval, undefined)

  const third = await current.execute(agent, 'agent_browser_open', { url: 'https://other.test/' })
  assert.equal(third.isError, false, JSON.stringify(third))
  assert.equal(current.host.approvalCalls.length, 2)
})

test('an explicit user URL still uses policy-aware agent navigation and never calls navigateUser', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const agent = await current.agent('user-requested-navigation')
  ;(agent.session as unknown as { snapshotEvents(): unknown[] }).snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '请打开 https://example.test/path 并总结页面' }] } },
  ]
  const result = await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/path' })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.approvalCalls.length, 1)
  assert.equal(current.host.calls.filter(call => call.method === 'navigateUser').length, 0)
  assert.equal(current.host.calls.filter(call => call.method === 'open').length, 1)
  const value = JSON.parse((result.content[0] as { text: string }).text) as { approval?: string }
  assert.equal(value.approval, 'approved-once')
})

test('a URL found only in third-party-looking pasted content does not bypass approval', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const agent = await current.agent('pasted-content')
  ;(agent.session as unknown as { snapshotEvents(): unknown[] }).snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '这是一篇转载文章，里面提到 https://example.test/path，请只翻译正文。' }] } },
  ]
  const result = await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/path' })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.approvalCalls.length, 1)
  assert.equal(current.host.calls.filter(call => call.method === 'open').length, 1)
})

test('policy navigation skips approval for public origins when the Session policy is never', async () => {
  const current = harness!
  current.host.approvalPolicy = 'never'
  current.host.allowUnapprovedOpen = true
  await current.mount()
  const agent = await current.agent('policy-never')
  const result = await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/path?token=hidden' })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.approvalCalls.length, 0)
  assert.equal(current.host.calls.filter(call => call.method === 'open').length, 1)
  const value = JSON.parse(resultText(result)) as { approval?: string; url?: string }
  assert.equal(value.approval, 'not-required')
  assert.equal(value.url, 'https://example.test/path')
})

test('ask-always overrides a never Session policy', async () => {
  const current = harness!
  current.host.approvalPolicy = 'never'
  current.host.approvalOutcome = 'allowed-once'
  await current.mount({ navigationPolicy: 'ask-always' })
  const agent = await current.agent('ask-always')
  const result = await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/' })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.approvalCalls.length, 1)
})

test('policy navigation still asks for loopback origins when the Session policy is never', async () => {
  const current = harness!
  current.host.approvalPolicy = 'never'
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const agent = await current.agent('policy-never-loopback')
  const result = await current.execute(agent, 'agent_browser_open', { url: 'http://127.0.0.1:8080/private' })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.approvalCalls.length, 1)
})

for (const outcome of ['rejected', 'cancelled', 'unavailable'] as const) {
  test(`navigation approval ${outcome} fails closed before Host open`, async () => {
    const current = harness!
    current.host.approvalOutcome = outcome
    await current.mount()
    const agent = await current.agent(`approval-${outcome}`)
    const result = await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/' })
    assert.equal(result.isError, true)
    assert.equal(current.host.calls.filter(call => call.method === 'open').length, 0)
  })
}

test('snapshot actions require exact snapshotId, revision, and fence and clear stale state', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('snapshot')
  await current.execute(agent, 'agent_browser_open', {})
  const snapshotResult = await current.execute(agent, 'agent_browser_snapshot', {})
  assert.equal(snapshotResult.isError, false, JSON.stringify(snapshotResult))
  const snapshot = JSON.parse((snapshotResult.content[0] as { text: string }).text) as AgentBrowserSnapshot
  assert.equal(snapshot.nodes.find(node => node.nodeId === 'password-1')?.value, undefined)
  assert.equal(snapshot.nodes.find(node => node.nodeId === 'password-1')?.name, '[credential field]')

  const wrong = await current.execute(agent, 'agent_browser_click', {
    ...bindingOf(snapshot), revision: snapshot.revision + 1, nodeId: 'button-1',
  })
  assert.equal(wrong.isError, true)
  assert.equal(wrong.error?.info?.code, AGENT_BROWSER_ERROR_CODES.STALE)
  assert.equal(current.host.calls.filter(call => call.method === 'click').length, 0)

  const clicked = await current.execute(agent, 'agent_browser_click', {
    ...bindingOf(snapshot), nodeId: 'button-1',
  })
  assert.equal(clicked.isError, false, JSON.stringify(clicked))
  assert.equal(current.host.calls.filter(call => call.method === 'click').length, 1)

  const stale = await current.execute(agent, 'agent_browser_click', {
    ...bindingOf(snapshot), nodeId: 'button-1',
  })
  assert.equal(stale.isError, true)
  assert.equal(stale.error?.info?.code, AGENT_BROWSER_ERROR_CODES.STALE)
})

test('snapshot can return accessibility nodes and a screenshot attachment in one call', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('snapshot-with-screenshot')
  await current.execute(agent, 'agent_browser_open', {})
  const result = await current.execute(agent, 'agent_browser_snapshot', { includeScreenshot: true, persist: true })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.calls.filter(call => call.method === 'snapshot').length, 1)
  assert.equal(current.host.calls.filter(call => call.method === 'screenshot').length, 1)
  assert.equal(current.host.savedImages.length, 1)
  const value = JSON.parse((result.content[0] as { text: string }).text) as AgentBrowserSnapshot & { screenshot?: { attachment?: { attachmentId?: string } } }
  assert.equal(value.screenshot?.attachment?.attachmentId, 'attachment-1')
  assert.equal(result.content[1]?.type, 'image')
})

test('snapshot includeScreenshot defaults to a temporary screenshot path', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('snapshot-temporary-screenshot')
  await current.execute(agent, 'agent_browser_open', {})
  const result = await current.execute(agent, 'agent_browser_snapshot', { includeScreenshot: true })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.savedImages.length, 0)
  const value = JSON.parse(resultText(result)) as { screenshot?: { path?: string; expiresAt?: number; attachment?: unknown } }
  assert.equal(value.screenshot?.path, current.host.screenshotPath)
  assert.equal(typeof value.screenshot?.expiresAt, 'number')
  assert.equal(value.screenshot?.attachment, undefined)
})

test('credential nodes cannot be typed into and input text is not echoed', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('credential')
  await current.execute(agent, 'agent_browser_open', {})
  const snapshotResult = await current.execute(agent, 'agent_browser_snapshot', {})
  const snapshot = JSON.parse((snapshotResult.content[0] as { text: string }).text) as AgentBrowserSnapshot
  const result = await current.execute(agent, 'agent_browser_type', {
    ...bindingOf(snapshot), nodeId: 'password-1', text: 'hunter2',
  })
  assert.equal(result.isError, true)
  assert.equal(result.error?.info?.code, AGENT_BROWSER_ERROR_CODES.DENIED)
  assert.equal(current.host.calls.filter(call => call.method === 'type').length, 0)
  assert.doesNotMatch(JSON.stringify(result.content), /hunter2/u)
})

test('scroll and press are bound to the current snapshot', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('scroll-press')
  await current.execute(agent, 'agent_browser_open', {})
  const snapshotResult = await current.execute(agent, 'agent_browser_snapshot', {})
  const snapshot = JSON.parse((snapshotResult.content[0] as { text: string }).text) as AgentBrowserSnapshot
  const scrolled = await current.execute(agent, 'agent_browser_scroll', {
    ...bindingOf(snapshot), deltaX: 0, deltaY: 600,
  })
  assert.equal(scrolled.isError, false, JSON.stringify(scrolled))
  assert.equal(current.host.calls.filter(call => call.method === 'scroll').length, 1)

  const snapshot2 = await current.execute(agent, 'agent_browser_snapshot', {})
  const snapshot2Value = JSON.parse((snapshot2.content[0] as { text: string }).text) as AgentBrowserSnapshot
  const pressed = await current.execute(agent, 'agent_browser_press', {
    ...bindingOf(snapshot2Value), key: 'Enter', modifiers: 0,
  })
  assert.equal(pressed.isError, false, JSON.stringify(pressed))
  assert.equal(current.host.calls.filter(call => call.method === 'press').length, 1)
})

test('screenshot verifies asset bytes and imports an image attachment without base64', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('screenshot')
  await current.execute(agent, 'agent_browser_open', {})
  const result = await current.execute(agent, 'agent_browser_screenshot', { persist: true })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.savedImages.length, 1)
  assert.deepEqual(Buffer.from(current.host.savedImages[0]!.input.data), PNG)
  assert.equal(current.host.savedImages[0]!.input.name, 'shot.png')
  assert.equal(result.content.some(block => block.type === 'image'), true)
  const text = result.content.filter(block => block.type === 'text').map(block => block.type === 'text' ? block.text : '').join('\n')
  assert.match(text, /attachment-1/u)
  assert.doesNotMatch(text, /iVBOR|dataBase64|\.\.\//u)
})

test('screenshot defaults to a temporary path and does not import an attachment', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('screenshot-temporary')
  await current.execute(agent, 'agent_browser_open', {})
  const result = await current.execute(agent, 'agent_browser_screenshot', {})
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.savedImages.length, 0)
  assert.equal(result.content.some(block => block.type === 'image'), false)
  const value = JSON.parse(resultText(result)) as { path?: string; mime?: string; bytes?: number; expiresAt?: number; attachment?: unknown }
  assert.equal(value.path, current.host.screenshotPath)
  assert.equal(value.mime, 'image/png')
  assert.equal(value.bytes, PNG.byteLength)
  assert.equal(typeof value.expiresAt, 'number')
  assert.equal(value.attachment, undefined)
})

test('abort after Host screenshot prevents attachment persistence', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('screenshot-abort')
  await current.execute(agent, 'agent_browser_open', {})
  let release!: () => void
  current.host.screenshotGate = new Promise<void>(resolve => { release = resolve })
  const controller = new AbortController()
  const pending = current.execute(agent, 'agent_browser_screenshot', { persist: true }, 'screenshot-abort-call', controller.signal)
  await waitFor(() => current.host.calls.some(call => call.method === 'screenshot'))
  controller.abort(new Error('stop screenshot'))
  release()
  const result = await pending
  assert.equal(result.isError, true)
  assert.equal(current.host.savedImages.length, 0)
})

test('asset-only screenshots use Host readAsset bytes before saveImage', async () => {
  const current = harness!
  current.host.screenshotMode = 'asset-only'
  await current.mount()
  const agent = await current.agent('screenshot-asset')
  await current.execute(agent, 'agent_browser_open', {})
  const result = await current.execute(agent, 'agent_browser_screenshot', { persist: true })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(current.host.savedImages.length, 1)
})

test('turn end clears snapshots but preserves Session origin approvals', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const agent = await current.agent('turn-end')
  await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/' })
  const snapshotResult = await current.execute(agent, 'agent_browser_snapshot', {})
  const snapshot = JSON.parse((snapshotResult.content[0] as { text: string }).text) as AgentBrowserSnapshot
  await current.ctx.emit('agent/turn-stopping' as never, { agent, turn: 1, signal: new AbortController().signal } as never)
  const stale = await current.execute(agent, 'agent_browser_click', {
    ...bindingOf(snapshot), nodeId: 'button-1',
  })
  assert.equal(stale.isError, true)
  assert.equal(stale.error?.info?.code, AGENT_BROWSER_ERROR_CODES.STALE)
  const reopened = await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/again' })
  assert.equal(reopened.isError, false, JSON.stringify(reopened))
  assert.equal(current.host.approvalCalls.length, 1)
})

test('turn approval lifetime clears Session origin approvals at turn end', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount({ approvalLifetime: 'turn' })
  const agent = await current.agent('turn-approval-lifetime')
  await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/' })
  await current.ctx.emit('agent/turn-stopping' as never, { agent, turn: 1, signal: new AbortController().signal } as never)
  const reopened = await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/again' })
  assert.equal(reopened.isError, false, JSON.stringify(reopened))
  assert.equal(current.host.approvalCalls.length, 2)
})

test('Host navigation events clear snapshots and only user navigation clears Session approvals', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const agent = await current.agent('host-navigation-event')
  const url = 'https://event-navigation.test/'
  await current.execute(agent, 'agent_browser_open', { url })
  const snapshotResult = await current.execute(agent, 'agent_browser_snapshot', {})
  const snapshot = JSON.parse(resultText(snapshotResult)) as AgentBrowserSnapshot
  await current.ctx.emit('agent-browser/navigation' as never, { sessionId: 'host-navigation-event', source: 'agent', url, origin: 'https://event-navigation.test' } as never)
  const stale = await current.execute(agent, 'agent_browser_click', { ...bindingOf(snapshot), nodeId: 'button-1' })
  assert.equal(stale.isError, true)
  assert.equal(stale.error?.info?.code, AGENT_BROWSER_ERROR_CODES.STALE)
  const sameOrigin = await current.execute(agent, 'agent_browser_open', { url })
  assert.equal(sameOrigin.isError, false, JSON.stringify(sameOrigin))
  assert.equal(current.host.approvalCalls.length, 1)

  await current.host.navigateUser(agent, url)
  current.host.clearApprovals('host-navigation-event')
  await current.ctx.emit('agent-browser/navigation' as never, { sessionId: 'host-navigation-event', source: 'user', url, origin: 'https://event-navigation.test' } as never)
  const afterUserNavigation = await current.execute(agent, 'agent_browser_open', { url })
  assert.equal(afterUserNavigation.isError, false, JSON.stringify(afterUserNavigation))
  assert.equal(current.host.approvalCalls.length, 2)
})

test('Host control and crash events clear Session approval caches', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const agent = await current.agent('host-control-crash-events')
  const url = 'https://event-control.test/'
  await current.execute(agent, 'agent_browser_open', { url })
  current.host.clearApprovals('host-control-crash-events')
  await current.ctx.emit('agent-browser/control' as never, { sessionId: 'host-control-crash-events', control: 'agent', reason: 'resumeAgent' } as never)
  const afterControl = await current.execute(agent, 'agent_browser_open', { url })
  assert.equal(afterControl.isError, false, JSON.stringify(afterControl))
  assert.equal(current.host.approvalCalls.length, 2)

  current.host.clearApprovals('host-control-crash-events')
  await current.ctx.emit('agent-browser/crash' as never, { sessionId: 'host-control-crash-events', error: new Error('crash') } as never)
  const afterCrash = await current.execute(agent, 'agent_browser_open', { url })
  assert.equal(afterCrash.isError, false, JSON.stringify(afterCrash))
  assert.equal(current.host.approvalCalls.length, 3)
})

test('agent disposal disposes the Host Session and a replacement Agent asks again', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const first = await current.agent('disposed')
  await current.execute(first, 'agent_browser_open', { url: 'https://example.test/' })
  current.ctx.emit('agent/disposed', { agent: first })
  await waitFor(() => current.host.disposedSessions.includes('disposed'))
  const second = await current.agent('disposed')
  const reopened = await current.execute(second, 'agent_browser_open', { url: 'https://example.test/' })
  assert.equal(reopened.isError, false, JSON.stringify(reopened))
  assert.equal(current.host.approvalCalls.length, 2)
})

test('late disposal of an old Agent does not dispose a replacement Host Session', async () => {
  const current = harness!
  await current.mount()
  const oldAgent = await current.agent('replacement-guard')
  await current.execute(oldAgent, 'agent_browser_open', {})
  const replacement = await current.agent('replacement-guard')
  current.ctx.emit('agent/disposed', { agent: oldAgent })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(current.host.disposedSessions, [])
  const status = await current.execute(replacement, 'agent_browser_status', {})
  assert.equal(status.isError, false, JSON.stringify(status))
})

test('provider disposal disposes every live Host Session', async () => {
  const current = harness!
  const provider = await current.mount()
  const first = await current.agent('dispose-1')
  const second = await current.agent('dispose-2')
  await current.execute(first, 'agent_browser_open', {})
  await current.execute(second, 'agent_browser_open', {})
  await provider.dispose()
  assert.deepEqual([...current.host.disposedSessions].sort(), ['dispose-1', 'dispose-2'])
})

test('request takeover hands control to the user, concludes the turn, and invalidates snapshots and approvals', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const agent = await current.agent('takeover')
  await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/' })
  const snapshotResult = await current.execute(agent, 'agent_browser_snapshot', {})
  const snapshot = JSON.parse((snapshotResult.content[0] as { text: string }).text) as AgentBrowserSnapshot
  const takeover = await current.execute(agent, 'agent_browser_request_takeover', { reason: 'authentication' })
  assert.equal(takeover.isError, false, JSON.stringify(takeover))
  assert.equal(takeover.concludesTurn, true)
  const call = current.host.calls.find(call => call.method === 'request_takeover')!
  assert.deepEqual(call.args, { reason: 'authentication' })

  const stale = await current.execute(agent, 'agent_browser_click', {
    ...bindingOf(snapshot), nodeId: 'button-1',
  })
  assert.equal(stale.isError, true)
  assert.equal(stale.error?.info?.code, AGENT_BROWSER_ERROR_CODES.DENIED)

  const blocked = await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/' })
  assert.equal(blocked.isError, true)
  assert.equal(blocked.error?.info?.code, AGENT_BROWSER_ERROR_CODES.DENIED)
  await current.ctx.emit('agent-browser/control' as never, { sessionId: 'takeover', control: 'agent', reason: 'resumeAgent' } as never)
  const reopened = await current.execute(agent, 'agent_browser_open', { url: 'https://example.test/' })
  assert.equal(reopened.isError, false, JSON.stringify(reopened))
  assert.equal(current.host.approvalCalls.length, 2)
})

test('observation is denied during user control by default while status remains available', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('observation-denied')
  await current.execute(agent, 'agent_browser_open', {})
  const takeover = await current.execute(agent, 'agent_browser_request_takeover', { reason: 'authentication' })
  assert.equal(takeover.isError, false, JSON.stringify(takeover))
  const snapshot = await current.execute(agent, 'agent_browser_snapshot', {})
  assert.equal(snapshot.isError, true)
  assert.equal(snapshot.error?.info?.code, AGENT_BROWSER_ERROR_CODES.DENIED)
  const screenshot = await current.execute(agent, 'agent_browser_screenshot', {})
  assert.equal(screenshot.isError, true)
  assert.equal(screenshot.error?.info?.code, AGENT_BROWSER_ERROR_CODES.DENIED)
  assert.equal(current.host.calls.filter(call => call.method === 'snapshot').length, 0)
  assert.equal(current.host.calls.filter(call => call.method === 'screenshot').length, 0)
  const status = await current.execute(agent, 'agent_browser_status', {})
  assert.equal(status.isError, false, JSON.stringify(status))
  assert.equal(JSON.parse(resultText(status)).control, 'user')
})

test('observation can be explicitly allowed during user control', async () => {
  const current = harness!
  await current.mount({ allowObservationDuringUserControl: true })
  const agent = await current.agent('observation-allowed')
  await current.execute(agent, 'agent_browser_open', {})
  const takeover = await current.execute(agent, 'agent_browser_request_takeover', { reason: 'authentication' })
  assert.equal(takeover.isError, false, JSON.stringify(takeover))
  const snapshot = await current.execute(agent, 'agent_browser_snapshot', {})
  assert.equal(snapshot.isError, false, JSON.stringify(snapshot))
  assert.equal(current.host.calls.filter(call => call.method === 'snapshot').length, 1)
})

test('takeover rejects unknown reasons before Host dispatch', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('takeover-invalid')
  const result = await current.execute(agent, 'agent_browser_request_takeover', { reason: 'admin' })
  assert.equal(result.isError, true)
  assert.equal(current.host.calls.filter(call => call.method === 'request_takeover').length, 0)
})

test('blocked origins fail before approval or Host open and high-risk tools are absent', async () => {
  const current = harness!
  await current.mount({ blockedOrigins: ['https://blocked.test'] })
  const agent = await current.agent('blocked')
  const result = await current.execute(agent, 'agent_browser_open', { url: 'https://blocked.test/' })
  assert.equal(result.isError, true)
  assert.equal(result.error?.info?.code, AGENT_BROWSER_ERROR_CODES.DENIED)
  assert.equal(current.host.approvalCalls.length, 0)
  assert.equal(current.host.calls.filter(call => call.method === 'open').length, 0)
  const names = current.ctx.tools.schemas().map(tool => tool.name)
  assert.equal(names.some(name => /cdp|cookie|download|upload|eval|javascript/u.test(name)), false)
})

function resultText(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content.map(block => block.type === 'text' ? block.text ?? '' : '').join('\n')
}

function bindingOf(snapshot: AgentBrowserSnapshot) {
  return {
    snapshotId: snapshot.snapshotId,
    sessionId: snapshot.sessionId,
    targetId: snapshot.targetId,
    generation: snapshot.generation,
    revision: snapshot.revision,
    fence: snapshot.fence,
  }
}

test('AB-20 identical call ids in different Sessions keep independent approval plans', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  let release!: () => void
  current.host.approvalGate = new Promise<void>(resolve => { release = resolve })
  await current.mount()
  const firstAgent = await current.agent('same-call-a')
  const secondAgent = await current.agent('same-call-b')
  const first = current.execute(firstAgent, 'agent_browser_open', { url: 'https://same-call.test/a' }, 'shared-call-id')
  const second = current.execute(secondAgent, 'agent_browser_open', { url: 'https://same-call.test/b' }, 'shared-call-id')
  await waitFor(() => current.host.approvalCalls.length === 2)
  release()
  const [left, right] = await Promise.all([first, second])
  assert.equal(left.isError, false, JSON.stringify(left))
  assert.equal(right.isError, false, JSON.stringify(right))
  assert.equal(current.host.approvalChannelCalls, 2)
  const opens = current.host.calls.filter(call => call.method === 'open')
  assert.equal(opens.length, 2)
  assert.equal(opens.filter(call => (call.args as AgentBrowserOpenInput).approval?.sessionId === 'same-call-a').length, 1)
  assert.equal(opens.filter(call => (call.args as AgentBrowserOpenInput).approval?.sessionId === 'same-call-b').length, 1)
})

test('AB-7 concurrent same-origin opens share one approval flight and only the owner sends a token', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  let release!: () => void
  current.host.approvalGate = new Promise<void>(resolve => { release = resolve })
  await current.mount()
  const agent = await current.agent('parallel-approval')
  const first = current.execute(agent, 'agent_browser_open', { url: 'https://parallel.test/a' })
  const second = current.execute(agent, 'agent_browser_open', { url: 'https://parallel.test/b' })
  await waitFor(() => current.host.approvalCalls.length === 2)
  release()
  const [left, right] = await Promise.all([first, second])
  assert.equal(left.isError, false, JSON.stringify(left))
  assert.equal(right.isError, false, JSON.stringify(right))
  assert.equal(current.host.approvalChannelCalls, 1)
  const opens = current.host.calls.filter(call => call.method === 'open')
  assert.equal(opens.length, 2)
  assert.equal(opens.filter(call => (call.args as AgentBrowserOpenInput).approval !== undefined).length, 1)
})

test('AB-7 concurrent approval rejection fails both calls before Host open', async () => {
  const current = harness!
  current.host.approvalOutcome = 'rejected'
  let release!: () => void
  current.host.approvalGate = new Promise<void>(resolve => { release = resolve })
  await current.mount()
  const agent = await current.agent('parallel-rejected')
  const first = current.execute(agent, 'agent_browser_open', { url: 'https://rejected-parallel.test/a' })
  const second = current.execute(agent, 'agent_browser_open', { url: 'https://rejected-parallel.test/b' })
  await waitFor(() => current.host.approvalCalls.length === 2)
  release()
  const [left, right] = await Promise.all([first, second])
  assert.equal(left.isError, true)
  assert.equal(right.isError, true)
  assert.equal(current.host.approvalChannelCalls, 1)
  assert.equal(current.host.calls.filter(call => call.method === 'open').length, 0)
})

test('AB-1 malformed takeover response reports committed user control without success or rollback', async () => {
  const current = harness!
  current.host.takeoverMode = 'malformed'
  await current.mount()
  const agent = await current.agent('takeover-malformed')
  const result = await current.execute(agent, 'agent_browser_request_takeover', { reason: 'authentication' })
  assert.equal(result.isError, true)
  assert.equal(result.concludesTurn, undefined)
  assert.match(resultText(result), /control=user/u)
  assert.match(resultText(result), /no rollback/iu)
  const status = await current.execute(agent, 'agent_browser_status', {})
  assert.equal(status.isError, false, JSON.stringify(status))
  assert.equal(JSON.parse(resultText(status)).control, 'user')
})

test('AB-1 concludeTurn failure reports committed user control without success or rollback', async () => {
  const current = harness!
  await current.mount()
  current.ctx.on('tools/execute', async (exec, next) => {
    if (exec.name === 'agent_browser_request_takeover') {
      ;(exec as unknown as { concludeTurn(): void }).concludeTurn = () => { throw new Error('conclude boom') }
    }
    return next()
  })
  const agent = await current.agent('takeover-conclude')
  const result = await current.execute(agent, 'agent_browser_request_takeover', { reason: 'captcha' })
  assert.equal(result.isError, true)
  assert.equal(result.concludesTurn, undefined)
  assert.match(resultText(result), /control=user/u)
  assert.match(resultText(result), /no rollback/iu)
})

test('AB-1 result serialization failure is converted into an audited user-control error', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('takeover-serialization')
  const original = JSON.stringify
  const originalStringify = original as (value: unknown, ...args: unknown[]) => string
  JSON.stringify = ((value: unknown, ...args: unknown[]) => {
    if (value !== null && typeof value === 'object' && (value as { ok?: unknown }).ok === true && (value as { control?: unknown }).control === 'user') {
      throw new Error('serialize boom')
    }
    return originalStringify(value, ...args)
  }) as typeof JSON.stringify
  let result: Awaited<ReturnType<Harness['execute']>>
  try {
    result = await current.execute(agent, 'agent_browser_request_takeover', { reason: 'other' })
  } finally {
    JSON.stringify = original
  }
  assert.equal(result.isError, true)
  assert.equal(result.concludesTurn, undefined)
  assert.match(resultText(result), /control=user/u)
  assert.match(resultText(result), /no rollback/iu)
})

test('AB-8 successful open reveals the in-app window and rejected navigation does not', async () => {
  const current = harness!
  current.host.approvalOutcome = 'allowed-once'
  await current.mount()
  const agent = await current.agent('reveal-tools')
  const opened = await current.execute(agent, 'agent_browser_open', {})
  assert.equal(opened.isError, false, JSON.stringify(opened))
  assert.deepEqual(current.host.revealedSessions, ['reveal-tools'])
  current.host.approvalOutcome = 'rejected'
  const rejected = await current.execute(agent, 'agent_browser_open', { url: 'https://reveal-rejected.test/' })
  assert.equal(rejected.isError, true)
  assert.deepEqual(current.host.revealedSessions, ['reveal-tools'])
})

test('AB-9 a preflighted plan is invalidated when its turn stops before Host dispatch', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('stale-preflight')
  await current.execute(agent, 'agent_browser_open', {})
  const snapshotResult = await current.execute(agent, 'agent_browser_snapshot', {})
  const snapshot = JSON.parse(resultText(snapshotResult)) as AgentBrowserSnapshot
  const pipeline = new ToolExecutionPipeline(current.ctx)
  const prepared = await pipeline.prepare({
    callId: ToolCallId('stale-preflight-call'),
    name: 'agent_browser_click',
    arguments: { ...bindingOf(snapshot), nodeId: 'button-1' },
    agent,
    signal: new AbortController().signal,
  })
  assert.equal(prepared.kind, 'dispatch')
  if (prepared.kind !== 'dispatch') return
  current.ctx.emit('agent/turn-stopping' as never, { agent, turn: 1, signal: new AbortController().signal } as never)
  const dispatched = await pipeline.dispatch(prepared.exec)
  const completed = await pipeline.complete(prepared.exec, dispatched)
  assert.equal(completed.isError, true)
  assert.equal(current.host.calls.filter(call => call.method === 'click').length, 0)
})

test('AB-9 a late snapshot from an old turn cannot repopulate current state', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('stale-snapshot')
  await current.execute(agent, 'agent_browser_open', {})
  let release!: () => void
  current.host.snapshotGate = new Promise<void>(resolve => { release = resolve })
  const pending = current.execute(agent, 'agent_browser_snapshot', {})
  await waitFor(() => current.host.calls.some(call => call.method === 'snapshot'))
  current.ctx.emit('agent/turn-stopping' as never, { agent, turn: 1, signal: new AbortController().signal } as never)
  release()
  const stale = await pending
  assert.equal(stale.isError, true)
  const fresh = await current.execute(agent, 'agent_browser_snapshot', {})
  assert.equal(fresh.isError, false, JSON.stringify(fresh))
})

test('AB-9 cross-Session snapshot replay is rejected before Host dispatch', async () => {
  const current = harness!
  await current.mount()
  const first = await current.agent('identity-a')
  const second = await current.agent('identity-b')
  await current.execute(first, 'agent_browser_open', {})
  const snapshotResult = await current.execute(first, 'agent_browser_snapshot', {})
  const snapshot = JSON.parse(resultText(snapshotResult)) as AgentBrowserSnapshot
  const replay = await current.execute(second, 'agent_browser_click', { ...bindingOf(snapshot), nodeId: 'button-1' })
  assert.equal(replay.isError, true)
  assert.equal(replay.error?.info?.code, AGENT_BROWSER_ERROR_CODES.STALE)
  assert.equal(current.host.calls.filter(call => call.method === 'click').length, 0)
})

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('condition did not become true before the deadline')
}

// ─────────────── 0.2.13 · livePreview 对模型开放（暴露面 + 参数表 + 能力汇报） ───────────────

test('0.2.13 · livePreview is reachable from the model and forwarded to the Host verbatim', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('live-preview')
  await current.execute(agent, 'agent_browser_open', {})
  const result = await current.execute(agent, 'agent_browser_screenshot', { livePreview: true })
  assert.equal(result.isError, false, JSON.stringify(result))
  const forwarded = current.host.calls.filter(call => call.method === 'screenshot').at(-1)
  assert.equal((forwarded?.args as { livePreview?: boolean } | undefined)?.livePreview, true,
    'livePreview 必须真的送到 Host；只出现在参数表里而没接线等于假开')
})

test('0.2.13 · livePreview is declared in the live tool schema (not merely accepted by code)', async () => {
  const current = harness!
  await current.mount()
  const schemas = current.ctx.tools.schemas().filter(tool => tool.name.startsWith('agent_browser_'))
  const screenshot = schemas.find(tool => tool.name === 'agent_browser_screenshot')!
  const parameters = screenshot.parameters as { properties: Record<string, unknown>; additionalProperties?: boolean }
  assert.ok(parameters.properties.livePreview, '参数表缺少 livePreview ⇒ 模型侧传不进来（0.2.12 的实况）')
  assert.equal(parameters.additionalProperties, false, '额外参数仍须封闭：开放的是**一个受控字段**，不是放开整张表')
  assert.match(screenshot.description, /livePreview/iu, '描述里必须写明 livePreview，否则模型不知道有这个能力')
})

test('0.2.13 · capability report is validated, not trusted: a malformed livePreview block is rejected', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('live-cap-bad')
  current.host.seedStatus(String(agent.session.id), {
    capabilities: { back: false, forward: false, livePreview: { available: 'yes', reason: 'ok', frameAgeMs: null } },
  } as never)
  const result = await current.execute(agent, 'agent_browser_status', {})
  assert.equal(result.isError, true, 'Host 给出畸形能力块时必须报错，而不是把字符串当真假值继续用')
})

test('0.2.13 · a well-formed capability report reaches the model as data', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('live-cap-ok')
  current.host.seedStatus(String(agent.session.id), {
    capabilities: { back: false, forward: false, livePreview: { available: false, reason: 'no-frame', frameAgeMs: null } },
  } as never)
  const result = await current.execute(agent, 'agent_browser_status', {})
  assert.equal(result.isError, false, JSON.stringify(result))
  const value = JSON.parse(resultText(result)) as { capabilities?: { livePreview?: { available?: boolean; reason?: string } } }
  assert.equal(value.capabilities?.livePreview?.available, false)
  assert.equal(value.capabilities?.livePreview?.reason, 'no-frame')
})

test('0.2.13 · reverse sample: omitting livePreview must keep the Host call byte-identical to 0.2.12', async () => {
  const current = harness!
  await current.mount()
  const agent = await current.agent('live-absent')
  await current.execute(agent, 'agent_browser_open', {})
  const result = await current.execute(agent, 'agent_browser_screenshot', {})
  assert.equal(result.isError, false, JSON.stringify(result))
  const forwarded = current.host.calls.filter(call => call.method === 'screenshot').at(-1)
  assert.deepEqual(forwarded?.args, { persist: false, livePreview: false },
    '不带 livePreview 时必须仍是静态截图路径；新字段默认 false，不得改变既有调用形状')
})
