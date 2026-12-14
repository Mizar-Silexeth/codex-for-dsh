import { EventEmitter } from 'node:events'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AssetStore } from './assets.js'
import { ChromiumProcess } from './chromium.js'
import { ERROR_CODES, HostError, asHostError, fail, throwIfAborted } from './errors.js'
import { InputQueue, inputEventCommands, keyEventCommands, pointFromBoxModel, textEventCommands, wheelEventCommands } from './input.js'
import { EgressProxy, isMetadataHostname } from './network-proxy.js'
import { installWebRtcGuard } from './webrtc-guard.js'
import {
  DEFAULT_CAPABILITIES,
  FRAME_ACK_TIMEOUT_MS,
  MAX_SCREENCAST_FRAME_BYTES,
  MAX_SNAPSHOT_NODES,
  MAX_TEXT_INPUT_CHARS,
  NAVIGATION_TIMEOUT_MS,
  errorMessage,
  frameMessage,
  isPrivateAddress,
  isPrivateNetworkUrl,
  originOf,
  parseClientMessage,
  DIFFERENCE_BYTE_GATE,
  DIFFERENCE_GATE_MODES,
  redactUrl,
  revealMessage,
  shouldTakeUserControl,
  statusMessage,
  validateApprovalToken,
  validateNavigationUrl,
} from './protocol.js'
import { assertNoVisibleCredentials, captureSnapshot, requireSnapshot, requireSnapshotNode } from './snapshot.js'

const TARGET_FILTER = [
  { type: 'page', exclude: false },
  { type: 'iframe', exclude: false },
  { type: 'worker', exclude: false },
  { type: 'service_worker', exclude: false },
]

const execFileAsync = promisify(execFile)

// 0.2.13 · live 预览等待第一帧的轮询粒度（毫秒）。20ms = 50Hz 轮询上限内的廉价档位：
// 比一帧（60fps≈16.7ms）略粗，既不空转也不至于让"等 250ms"变成"多等 5 个 tick"。
const LIVE_FRAME_POLL_MS = 20

function emptyStatus(sessionId) {
  return {
    sessionId,
    url: 'about:blank',
    title: '',
    origin: 'about:blank',
    ready: false,
    fence: 0,
    revision: 0,
    control: 'agent',
    generation: 0,
    targetId: null,
    approvedOrigins: [],
    capabilities: { ...DEFAULT_CAPABILITIES },
  }
}

function publicStatus(status, { includeUrlDetails = false } = {}) {
  return {
    ...status,
    url: includeUrlDetails ? status.url : redactUrl(status.url),
    approvedOrigins: Array.isArray(status.approvedOrigins) ? [...status.approvedOrigins] : [],
    capabilities: { ...DEFAULT_CAPABILITIES, ...(status.capabilities ?? {}) },
  }
}

function isAbortSignal(value) {
  return Boolean(value && typeof value === 'object' && 'aborted' in value && typeof value.addEventListener === 'function')
}

function observationArgs(signal, options) {
  if (isAbortSignal(signal)) return { signal, options: options ?? {} }
  return { signal: undefined, options: signal ?? options ?? {} }
}

function parseFirewallJson(result, label) {
  let report
  try {
    report = JSON.parse(String(result?.stdout ?? ''))
  } catch (error) {
    throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, `${label} returned invalid JSON`, { cause: error })
  }
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, `${label} returned a non-object report`)
  }
  return report
}

function assertClearGidReport(result, gid) {
  const report = parseFirewallJson(result, 'gidcheck --gid')
  if (report.ok !== true
    || report.expected_gid !== gid
    || !Array.isArray(report.processes)
    || report.processes.length !== 0
    || report.unverifiable_pids !== 0) {
    throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, 'gidcheck --gid did not prove the slot gid is clear', {
      expectedGid: gid,
      report,
    })
  }
}

function assertProcessTreeGidReport(result, rootPid, gid) {
  const report = parseFirewallJson(result, 'gidcheck process-tree check')
  if (report.ok !== true
    || report.root_pid !== rootPid
    || report.expected_gid !== gid
    || !Array.isArray(report.processes)
    || report.processes.length === 0
    || (report.unverifiable_pids !== undefined && report.unverifiable_pids !== 0)) {
    throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, 'gidcheck did not return a valid process-tree verdict', {
      rootPid,
      expectedGid: gid,
      report,
    })
  }
  if (!report.processes.some(entry => entry?.pid === rootPid)) {
    throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, 'gidcheck process-tree report omitted the Chromium root PID')
  }
  for (const entry of report.processes) {
    if (!entry || typeof entry !== 'object' || !Number.isSafeInteger(entry.pid) || entry.pid <= 1) {
      throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, 'gidcheck process-tree report contains an invalid process entry')
    }
    const gidFields = ['gid', 'rgid', 'svgid']
    if (gidFields.some(field => !Object.hasOwn(entry, field) || entry[field] !== gid)) {
      throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, 'gidcheck process-tree report contains a non-slot gid', {
        pid: entry.pid,
        expectedGid: gid,
      })
    }
  }
}

function finiteNumber(value, name, min = -100_000, max = 100_000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    fail(ERROR_CODES.INVALID_ARGUMENT, `${name} must be a finite number in [${min}, ${max}]`)
  }
  return value
}

function optionalSnapshotArgs(args) {
  if (args === undefined) return {}
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'Expected an argument object')
  }
  return args
}

async function withAbort(promise, signal) {
  throwIfAborted(signal)
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new HostError(ERROR_CODES.CANCELLED, 'Operation cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function browserCdp(browser) {
  return browser?.cdp ?? browser
}

/** live 帧的"新鲜"判据：代次一致 + 有字节 + 帧龄在界内。抽成单一尺，避免三处各写一遍判据。 */
function isLiveFrameFresh(live, session, maxAgeMs) {
  return Boolean(
    live
    && live.generation === session.generation
    && typeof live.data === 'string'
    && live.data.length > 0
    && Date.now() - live.at <= maxAgeMs,
  )
}

/**
 * 一次等待结算事件的**归属三态**（R6 / 上游等待账本的 `trigger_target` 的判据搬运）。
 *
 * `target`  = 这次事件确实是这笔等待在等的那个文档；
 * `other`   = 明确属于别的导航/别的文档 ⇒ 不得拿它结清这笔等待；
 * `unknown` = 判不出来。**保留旧件的放宽结算**，交付里如实标 unknown。
 *
 * 判序（先硬后软，与 参照件 的 `?:` 链同构）：
 *   ① 帧/loader 期望：调用方显式声明了就**只认**相符的事件（这是最硬的一条，能防
 *      "同一次导航里子资源 load 冒充主文档 load"）；
 *   ② epoch：两笔的 epoch 都判得出来且不同 ⇒ `other`；相同 ⇒ `target`；
 *   ③ 都没有 ⇒ `unknown`（不假报错配、也不假装没问题）。
 */
function waitTerminalTarget(waiter, attribution, eventEpoch, hasEventIdentity = false) {
  const expectedFrame = waiter.waiterFrame ?? null
  const expectedLoader = waiter.waiterLoaderId ?? null
  // 帧/loader 期望只在**真实事件**上生效；导航收尾（无事件身份）不拿期望值去否决，
  // 否则"这次导航结束了、把自己的等待收口"会被错判成"别的文档的事件"而永久漏结。
  if (hasEventIdentity && (expectedFrame !== null || expectedLoader !== null)) {
    const frameOk = expectedFrame === null || attribution.frame === expectedFrame
    const loaderOk = expectedLoader === null
      || attribution.loaderId === expectedLoader
      // 有些事件不带 loaderId：拿不到就不据此判否，
      // 否则会把"证据缺失"错判成"证据相反"——那正是三态存在的理由。
      || attribution.loaderId === undefined
      || attribution.loaderId === null
    return frameOk && loaderOk ? 'target' : 'other'
  }
  const waiterEpoch = waiter.waiterEpoch ?? null
  if (waiterEpoch === null || eventEpoch === null || eventEpoch === undefined) return 'unknown'
  return waiterEpoch === eventEpoch ? 'target' : 'other'
}

export class AgentBrowserHost extends EventEmitter {
  constructor({ agents, webServer, connection, approval, config = {}, browser, assetStore, dnsLookup = lookup, logger = console }) {
    super()
    this.agents = agents
    this.webServer = webServer
    this.connection = connection
    this.approval = approval
    this.config = {
      width: 1024,
      height: 768,
      deviceScaleFactor: 1,
      screencastQuality: 80,
      screencastMaxFps: 60,
      // R1：live 截图可接受的**最旧帧龄**。取 1 秒 = screencastMaxFps 下限档位（1 fps）的
      // 两个周期，既不让"半秒前的帧"被当成实时态，也不至于因为一帧之差就大面积拒绝。
      liveFrameMaxAgeMs: 1_000,
      // 0.2.13：live 预览在**帧还没到**时最多等多久。250ms ≈ 60fps 下 15 帧，
      // 足够覆盖"刚 start 流、第一帧还在路上"的正常场景；等不到才按无帧拒绝。
      // 设 0 = 不等待（旧 0.2.12 行为，留给需要严格零延迟的嵌入方）。
      liveFrameWaitMs: 250,
      // 0.2.14 · Swift 清扫九道的适配（见 src/sweep.js 与 docs/SWIFT-PORT-20261213.md）。
      // 降载是**行为变更**（会少发节点），所以给维护者留一键回退：false = 逐字回到 0.2.13 的线性清洗。
      snapshotReduction: true,
      // 差分行相对**上一拍**给出；这条预算是 DSH 侧自定的工程值，**不是 Codex 的数**
      // （Codex 的行预算阈值在本盘证据里是未关账项：上游研究终稿的阈值一节 已把“600 行”这一猜测值打回）。
      differenceLineBudget: 32,
      differenceLines: true,
      // 差量闸 · 差量闸的来源：'count'（默认，既有行为）| 'byte'（渲染字节双闸）| 'shadow'（只记账）。
      // 默认必须是 count —— 换判据属行为变更，先由 shadow 采够 OP-03 的账，再由维护者择期切。
      differenceGate: 'count',
      // 地板与比率帽借自**本仓逆向台账**的实测标定（protocol.js 的 internal-ledger 常数，
      // 账在本仓逆向台账 §S4·M-401；参照件侧阈值未关账，见同处的不贴 reference-calibrated 的理由）；
      // 这里给的是**可配置入口**，DSH 自己的真页分布未标定前不许写死成结论。
      differenceFloorBytes: DIFFERENCE_BYTE_GATE.floorBytes,
      differenceRatioNumerator: DIFFERENCE_BYTE_GATE.ratioNumerator,
      differenceRatioDenominator: DIFFERENCE_BYTE_GATE.ratioDenominator,
      // 差量闸 · 差分化交付（消费端只回骨架+差分行）。默认关：先量，别先改。
      deltaDelivery: false,
      // SYNC-ID-20261214 · 跨拍稳定 nodeId（画面句柄仍是 n<seq>，由 (documentKey, backendNodeId)
      // 别名表给连续性）。这是**行为变更**（号不再随插入位移），按惯例留一键回退：false = 逐字回位置号。
      stableNodeIds: true,
      cdpTimeoutMs: 10_000,
      navigationTimeoutMs: NAVIGATION_TIMEOUT_MS,
      browserProcessScope: 'session',
      firewallMode: 'best-effort',
      firewallManifest: '/usr/local/libexec/dsh-agent-browser/manifest.json',
      proxyIdleTimeoutMs: 30_000,
      proxyMaxConnections: 256,
      ephemeralAssets: true,
      allowObservationDuringUserControl: false,
      // origin 每动作前置·影子记账（只记账不拦截）：originShadowRecord=true 时每动作重判 origin，
      // 落在未批 origin ⇒ 只发一条结构化记账（origin/动作/批准集/wouldBlock/时刻），动作照旧放行。
      // 缺省关：不配置 = 与未贴补丁逐字节同行为；打开也**永不拦截**（纯旁路）。生产启用需维护者另行授权。
      originShadowRecord: false,
      blockPrivateNetwork: true,
      allowedPrivateOrigins: [],
      blockPopups: true,
      blockWebRtcScripts: true,
      serviceWorkerPolicy: 'auto',
      subresourcePolicy: 'block-sensitive',
      ...config,
    }
    if (this.config.egressProxy === undefined) {
      // The plugin Config defaults this to true. Direct Host embedders that only
      // select legacy shared mode keep the old behavior unless they explicitly opt in.
      this.config.egressProxy = this.config.browserProcessScope === 'session'
    }
    if (!['shared', 'session'].includes(this.config.browserProcessScope)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'browserProcessScope must be shared or session')
    }
    if (!['required', 'best-effort', 'off'].includes(this.config.firewallMode)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'firewallMode must be required, best-effort, or off')
    }
    if (this.config.firewallMode !== 'off' && (typeof this.config.firewallManifest !== 'string' || this.config.firewallManifest.length === 0)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'firewallManifest must be a non-empty path when firewallMode is enabled')
    }
    if (typeof this.config.egressProxy !== 'boolean') {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'egressProxy must be a boolean')
    }
    if (typeof this.config.blockWebRtcScripts !== 'boolean') {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'blockWebRtcScripts must be a boolean')
    }
    if (!['auto', 'block', 'allow'].includes(this.config.serviceWorkerPolicy)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'serviceWorkerPolicy must be auto, block, or allow')
    }
    if (!Number.isInteger(this.config.proxyIdleTimeoutMs) || this.config.proxyIdleTimeoutMs < 1 || this.config.proxyIdleTimeoutMs > 600_000) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'proxyIdleTimeoutMs must be an integer in [1, 600000]')
    }
    if (!Number.isInteger(this.config.proxyMaxConnections) || this.config.proxyMaxConnections < 1 || this.config.proxyMaxConnections > 65_536) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'proxyMaxConnections must be an integer in [1, 65536]')
    }
    if (!Number.isInteger(this.config.screencastMaxFps) || this.config.screencastMaxFps < 1 || this.config.screencastMaxFps > 60) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'screencastMaxFps must be an integer in [1, 60]')
    }
    if (!Number.isInteger(this.config.liveFrameMaxAgeMs) || this.config.liveFrameMaxAgeMs < 100 || this.config.liveFrameMaxAgeMs > 60_000) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'liveFrameMaxAgeMs must be an integer in [100, 60000]')
    }
    if (!Number.isInteger(this.config.liveFrameWaitMs) || this.config.liveFrameWaitMs < 0 || this.config.liveFrameWaitMs > 5_000) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'liveFrameWaitMs must be an integer in [0, 5000]')
    }
    if (!Number.isInteger(this.config.differenceLineBudget) || this.config.differenceLineBudget < 1 || this.config.differenceLineBudget > MAX_SNAPSHOT_NODES) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `differenceLineBudget must be an integer in [1, ${MAX_SNAPSHOT_NODES}]`)
    }
    if (typeof this.config.snapshotReduction !== 'boolean') {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'snapshotReduction must be a boolean')
    }
    if (typeof this.config.differenceLines !== 'boolean') {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'differenceLines must be a boolean')
    }
    if (!DIFFERENCE_GATE_MODES.includes(this.config.differenceGate)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `differenceGate must be one of ${DIFFERENCE_GATE_MODES.join(', ')}`)
    }
    if (!Number.isInteger(this.config.differenceFloorBytes) || this.config.differenceFloorBytes < 1) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'differenceFloorBytes must be a positive integer')
    }
    if (!Number.isInteger(this.config.differenceRatioNumerator) || this.config.differenceRatioNumerator < 0
      || !Number.isInteger(this.config.differenceRatioDenominator) || this.config.differenceRatioDenominator < 1
      || this.config.differenceRatioNumerator > this.config.differenceRatioDenominator) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'differenceRatio must be an integer fraction in [0, 1]')
    }
    if (typeof this.config.deltaDelivery !== 'boolean') {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'deltaDelivery must be a boolean')
    }
    if (typeof this.config.stableNodeIds !== 'boolean') {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'stableNodeIds must be a boolean')
    }
    if (!['block-sensitive', 'same-origin', 'allow'].includes(this.config.subresourcePolicy)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'subresourcePolicy is invalid')
    }
    if (!Array.isArray(this.config.allowedPrivateOrigins)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'allowedPrivateOrigins must be an array')
    }
    this.config.allowedPrivateOrigins = this.config.allowedPrivateOrigins.map(value => {
      const origin = originOf(value)
      if (!origin) fail(ERROR_CODES.INVALID_ARGUMENT, 'allowedPrivateOrigins entries must be HTTP(S) origins')
      return origin
    })
    this.logger = logger
    this.dnsLookup = dnsLookup
    this.dnsCache = new Map()
    this.injectedBrowser = browser
    this.injectedBrowserClaimed = false
    this.browser = browser
    this.assetStore = assetStore
    this.sessions = new Map()
    this.sessionsByCdp = new Map()
    this.sessionsByContext = new Map()
    this.orphanCdpSessions = new Set()
    this.notificationClients = new Map()
    this.revealPending = new Set()
    this.sessionPromises = new Map()
    this.approvedOrigins = new Map()
    this.consumedApprovalIds = new Set()
    this.consumedApprovalNonces = new Set()
    this.browserPromise = undefined
    this.browserStarting = undefined
    this.browserClosing = undefined
    this.browserGeneration = 0
    this.browserStartError = undefined
    this.sessionBrowsers = new Map()
    this.sessionBrowserPromises = new Map()
    this.egressProxies = new Set()
    this.firewallAllocator = undefined
    this.firewallAllocatorPromise = undefined
    this.handledProxyFailures = new WeakSet()
    this.pendingTargets = new Map()
    this.startingBrowsers = new Set()
    this.closingBrowsers = new WeakSet()
    this.browserClosePromises = new Map()
    this.retainedFirewallBrowsers = new Set()
    this.retainedFirewallSlots = new Set()
    this.removedWebSockets = new WeakSet()
    this.frameSequence = 0
    this.disposed = false
    this.disposePromise = undefined
    this.assetSweeper = undefined
    this.assertFirewallConfiguration()
  }

  assertFirewallConfiguration() {
    if (this.config.firewallMode !== 'required') return
    if (this.config.browserProcessScope !== 'session') {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'firewallMode=required requires browserProcessScope=session')
    }
    if (this.injectedBrowser) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'firewallMode=required cannot use an injected browser')
    }
  }

  async init() {
    if (this.disposed) return
    this.assertFirewallConfiguration()
    if (this.config.egressProxy && this.config.browserProcessScope !== 'session') {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'egressProxy requires browserProcessScope=session')
    }
    if (!this.assetStore) {
      let assetRootDir = this.config.assetRootDir
      if (!assetRootDir && this.config.ephemeralAssets) {
        assetRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-agent-browser-assets-'))
        this.ownsAssetRootDir = true
      }
      if (!assetRootDir) assetRootDir = path.join(os.homedir(), '.dsh', 'agent-browser', 'assets')
      this.assetStore = new AssetStore({ rootDir: assetRootDir, maxBytes: this.config.maxAssetBytes, ttlMs: this.config.assetTtlMs })
      await this.assetStore.init()
    }
    this.assetSweeper = setInterval(() => {
      void this.assetStore.sweep().catch(error => this.logger.warn?.('agent-browser: asset sweep failed', error))
    }, 60_000)
    this.assetSweeper.unref?.()
  }

  assertLiveAgent(agent) {
    if (!agent || typeof agent.id !== 'string') fail(ERROR_CODES.SESSION_NOT_LIVE, 'A live Agent is required')
    if (this.agents?.get(agent.id) !== agent) {
      fail(ERROR_CODES.SESSION_NOT_LIVE, `Session is not a live Agent: ${agent.id}`)
    }
  }

  blockedOrigins() {
    const values = [...(this.config.blockedOrigins ?? [])]
    if (this.config.appOrigin) values.push(this.config.appOrigin)
    try {
      values.push(this.webServer.getOrigin())
    } catch {
      // The web server may not be listening in unit tests.
    }
    return values.filter(Boolean)
  }

  firewallEnforced(session, browser = session?.browser) {
    return browser?.firewallActive === true && Boolean(browser?.firewallSlot)
  }

  serviceWorkerPolicyState(session, browser = session?.browser) {
    if (this.config.serviceWorkerPolicy === 'block') return 'blocked'
    if (browser?.firewallRetained === true) return 'blocked'
    const firewallEnforced = this.firewallEnforced(session, browser)
    if (this.config.serviceWorkerPolicy === 'auto' && !firewallEnforced) return 'blocked'
    if (session?.serviceWorkerGuardSessions?.size > 0) return 'script-blocked'
    if (firewallEnforced) return 'firewall-enforced'
    if (!this.config.blockWebRtcScripts) return 'allowed'
    return 'blocked'
  }

  serviceWorkerAdmission(session, waitingForDebugger, browser = session?.browser) {
    if (this.config.serviceWorkerPolicy === 'block') {
      return { allowed: false, message: 'Service workers are blocked by Agent Browser policy' }
    }
    if (browser?.firewallRetained === true) {
      return { allowed: false, message: 'Service workers are blocked while a firewall slot is retained' }
    }
    const firewallEnforced = this.firewallEnforced(session, browser)
    if (this.config.serviceWorkerPolicy === 'auto' && !firewallEnforced) {
      return { allowed: false, message: 'Service workers require an enforced firewall under auto policy' }
    }
    if (!firewallEnforced && this.config.blockWebRtcScripts && waitingForDebugger !== true) {
      return { allowed: false, message: 'ServiceWorker guard could not be installed before business code resumed' }
    }
    return { allowed: true, firewallEnforced }
  }

  proxyCapabilities(browser, session) {
    const active = this.config.browserProcessScope === 'session'
      && Boolean(browser?.egressProxy?.listening)
      && !this.closingBrowsers.has(browser)
    const firewallEnforced = this.firewallEnforced(session, browser)
    return {
      websocketPolicy: active ? 'proxy-enforced' : 'UNVER',
      webrtcPolicy: session?.webrtcGuardActive ? 'script-blocked' : 'UNVER',
      firewallPolicy: browser?.firewallRetained === true ? 'retained' : firewallEnforced ? 'enforced' : 'UNVER',
      serviceWorkerPolicy: this.serviceWorkerPolicyState(session, browser),
    }
  }

  updateProxyCapabilities(session) {
    const next = { ...(session.status.capabilities ?? {}), ...this.proxyCapabilities(session.browser, session) }
    if (JSON.stringify(next) === JSON.stringify(session.status.capabilities)) return
    session.status.capabilities = next
    this.broadcastStatus(session)
  }

  async egressPolicy(target) {
    const origins = target.origins ?? [target.origin]
    const blocked = this.blockedOrigins().map(origin => originOf(origin)).filter(Boolean)
    if (origins.some(origin => blocked.includes(origin))) {
      return { denial: { status: 403, message: 'Blocked origin' } }
    }
    const allowedOrigins = new Set(this.config.allowedPrivateOrigins.map(value => originOf(value)).filter(Boolean))
    const allowed = origins.some(origin => allowedOrigins.has(origin))
    if (!allowed && isMetadataHostname(target.hostname)) {
      return { denial: { status: 403, message: 'Metadata origin is blocked' } }
    }
    const dnsSignal = AbortSignal.timeout(5_000)
    if (!allowed) {
      const denial = await this.networkPolicyDenial(target.policyUrl, dnsSignal)
      if (denial) return { denial: { status: 403, message: 'Blocked origin' } }
    }
    const addresses = isIP(target.hostname)
      ? [target.hostname]
      : await this.resolveHostname(target.hostname, dnsSignal)
    if (this.config.blockPrivateNetwork && !allowed && addresses.some(address => isPrivateAddress(address))) {
      return { denial: { status: 403, message: 'Private origin is blocked' } }
    }
    return { addresses }
  }

  handleEgressProxyClosed(proxy) {
    if (!proxy) return
    this.egressProxies.delete(proxy)
    if (proxy.failed && !this.handledProxyFailures.has(proxy)) {
      this.handledProxyFailures.add(proxy)
      const affected = [...this.sessions.values()].filter(session => session.browser?.egressProxy === proxy)
      const browsers = new Set([
        ...this.sessionBrowsers.values(),
        ...this.startingBrowsers,
        this.browserStarting,
        this.browser,
        this.injectedBrowser,
      ].filter(Boolean))
      const browser = [...browsers].find(candidate => candidate.egressProxy === proxy) ?? affected[0]?.browser
      const error = new HostError(ERROR_CODES.BROWSER_CRASHED, 'Per-Session egress proxy failed')
      if (browser) {
        this.handleCrash(error, browser)
      } else {
        for (const session of affected) {
          void this.disposeSession(session.sessionId).catch(cleanupError => {
            this.logger.warn?.('agent-browser: failed egress proxy session cleanup failed', cleanupError)
          })
        }
        this.emit('crash', error, affected.length === 1 ? affected[0].sessionId : undefined)
      }
    }
    for (const session of this.sessions.values()) {
      if (session.browser?.egressProxy === proxy) this.updateProxyCapabilities(session)
    }
  }

  async closeEgressProxy(proxy) {
    if (!proxy) return
    try {
      await proxy.close()
    } finally {
      this.handleEgressProxyClosed(proxy)
    }
  }

  assertAgentControl(session, { observation = false } = {}) {
    if (session.control !== 'agent' && !(observation && this.config.allowObservationDuringUserControl)) {
      fail(ERROR_CODES.USER_CONTROL, 'The user currently controls this page; resume the agent first')
    }
  }

  recordOriginChangeShadow(session, action) {
    // origin 影子记账：只记账，**永不拦截**；记账件任何异常都吞掉（不许把动作带崩）。
    if (this.config.originShadowRecord !== true) return
    try {
      if (session.control !== 'agent') return
      const origin = session.status?.origin
      // 哨兵态无 origin 可守（与 navigateSession 里 about:* 的既有处理一致）。
      if (!origin || origin === 'about:blank' || origin === 'unknown' || origin === 'about:srcdoc') return
      const approved = this.approvedOrigins.get(session.sessionId) ?? new Set()
      if (approved.has(origin)) return
      this.originShadowHits = (this.originShadowHits ?? 0) + 1
      const record = {
        schema: 'origin-shadow-record/v1',
        at: new Date().toISOString(),
        epochMs: Date.now(),
        sessionId: session.sessionId,
        action,
        origin,
        approved: [...approved].sort(),
        wouldBlock: true,
        enforced: false,
      }
      this.emit('origin-shadow-record', session.sessionId, record)
      this.logger?.warn?.('agent-browser: origin-shadow-record', record)
    } catch {
      // 记账通道故障 = 静默降级，绝不影响动作。
    }
  }

  bumpGeneration(session) {
    session.generation += 1
    session.status.generation = session.generation
  }

  setApprovedOrigins(session, origins) {
    const normalized = [...new Set(origins.map(origin => originOf(origin)).filter(Boolean))].sort()
    this.approvedOrigins.set(session.sessionId, new Set(normalized))
    session.status.approvedOrigins = normalized
  }

  clearApprovedOrigins(session) {
    this.setApprovedOrigins(session, [])
  }

  async releaseHeldInputs(session) {
    const commands = session.inputQueue.releaseCommands()
    if (commands.length === 0) return
    const cdp = browserCdp(session.browser) ?? (this.config.browserProcessScope === 'shared' ? browserCdp(this.browser) : undefined)
    if (!cdp) {
      session.inputQueue.clearHeld()
      return
    }
    await session.inputQueue.run(async () => {
      for (const command of commands) {
        await cdp.send(command.method, command.params, session.cdpSessionId).catch(() => {})
      }
    })
  }

  async releaseSessionInputs(sessionId, signal) {
    const session = this.sessions.get(sessionId)
    if (session) await this.releaseHeldInputs(session)
    throwIfAborted(signal)
  }

  async runInputCommands(session, commands, signal) {
    const cdp = browserCdp(session.browser)
    if (!cdp) fail(ERROR_CODES.BROWSER_UNAVAILABLE, 'The Session browser is unavailable')
    return session.inputQueue.run(async () => {
      for (const command of commands) {
        throwIfAborted(signal)
        await cdp.send(command.method, command.params, session.cdpSessionId, signal)
        session.inputQueue.track(command)
      }
    })
  }

  async switchToUser(session, reason = 'user_requested') {
    if (session.control !== 'user') {
      await this.releaseHeldInputs(session)
      session.control = 'user'
      session.status.control = 'user'
      this.bumpGeneration(session)
      this.invalidateSnapshot(session)
      this.clearApprovedOrigins(session)
      this.emit('control', session.sessionId, session.control, reason)
    }
  }

  async resumeAgentControl(session) {
    if (session.control === 'agent') return publicStatus(session.status)
    await this.releaseHeldInputs(session)
    session.control = 'agent'
    session.status.control = 'agent'
    this.bumpGeneration(session)
    this.invalidateSnapshot(session)
    this.clearApprovedOrigins(session)
    this.emit('control', session.sessionId, session.control, 'resumeAgent')
    return publicStatus(session.status)
  }

  async requestUserTakeover(agent, args = {}, signal) {
    throwIfAborted(signal)
    this.assertLiveAgent(agent)
    const reason = args.reason ?? 'user_requested'
    if (!['authentication', 'captcha', 'user_requested', 'other'].includes(reason)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'Invalid takeover reason')
    }
    const session = await this.ensureSession(agent, signal)
    await this.switchToUser(session, reason)
    return { ok: true, control: 'user', revision: session.revision, fence: session.fence }
  }

  async resumeAgent(agent, signal) {
    throwIfAborted(signal)
    const session = await this.ensureSession(agent, signal)
    return this.resumeAgentControl(session)
  }

  async loadFirewallAllocator() {
    if (this.firewallAllocator) return this.firewallAllocator
    if (!this.firewallAllocatorPromise) {
      this.firewallAllocatorPromise = (async () => {
        const {
          cleanupStaleFirewallReclaimGuards,
          FirewallSlotAllocator,
          loadFirewallManifest,
          validateFirewallManifest,
        } = await import('./firewall-slots.js')
        const manifest = await loadFirewallManifest(this.config.firewallManifest)
        const hostGids = new Set([process.getgid(), process.getegid()])
        const installationAllocator = new FirewallSlotAllocator(manifest, { hostGids })
        await installationAllocator.verifyInstallation()
        try {
          await cleanupStaleFirewallReclaimGuards({ manifest })
        } catch (error) {
          if (this.config.firewallMode === 'required') {
            throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, 'Could not clean stale firewall reclaim guards', { cause: error })
          }
          this.logger.warn?.('agent-browser: stale firewall reclaim guard cleanup failed; continuing best-effort', error)
        }
        try {
          const { stdout } = await execFileAsync(manifest.gidcheck, ['--self', '--json'], { timeout: 5_000, maxBuffer: 64 * 1024 })
          const identity = JSON.parse(stdout)
          if (identity.ok !== true) throw new Error('gidcheck --self did not report a valid identity')
          for (const [canonical, native] of [['realGid', 'rgid'], ['effectiveGid', 'egid'], ['savedGid', 'svgid']]) {
            const value = identity[canonical] ?? identity[native]
            if (!Number.isInteger(value)) throw new Error(`gidcheck --self missing ${canonical}`)
            hostGids.add(value)
          }
        } catch (error) {
          if (this.config.firewallMode === 'required') {
            throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, 'Could not read Host real/effective/saved gid', { cause: error })
          }
          this.logger.warn?.('agent-browser: saved gid probe unavailable; using real/effective gid only', error)
        }
        validateFirewallManifest(manifest, hostGids)
        const allocator = new FirewallSlotAllocator(manifest, { hostGids })
        this.firewallManifest = manifest
        this.firewallAllocator = allocator
        return allocator
      })().catch(error => {
        this.firewallAllocatorPromise = undefined
        throw error
      })
    }
    return this.firewallAllocatorPromise
  }

  async acquireFirewallSlot(agent) {
    if (this.config.firewallMode === 'off') return undefined
    try {
      const allocator = await this.loadFirewallAllocator()
      const slot = await allocator.acquire(agent.id)
      return slot
    } catch (error) {
      if (this.config.firewallMode === 'best-effort') {
        this.logger.warn?.('agent-browser: firewall unavailable; continuing without enforcement', error)
        return undefined
      }
      throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, 'Required process firewall could not acquire a verified slot', { cause: error })
    }
  }

  async preflightFirewallSlot(slot) {
    if (!slot) return
    const allocator = await this.loadFirewallAllocator()
    await allocator.verifySlot(slot)
    await this.runFirewallTool('fwctl', ['check-slot', slot.id], { sudo: true })
  }

  async runFirewallTool(tool, args, { sudo = false } = {}) {
    await this.loadFirewallAllocator()
    const toolPath = tool === 'gidcheck' ? this.firewallManifest?.gidcheck : this.firewallManifest?.fwctl
    if (typeof toolPath !== 'string' || !path.isAbsolute(toolPath)) {
      throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, `Firewall manifest has no absolute ${tool} path`)
    }
    const command = sudo ? '/usr/bin/sudo' : toolPath
    const commandArgs = sudo ? ['-n', toolPath, ...args] : args
    return execFileAsync(command, commandArgs, { timeout: 10_000, maxBuffer: 1024 * 1024 })
  }

  async verifyFirewallSlot(slot, browser) {
    if (!slot) return
    const allocator = await this.loadFirewallAllocator()
    await allocator.verifySlot(slot)
    const chromiumPid = browser.launch?.ready?.chromiumPid
    if (!Number.isInteger(chromiumPid) || chromiumPid <= 0) {
      throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, 'Chromium PID is unavailable for firewall verification')
    }
    const gidcheck = await this.runFirewallTool('gidcheck', ['--root-pid', String(chromiumPid), '--expected-gid', String(slot.gid), '--json'], {})
    assertProcessTreeGidReport(gidcheck, chromiumPid, slot.gid)
    await this.runFirewallTool('fwctl', ['check-slot', slot.id], { sudo: true })
    browser.firewallSlot = slot
    browser.firewallActive = true
    browser.firewallPolicy = 'enforced'
  }

  async releaseFirewallSlot(slot) {
    if (!slot) return false
    const allocator = await this.loadFirewallAllocator()
    const released = await allocator.release(slot)
    if (released !== true) {
      throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, 'Firewall allocator did not release the slot', { slotId: slot.id })
    }
    this.retainedFirewallSlots.delete(slot)
    return true
  }

  markBrowserFirewallRetained(browser, error) {
    browser.firewallRetained = true
    browser.firewallPolicy = 'retained'
    this.retainedFirewallBrowsers.add(browser)
    this.logger.warn?.('agent-browser: retaining firewall slot after release verification failed', error)
  }

  releaseBrowserFirewall(browser) {
    if (!browser?.firewallSlot) {
      this.retainedFirewallBrowsers.delete(browser)
      return Promise.resolve(true)
    }
    if (browser.firewallReleasePromise) return browser.firewallReleasePromise
    const slot = browser.firewallSlot
    const release = (async () => {
      try {
        const gidcheck = await this.runFirewallTool('gidcheck', ['--gid', String(slot.gid), '--json'], {})
        assertClearGidReport(gidcheck, slot.gid)
      } catch (error) {
        this.markBrowserFirewallRetained(browser, error)
        return false
      }
      try {
        await this.releaseFirewallSlot(slot)
      } catch (error) {
        this.markBrowserFirewallRetained(browser, error)
        return false
      }
      browser.firewallSlot = undefined
      browser.firewallActive = false
      browser.firewallRetained = false
      browser.firewallPolicy = 'UNVER'
      this.retainedFirewallBrowsers.delete(browser)
      return true
    })()
    browser.firewallReleasePromise = release
    const cleanup = () => {
      if (browser.firewallReleasePromise === release) browser.firewallReleasePromise = undefined
    }
    release.then(cleanup, cleanup)
    return release
  }

  closeBrowser(browser) {
    if (!browser) return Promise.resolve()
    const existing = this.browserClosePromises.get(browser)
    if (existing) return existing
    this.closingBrowsers.add(browser)
    const closing = (async () => {
      try {
        await browser.close?.()
      } catch (error) {
        this.logger.warn?.('agent-browser: browser close failed', error)
      }
      try {
        await this.releaseBrowserFirewall(browser)
      } catch (error) {
        this.logger.warn?.('agent-browser: firewall cleanup after browser close failed', error)
      }
    })()
    this.browserClosePromises.set(browser, closing)
    const cleanup = () => {
      if (this.browserClosePromises.get(browser) === closing) this.browserClosePromises.delete(browser)
    }
    closing.then(cleanup, cleanup)
    return closing
  }

  createBrowser(agent, { proxyServer, firewallSlot } = {}) {
    const sessionScoped = this.config.browserProcessScope === 'session' && agent
    const profileDir = sessionScoped
      ? (this.config.ephemeralProfile
        ? undefined
        : path.join(this.config.profileDir ?? path.join(os.homedir(), '.dsh', 'agent-browser', 'profiles'), createHash('sha256').update(agent.id).digest('hex')))
      : this.config.profileDir
    const browser = new ChromiumProcess({
      executablePath: this.config.executablePath,
      profileDir,
      ephemeralProfile: this.config.ephemeralProfile,
      helperAppPath: this.config.helperAppPath,
      runtimeRoot: this.config.runtimeRoot,
      launchTimeoutMs: this.config.launchTimeoutMs,
      handshakeTimeoutMs: this.config.handshakeTimeoutMs,
      cdpTimeoutMs: this.config.cdpTimeoutMs,
      proxyServer,
      launcherPath: firewallSlot?.launcher,
      onEvent: message => this.handleCdpEvent(message, browser),
      onCrash: error => this.handleCrash(error, browser),
    })
    return browser
  }

  async enableRequestPolicy(cdp, sessionId, signal) {
    await cdp.send('Fetch.enable', {
      patterns: [
        { urlPattern: '*', requestStage: 'Request' },
        { urlPattern: '*', requestStage: 'Response' },
      ],
    }, sessionId, signal)
  }

  async enablePageSafetyPolicy(cdp, sessionId, targetType, signal) {
    if (targetType !== 'page') return
    await Promise.all([
      cdp.send('Page.setDownloadBehavior', { behavior: 'deny' }, sessionId, signal),
      cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId, signal),
    ])
  }

  async enableWebRtcGuard(cdp, sessionId, targetType, signal, session) {
    if (!this.config.blockWebRtcScripts) {
      if (session && targetType === 'page' && session.webrtcGuardActive) {
        session.webrtcGuardActive = false
        this.updateProxyCapabilities(session)
      }
      return false
    }
    const active = await installWebRtcGuard(cdp, sessionId, targetType, signal)
    if (session && targetType === 'page' && active) {
      session.webrtcGuardActive = true
      this.updateProxyCapabilities(session)
    }
    return active
  }

  async installServiceWorkerGuard(cdp, sessionId, session, signal) {
    if (!this.config.blockWebRtcScripts) return false
    try {
      return await this.enableWebRtcGuard(cdp, sessionId, 'service_worker', signal, session)
    } catch (error) {
      if (!this.firewallEnforced(session)) throw error
      this.logger.warn?.('agent-browser: ServiceWorker guard unavailable; enforced firewall remains in force', error)
      return false
    }
  }

  isKnownBrowser(browser) {
    if (!browser || this.closingBrowsers.has(browser)) return false
    if (browser === this.browser || browser === this.browserStarting || this.startingBrowsers.has(browser)) return true
    if ([...this.sessionBrowsers.values()].includes(browser)) return true
    return [...this.sessions.values()].some(session => session.browser === browser)
  }

  async ensureSessionBrowser(agent, signal) {
    throwIfAborted(signal)
    const existing = this.sessionBrowsers.get(agent.id)
    if (existing) return existing
    const pending = this.sessionBrowserPromises.get(agent.id)
    if (pending) return pending
    if (this.injectedBrowser && !this.injectedBrowserClaimed) {
      this.injectedBrowserClaimed = true
      this.browser = this.injectedBrowser
      this.sessionBrowsers.set(agent.id, this.injectedBrowser)
      return this.injectedBrowser
    }
    let proxy
    let browser
    let firewallSlot
    const promise = (async () => {
      try {
        firewallSlot = this.config.firewallMode === 'off' ? undefined : await this.acquireFirewallSlot(agent)
        if (firewallSlot) {
          try {
            await this.preflightFirewallSlot(firewallSlot)
          } catch (error) {
            let releaseError
            try {
              await this.releaseFirewallSlot(firewallSlot)
            } catch (cleanupError) {
              releaseError = cleanupError
              this.retainedFirewallSlots.add(firewallSlot)
            }
            firewallSlot = undefined
            if (this.config.firewallMode === 'required') {
              throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, 'Required process firewall failed pre-launch verification', {
                cause: error,
                releaseError,
              })
            }
            this.logger.warn?.('agent-browser: firewall preflight failed; continuing without enforcement', error)
          }
        }
        if (this.config.egressProxy) {
          proxy = new EgressProxy({
            allowedPrivateOrigins: this.config.allowedPrivateOrigins,
            blockedOrigins: () => this.blockedOrigins(),
            blockPrivateNetwork: this.config.blockPrivateNetwork,
            dnsLookup: this.dnsLookup,
            resolveTarget: target => this.egressPolicy(target),
            onClose: () => this.handleEgressProxyClosed(proxy),
            idleTimeoutMs: this.config.proxyIdleTimeoutMs,
            maxConnections: this.config.proxyMaxConnections,
            ...(firewallSlot ? { port: firewallSlot.proxyPort } : {}),
            logger: this.logger,
          })
          await proxy.start()
          if (proxy.failed || !proxy.listening) fail(ERROR_CODES.BROWSER_CRASHED, 'Per-Session egress proxy failed during startup')
          if (firewallSlot && proxy.port !== firewallSlot.proxyPort) {
            fail(ERROR_CODES.FIREWALL_UNAVAILABLE, 'Egress proxy did not bind the firewall slot port')
          }
          this.egressProxies.add(proxy)
        }
        throwIfAborted(signal)
        if (this.disposed) fail(ERROR_CODES.BROWSER_UNAVAILABLE, 'Host was disposed while the egress proxy was starting')
        this.assertLiveAgent(agent)
        browser = this.createBrowser(agent, { proxyServer: proxy?.proxyServer, firewallSlot })
        if (firewallSlot) browser.firewallSlot = firewallSlot
        else if (this.config.firewallMode !== 'off') {
          browser.firewallActive = false
          browser.firewallPolicy = 'UNVER'
        }
        if (proxy) browser.egressProxy = proxy
        this.startingBrowsers.add(browser)
        await browser.start()
        if (proxy?.failed) fail(ERROR_CODES.BROWSER_CRASHED, 'Per-Session egress proxy failed during Chromium startup')
        if (firewallSlot) {
          try {
            await this.verifyFirewallSlot(firewallSlot, browser)
          } catch (error) {
            browser.firewallActive = false
            browser.firewallPolicy = 'UNVER'
            browser.firewallSlot = firewallSlot
            if (this.config.firewallMode === 'required') {
              throw new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, 'Required process firewall failed post-launch verification', { cause: error })
            }
            this.logger.warn?.('agent-browser: firewall verification failed; continuing without enforcement', error)
          }
        }
        throwIfAborted(signal)
        if (this.disposed) fail(ERROR_CODES.BROWSER_UNAVAILABLE, 'Host was disposed while Chromium was starting')
        this.assertLiveAgent(agent)
        this.sessionBrowsers.set(agent.id, browser)
        this.browser = browser
        return browser
      } catch (error) {
        this.sessionBrowsers.delete(agent.id)
        const closing = browser ? this.closeBrowser(browser) : undefined
        await this.closeEgressProxy(proxy).catch(() => {})
        await closing?.catch(() => {})
        if (!browser && firewallSlot) {
          try {
            await this.releaseFirewallSlot(firewallSlot)
          } catch (releaseError) {
            this.retainedFirewallSlots.add(firewallSlot)
            this.logger.warn?.('agent-browser: retaining firewall slot after startup cleanup failed', releaseError)
          }
        }
        throw error
      } finally {
        if (browser) this.startingBrowsers.delete(browser)
      }
    })()
    this.sessionBrowserPromises.set(agent.id, promise)
    try {
      return await promise
    } finally {
      if (this.sessionBrowserPromises.get(agent.id) === promise) this.sessionBrowserPromises.delete(agent.id)
    }
  }

  async ensureBrowser(agent, signal) {
    throwIfAborted(signal)
    if (this.config.browserProcessScope === 'session') return this.ensureSessionBrowser(agent, signal)
    if (this.config.egressProxy) fail(ERROR_CODES.INVALID_ARGUMENT, 'egressProxy requires browserProcessScope=session')
    if (this.disposed) fail(ERROR_CODES.BROWSER_UNAVAILABLE, 'Host is disposed')
    if (this.browserClosing) await this.browserClosing
    if (this.browser) return this.browser
    if (this.browserPromise) return this.browserPromise
    const generation = ++this.browserGeneration
    this.browserStartError = undefined
    const browser = this.createBrowser()
    this.browserStarting = browser
    const promise = (async () => {
      try {
        await browser.start()
        throwIfAborted(signal)
        if (this.disposed) fail(ERROR_CODES.BROWSER_UNAVAILABLE, 'Host was disposed while Chromium was starting')
        if (generation !== this.browserGeneration || this.browserStartError) {
          throw this.browserStartError ?? new HostError(ERROR_CODES.BROWSER_CRASHED, 'Chromium crashed while starting')
        }
        this.browser = browser
        this.browserStarting = undefined
        return browser
      } catch (error) {
        if (this.browser === browser) this.browser = undefined
        if (this.browserStarting === browser) this.browserStarting = undefined
        await this.closeBrowser(browser)
        throw error
      }
    })()
    this.browserPromise = promise
    try {
      return await promise
    } finally {
      if (this.browserPromise === promise) this.browserPromise = undefined
    }
  }

  async createSession(agent, signal) {
    throwIfAborted(signal)
    this.assertLiveAgent(agent)
    const existing = this.sessions.get(agent.id)
    if (existing) return existing
    const pending = this.sessionPromises.get(agent.id)
    if (pending) {
      if (pending.agent !== agent) fail(ERROR_CODES.SESSION_NOT_LIVE, 'A replacement Agent is already opening this Session')
      return pending.promise
    }
    const promise = this.createSessionOnce(agent, signal)
    const entry = { agent, promise }
    this.sessionPromises.set(agent.id, entry)
    try {
      return await promise
    } finally {
      if (this.sessionPromises.get(agent.id) === entry) this.sessionPromises.delete(agent.id)
    }
  }

  async createSessionOnce(agent, signal) {
    throwIfAborted(signal)
    this.assertLiveAgent(agent)
    const browser = await this.ensureBrowser(agent, signal)
    this.assertLiveAgent(agent)
    const cdp = browserCdp(browser)
    let browserContextId
    let targetId
    let cdpSessionId
    let session
    try {
      const context = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true }, undefined, signal)
      browserContextId = context?.browserContextId
      const target = await cdp.send('Target.createTarget', {
        url: 'about:blank',
        background: true,
        ...(browserContextId ? { browserContextId } : {}),
      }, undefined, signal)
      targetId = target.targetId
      this.pendingTargets.set(targetId, { agent, browser, browserContextId })
      const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true }, undefined, signal)
      cdpSessionId = attached.sessionId
      session = {
        sessionId: agent.id,
        browser,
        targetId,
        cdpSessionId,
        browserContextId,
        childCdpSessions: new Set(),
        childTargetTypes: new Map(),
        frameOrigins: new Map(),
        status: {
          ...emptyStatus(agent.id),
          fence: 1,
          revision: 1,
          generation: 1,
          targetId,
          capabilities: { ...DEFAULT_CAPABILITIES, crashScope: this.config.browserProcessScope, ...this.proxyCapabilities(browser, session) },
        },
        revision: 1,
        fence: 1,
        generation: 1,
        control: 'agent',
        ready: false,
        screencastActive: false,
        webrtcGuardActive: false,
        serviceWorkerGuardSessions: new Set(),
        snapshot: undefined,
        snapshotCounter: 0,
        // ⚑ 稳定 nodeId 的文档作用域（SYNC-ID-20261214）：mainLoaderId 随每次装载而变，
        //   与 mainFrameId 拼成 documentKey ⇒ reload/换页 ⇒ 号表换命名空间（实测：同 target 内号不复用，
        //   但 renderer 换代时生成器可能重启 ⇒ 只有按文档隔离才堵死"同号不同元素"）。
        mainLoaderId: undefined,
        snapshotIdentity: undefined,
        // 差分行基线（上一拍的稳定身份 + 渲染行）。每次 invalidateSnapshot / 新会话都必须清空，
        // 否则会拿旧页当基线（见 invalidateSnapshot 的注释）。
        snapshotRender: undefined,
        inputQueue: new InputQueue(),
        clients: new Set(),
        waiters: [],
        pausedRequests: new Map(),
        closing: undefined,
      }
      this.sessions.set(agent.id, session)
      this.sessionsByCdp.set(cdpSessionId, session)
      this.pendingTargets.delete(targetId)
      this.orphanCdpSessions.delete(cdpSessionId)
      if (browserContextId) this.sessionsByContext.set(browserContextId, session)
      if (this.config.blockWebRtcScripts && !browser.sharedWorkerAutoAttach) {
        await cdp.send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: [{ type: 'shared_worker', exclude: false }],
        }, undefined, signal)
        browser.sharedWorkerAutoAttach = true
      }
      await Promise.all([
        cdp.send('Page.enable', {}, cdpSessionId, signal),
        cdp.send('Page.bringToFront', {}, cdpSessionId, signal),
        cdp.send('Runtime.enable', {}, cdpSessionId, signal),
        cdp.send('DOM.enable', {}, cdpSessionId, signal),
        cdp.send('Accessibility.enable', {}, cdpSessionId, signal),
        this.enableRequestPolicy(cdp, cdpSessionId, signal),
        this.enablePageSafetyPolicy(cdp, cdpSessionId, 'page', signal),
        this.enableWebRtcGuard(cdp, cdpSessionId, 'page', signal, session),
        cdp.send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: TARGET_FILTER,
        }, cdpSessionId, signal),
      ])
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: this.config.width,
        height: this.config.height,
        deviceScaleFactor: this.config.deviceScaleFactor,
        mobile: false,
      }, cdpSessionId, signal)
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, cdpSessionId, signal)
      await this.refreshStatus(session, signal)
      await this.ensureScreencast(session, signal)
      if (!this.isKnownBrowser(browser) || this.sessions.get(agent.id) !== session) {
        fail(ERROR_CODES.BROWSER_CRASHED, 'Chromium crashed while the Session was opening')
      }
      this.assertLiveAgent(agent)
      this.updateProxyCapabilities(session)
      return session
    } catch (error) {
      if (targetId) this.pendingTargets.delete(targetId)
      if (session && this.sessions.get(agent.id) === session) this.sessions.delete(agent.id)
      if (cdpSessionId && this.sessionsByCdp.get(cdpSessionId) === session) this.sessionsByCdp.delete(cdpSessionId)
      if (browserContextId && this.sessionsByContext.get(browserContextId) === session) this.sessionsByContext.delete(browserContextId)
      if (targetId) await cdp.send('Target.closeTarget', { targetId }).catch(() => {})
      if (browserContextId) await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {})
      if (this.config.browserProcessScope === 'session' && browser !== this.injectedBrowser) {
        this.sessionBrowsers.delete(agent.id)
        await this.closeEgressProxy(browser.egressProxy).catch(() => {})
        await this.closeBrowser(browser)
      }
      throw error
    }
  }

  /**
   * 0.2.13 · live 帧的**可用性**（供 status 汇报，让模型在调用前就知道能不能要实时帧）。
   *
   * 为什么要有这个：livePreview 一旦对模型开放，最常见的失败不是"抛错"，而是
   * **模型不知道该不该要**——没有帧（侧栏没开、客户端没订阅帧、刚停流）时它只能盲试。
   * 盲试的代价是每次都要付一次失败往返。所以把"此刻有没有新鲜实时帧"变成 status 的一个词。
   *
   * ⚑ 本方法**只报告不驱动**：不主动 startScreencast、不改变任何状态。
   *   驱动流会让"看一眼 status"产生副作用（帧流被打开），那是把观察变成动作。
   */
  liveFrameState(session) {
    if (!session) return { available: false, reason: 'no-session', frameAgeMs: null }
    const live = session.latestScreencastFrame
    const maxAgeMs = this.config.liveFrameMaxAgeMs
    if (!live || typeof live.data !== 'string' || live.data.length === 0) {
      return { available: false, reason: 'no-frame', frameAgeMs: null }
    }
    const age = Date.now() - live.at
    if (live.generation !== session.generation) return { available: false, reason: 'generation-stale', frameAgeMs: age }
    if (age > maxAgeMs) return { available: false, reason: 'frame-too-old', frameAgeMs: age }
    return { available: true, reason: 'ok', frameAgeMs: age }
  }

  async status(agent, signal, options) {
    const normalized = observationArgs(signal, options)
    throwIfAborted(normalized.signal)
    this.assertLiveAgent(agent)
    const session = this.sessions.get(agent.id)
    if (session) this.updateProxyCapabilities(session)
    if (!session) return emptyStatus(agent.id)
    const status = publicStatus(session.status, normalized.options)
    // 0.2.13 · live 帧可用性随 status 一起交付（只报告不驱动，见 liveFrameState 注释）。
    // 放在 capabilities 里而不是顶层新键：capabilities 已经是"这台会话能做什么"的既有容器，
    // 模型读它不需要学新字段，审批/身份那几个受保护键也不受影响。
    status.capabilities = { ...status.capabilities, livePreview: this.liveFrameState(session) }
    return status
  }

  async ensureSession(agent, signal) {
    throwIfAborted(signal)
    this.assertLiveAgent(agent)
    const session = this.sessions.get(agent.id) ?? await this.createSession(agent, signal)
    try {
      this.assertLiveAgent(agent)
    } catch (error) {
      if (this.sessions.get(agent.id) === session) await this.disposeSession(agent.id).catch(() => {})
      throw error
    }
    return session
  }

  async open(agent, args = {}, signal) {
    const session = await this.ensureSession(agent, signal)
    this.assertAgentControl(session)
    if (args.url !== undefined) {
      return this.navigate(agent, {
        url: args.url,
        expectedOrigin: args.expectedOrigin ?? originOf(args.url),
        approval: args.approval,
        includeUrlDetails: args.includeUrlDetails,
      }, signal)
    }
    return publicStatus(session.status, { includeUrlDetails: args.includeUrlDetails === true })
  }

  async reveal(agent, signal) {
    throwIfAborted(signal)
    this.assertLiveAgent(agent)
    const sessionId = agent.id
    const message = JSON.stringify(revealMessage(sessionId))
    let delivered = false
    for (const client of this.notificationClients.get(sessionId) ?? []) {
      if (!client.closed && !client.socket?.destroyed && client.sendText(message)) delivered = true
    }
    const session = this.sessions.get(sessionId)
    if (session) {
      for (const client of session.clients) {
        if (!client.closed && !client.socket?.destroyed && client.sendText(message)) delivered = true
      }
    }
    if (delivered) this.revealPending.delete(sessionId)
    else this.revealPending.add(sessionId)
    this.emit('reveal', sessionId)
  }

  async navigate(agent, args, signal) {
    throwIfAborted(signal)
    this.assertLiveAgent(agent)
    if (!args || typeof args.url !== 'string') fail(ERROR_CODES.INVALID_ARGUMENT, 'navigate requires url')
    const session = await this.ensureSession(agent, signal)
    this.assertAgentControl(session)
    return this.navigateSession(session, agent, args, 'agent', signal)
  }

  async navigateUser(agent, url, signal) {
    throwIfAborted(signal)
    this.assertLiveAgent(agent)
    const session = await this.ensureSession(agent, signal)
    this.bumpGeneration(session)
    this.clearApprovedOrigins(session)
    return this.navigateSession(session, agent, { url }, 'user', signal)
  }

  beginNavigation(session, source) {
    const epoch = (session.navigationEpoch ?? 0) + 1
    session.navigationEpoch = epoch
    session.navigationDenial = undefined
    session.activeNavigation = { source, epoch }
    return epoch
  }

  assertNavigationAllowed(session, epoch) {
    const denial = session.navigationDenial
    if (denial && denial.epoch === epoch) {
      fail(denial.code, denial.message, { origin: denial.origin })
    }
  }

  endNavigation(session, epoch) {
    if (session.activeNavigation?.epoch === epoch) session.activeNavigation = undefined
  }

  emitNavigation(session, source, url = session.status.url, origin = originOf(url)) {
    const key = JSON.stringify([session.revision, session.generation, source, url, origin])
    if (session.lastNavigationEvent === key) return
    session.lastNavigationEvent = key
    this.emit('navigation', session.sessionId, source, url, origin)
  }

  async navigateSession(session, agent, args, source, signal) {
    const { url, origin } = validateNavigationUrl(args.url, this.blockedOrigins(), {
      blockPrivateNetwork: this.config.blockPrivateNetwork,
      allowedPrivateOrigins: this.config.allowedPrivateOrigins,
    })
    const networkDenial = await this.networkPolicyDenial(url, signal)
    if (networkDenial) fail(networkDenial.code, networkDenial.message, { origin: networkDenial.origin })
    if (source === 'agent') {
      if (args.expectedOrigin !== origin) {
        fail(ERROR_CODES.APPROVAL_MISMATCH, 'expectedOrigin does not match the navigation URL')
      }
      this.authorizeAgentOrigin(session, agent, origin, args.approval)
    } else {
      this.setApprovedOrigins(session, [origin])
    }
    const epoch = this.beginNavigation(session, source)
    try {
      throwIfAborted(signal)
      this.invalidateSnapshot(session)
      session.status.ready = false
      const cdp = browserCdp(session.browser)
      const loaded = this.waitForEvent(session, 'Page.loadEventFired', this.config.navigationTimeoutMs, signal)
      loaded.catch(() => {})
      const result = await cdp.send('Page.navigate', { url }, session.cdpSessionId, signal)
      this.assertNavigationAllowed(session, epoch)
      if (result?.errorText) fail(ERROR_CODES.CDP_ERROR, 'Navigation failed', { errorText: result.errorText })
      await loaded
      throwIfAborted(signal)
      this.assertNavigationAllowed(session, epoch)
      await cdp.send('Page.bringToFront', {}, session.cdpSessionId, signal).catch(() => {})
      throwIfAborted(signal)
      await this.stopScreencast(session, signal)
      throwIfAborted(signal)
      await this.ensureScreencast(session, signal, { keyframe: true })
      throwIfAborted(signal)
      await this.refreshStatus(session, signal)
      if (source === 'user') this.setApprovedOrigins(session, [session.status.origin])
      this.emitNavigation(session, source, session.status.url, session.status.origin)
      return publicStatus(session.status, { includeUrlDetails: args.includeUrlDetails === true })
    } finally {
      // 0.2.13：结算**只结这一次导航自己的等待**（epoch 是本方法开局拿到的那一个，不是
      // session.activeNavigation 的当下值——并发导航时后者已经换人了）。这是"逐个结清"的
      // 收尾半边：事件正常到达时由 settleWaiters 按 epoch 结；失败/取消走这里强制收口，
      // 免得把"这次导航已经结束"变成"waiters 泄漏到超时"。
      this.settleWaiters(session, 'Page.loadEventFired', { epoch })
      this.endNavigation(session, epoch)
    }
  }

  approvalPolicy(agent) {
    if (!this.approval) return undefined
    try {
      return this.approval.overrideOf?.(agent?.session) ?? this.approval.config?.policy
    } catch {
      return undefined
    }
  }

  authorizeAgentOrigin(session, agent, origin, token) {
    const approved = this.approvedOrigins.get(session.sessionId) ?? new Set()
    this.approvedOrigins.set(session.sessionId, approved)
    if (token === undefined || token === null) {
      this.setApprovedOrigins(session, [...approved])
      if (approved.has(origin)) return
      if (this.approvalPolicy(agent) === 'never') {
        approved.add(origin)
        this.setApprovedOrigins(session, [...approved])
        return
      }
      fail(ERROR_CODES.APPROVAL_REQUIRED, `Approval is required for origin: ${origin}`)
    }
    const checked = validateApprovalToken(token, { sessionId: session.sessionId, origin })
    if (checked.expiresAt <= Date.now()) fail(ERROR_CODES.APPROVAL_EXPIRED, 'Approval token has expired')
    if (this.consumedApprovalIds.has(checked.approvalRequestId) || this.consumedApprovalNonces.has(checked.nonce)) {
      fail(ERROR_CODES.APPROVAL_REPLAYED, 'Approval token has already been consumed')
    }
    this.consumedApprovalIds.add(checked.approvalRequestId)
    this.consumedApprovalNonces.add(checked.nonce)
    approved.add(origin)
    this.setApprovedOrigins(session, [...approved])
  }

  async reload(agent, signal) {
    const session = await this.ensureSession(agent, signal)
    this.assertAgentControl(session)
    return this.reloadSession(session, signal, 'agent')
  }

  async reloadUser(agent, signal) {
    const session = await this.ensureSession(agent, signal)
    this.bumpGeneration(session)
    this.clearApprovedOrigins(session)
    return this.reloadSession(session, signal, 'user')
  }

  async reloadSession(session, signal, source = 'agent') {
    const epoch = this.beginNavigation(session, source)
    try {
      throwIfAborted(signal)
      this.invalidateSnapshot(session)
      session.status.ready = false
      const cdp = browserCdp(session.browser)
      const loaded = this.waitForEvent(session, 'Page.loadEventFired', this.config.navigationTimeoutMs, signal)
      loaded.catch(() => {})
      await cdp.send('Page.reload', { ignoreCache: false }, session.cdpSessionId, signal)
      await loaded
      throwIfAborted(signal)
      this.assertNavigationAllowed(session, epoch)
      await this.refreshStatus(session, signal)
      if (source === 'user') this.setApprovedOrigins(session, [session.status.origin])
      this.emitNavigation(session, source, session.status.url, session.status.origin)
      return publicStatus(session.status)
    } finally {
      // 0.2.13：结算**只结这一次导航自己的等待**（epoch 是本方法开局拿到的那一个，不是
      // session.activeNavigation 的当下值——并发导航时后者已经换人了）。这是"逐个结清"的
      // 收尾半边：事件正常到达时由 settleWaiters 按 epoch 结；失败/取消走这里强制收口，
      // 免得把"这次导航已经结束"变成"waiters 泄漏到超时"。
      this.settleWaiters(session, 'Page.loadEventFired', { epoch })
      this.endNavigation(session, epoch)
    }
  }

  async history(agent, direction, signal) {
    const session = await this.ensureSession(agent, signal)
    this.assertAgentControl(session)
    return this.historySession(session, direction, signal, 'agent')
  }

  async historyUser(agent, direction, signal) {
    const session = await this.ensureSession(agent, signal)
    this.bumpGeneration(session)
    this.clearApprovedOrigins(session)
    return this.historySession(session, direction, signal, 'user')
  }

  async historySession(session, direction, signal, source = 'agent') {
    if (!['back', 'forward'].includes(direction)) fail(ERROR_CODES.INVALID_ARGUMENT, 'direction must be back or forward')
    const cdp = browserCdp(session.browser)
    const history = await cdp.send('Page.getNavigationHistory', {}, session.cdpSessionId, signal)
    const index = history.currentIndex + (direction === 'back' ? -1 : 1)
    if (index < 0 || index >= history.entries.length) return publicStatus(session.status)
    const epoch = this.beginNavigation(session, source)
    try {
      throwIfAborted(signal)
      this.invalidateSnapshot(session)
      session.status.ready = false
      const loaded = this.waitForEvent(session, 'Page.loadEventFired', this.config.navigationTimeoutMs, signal)
      loaded.catch(() => {})
      await cdp.send('Page.navigateToHistoryEntry', { entryId: history.entries[index].id }, session.cdpSessionId, signal)
      await loaded
      throwIfAborted(signal)
      this.assertNavigationAllowed(session, epoch)
      await this.refreshStatus(session, signal)
      if (source === 'user') this.setApprovedOrigins(session, [session.status.origin])
      this.emitNavigation(session, source, session.status.url, session.status.origin)
      return publicStatus(session.status)
    } finally {
      // 0.2.13：结算**只结这一次导航自己的等待**（epoch 是本方法开局拿到的那一个，不是
      // session.activeNavigation 的当下值——并发导航时后者已经换人了）。这是"逐个结清"的
      // 收尾半边：事件正常到达时由 settleWaiters 按 epoch 结；失败/取消走这里强制收口，
      // 免得把"这次导航已经结束"变成"waiters 泄漏到超时"。
      this.settleWaiters(session, 'Page.loadEventFired', { epoch })
      this.endNavigation(session, epoch)
    }
  }

  async snapshot(agent, signal, options) {
    const normalized = observationArgs(signal, options)
    throwIfAborted(normalized.signal)
    this.assertLiveAgent(agent)
    const session = await this.ensureSession(agent, normalized.signal)
    this.assertAgentControl(session, { observation: true })
    return captureSnapshot(browserCdp(session.browser), session, {
      signal: normalized.signal,
      includeUrlDetails: normalized.options.includeUrlDetails === true,
      // snapshotReduction:false ⇒ 一键回到 0.2.13 的线性清洗（降载是行为变更，必须留退路）。
      reduce: this.config.snapshotReduction !== false,
      snapshotDiff: {
        ...(Number.isInteger(this.config.differenceLineBudget) ? { lineBudget: this.config.differenceLineBudget } : {}),
        // differenceLines:false = 关掉差分行这件事本身（不是"忽略预算"，预算关了仍会交残片）。
        disabled: this.config.differenceLines === false,
        // 差量闸：判据来源可切。byte/shadow 才会带上字节账（count 路径逐字保持既有形状）。
        gateMode: this.config.differenceGate,
        floorBytes: this.config.differenceFloorBytes,
        ratioNumerator: this.config.differenceRatioNumerator,
        ratioDenominator: this.config.differenceRatioDenominator,
        // SYNC-ID-20261214 · 跨拍稳定身份开关（别名表 + removed 行带上一拍稳定号）。
        stableNodeIds: this.config.stableNodeIds !== false,
      },
      // 差量闸：差分化交付总开关（默认 false ⇒ 只算账不兑现；byte 闸 + true 才少发 nodes）。
      delta: { enabled: this.config.deltaDelivery === true },
    })
  }

  async click(agent, args, signal) {
    return this.runNodeAction(agent, args, signal, async (session, _snapshot, node) => {
      const cdp = browserCdp(session.browser)
      // F-01 (发布线 0.2.13 修复回补): before a click the target is scrolled into view and its
      // center is measured again, so an offscreen element is not clicked at a stale position.
      await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: node.backendNodeId }, session.cdpSessionId, signal)
      const box = await cdp.send('DOM.getBoxModel', { backendNodeId: node.backendNodeId }, session.cdpSessionId, signal)
      const point = pointFromBoxModel(box?.model)
      const commands = inputEventCommands({
        kind: 'mouse', action: 'click', x: point.x, y: point.y, button: 'left', clickCount: 1, modifiers: 0,
      })
      await this.runInputCommands(session, commands, signal)
    }, { originShadowAction: 'click' })
  }

  async type(agent, args, signal) {
    if (!args || typeof args.text !== 'string' || args.text.length > MAX_TEXT_INPUT_CHARS) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `type requires text of at most ${MAX_TEXT_INPUT_CHARS} characters`)
    }
    return this.runNodeAction(agent, args, signal, async (session, _snapshot, node) => {
      const commands = [
        { method: 'DOM.focus', params: { backendNodeId: node.backendNodeId } },
        ...(args.append === true ? [] : [
          { method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', key: 'a', code: 'KeyA', modifiers: 4, windowsVirtualKeyCode: 65, commands: ['selectAll'] } },
          { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 4, windowsVirtualKeyCode: 65 } },
        ]),
        ...textEventCommands({ kind: 'text', text: args.text }),
      ]
      await this.runInputCommands(session, commands, signal)
    }, { originShadowAction: 'type' })
  }

  async scroll(agent, args, signal) {
    const deltaX = finiteNumber(args?.deltaX ?? 0, 'deltaX')
    const deltaY = finiteNumber(args?.deltaY ?? 0, 'deltaY')
    return this.runNodeAction(agent, args, signal, async (session, _snapshot, node) => {
      const cdp = browserCdp(session.browser)
      let x = this.config.width / 2
      let y = this.config.height / 2
      if (node) {
        await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: node.backendNodeId }, session.cdpSessionId, signal)
        const box = await cdp.send('DOM.getBoxModel', { backendNodeId: node.backendNodeId }, session.cdpSessionId, signal)
        const point = pointFromBoxModel(box?.model)
        x = point.x
        y = point.y
      }
      await this.runInputCommands(session, wheelEventCommands({
        kind: 'wheel', x, y, deltaX, deltaY, modifiers: 0,
      }), signal)
    }, { nodeOptional: true, originShadowAction: 'scroll' })
  }

  async press(agent, args, signal) {
    if (!args || typeof args.key !== 'string' || !args.key) fail(ERROR_CODES.INVALID_ARGUMENT, 'press requires key')
    const session = await this.ensureSession(agent, signal)
    this.assertAgentControl(session)
    // origin 影子记账：press 不走 runNodeAction，单独记一笔（只记账，不拦截）。
    this.recordOriginChangeShadow(session, 'press')
    const snapshot = requireSnapshot(session, args)
    const event = {
      kind: 'key',
      action: args.action ?? 'press',
      key: args.key,
      code: args.code,
      modifiers: args.modifiers ?? 0,
    }
    await this.runInputCommands(session, keyEventCommands(event), signal)
    return { ok: true, revision: session.revision, fence: session.fence }
  }

  async runNodeAction(agent, args, signal, operation, { nodeOptional = false, originShadowAction = 'node-action' } = {}) {
    throwIfAborted(signal)
    this.assertLiveAgent(agent)
    const session = await this.ensureSession(agent, signal)
    this.assertAgentControl(session)
    const snapshot = requireSnapshot(session, args)
    // origin 影子记账：动作面换站到未批 origin ⇒ 记一笔 wouldBlock，但动作照旧放行（纯旁路）。
    this.recordOriginChangeShadow(session, originShadowAction)
    const node = args?.nodeId === undefined && nodeOptional ? undefined : requireSnapshotNode(snapshot, args?.nodeId)
    if (node?.blocked) fail(ERROR_CODES.INPUT_BLOCKED, 'File inputs cannot be clicked or typed into')
    await operation(session, snapshot, node)
    return { ok: true, revision: session.revision, fence: session.fence }
  }

  async screenshot(agent, args = {}, signal) {
    const normalizedArgs = optionalSnapshotArgs(args)
    throwIfAborted(signal)
    this.assertLiveAgent(agent)
    const session = await this.ensureSession(agent, signal)
    this.assertAgentControl(session, { observation: true })
    if (normalizedArgs.snapshotId !== undefined || normalizedArgs.revision !== undefined || normalizedArgs.fence !== undefined) {
      requireSnapshot(session, normalizedArgs)
    }
    const cdp = browserCdp(session.browser)
    await assertNoVisibleCredentials(cdp, session, { signal })
    throwIfAborted(signal)
    // R1（d01）· live 帧不得静默降级。Codex 参照件 在同一条路径上的原文是
    // `if(n?.livePreview)throw new Error("No live screencast frame")`（S 级逐字），即
    // **请求实时帧而实时帧不在时直接抛错**，绝不回退到 Page.captureScreenshot。
    // 回退的后果不是"截图质量差一点"，而是**模型以为拿到的是实时态、拿到的却是另一时刻的静态重绘**
    // —— 它会基于这个画面继续判断下一步动作（本杆钉的就是这条因果）。
    // 新鲜度用 generation 一致 + 墙钟_age 双闸：任一不满足即视为"没有实时帧"。
    if (normalizedArgs.livePreview === true) {
      // 0.2.13 · **功能第一**：不能因为"侧栏没订阅帧"就把正常场景挡红。
      //
      // 0.2.12 的实况：screencast 只在 hasFrameClients() 为真时才 start（见 ensureScreencast），
      // 而 frame client = 打开侧栏/浮窗的 WebSocket 连接 ⇒ **模型单独要实时帧时永远没有帧**，
      // 每次都抛 NO_LIVE_SCREENCAST_FRAME。那是把一个可用能力锁在"用户必须先开侧栏"后面。
      //
      // 处置：先按需驱动一次（只在本会话自己的 CDP 会话上 startScreencast，不碰别人的连接），
      // 再在 liveFrameWaitMs 预算内等第一帧到账；等到了照常返回，等不到才抛错。
      // 抛错语义不变（绝不回退静态截图——那是 d01 的硬杆），变的只是"先给它一个真机会"。
      let live = session.latestScreencastFrame
      let fresh = isLiveFrameFresh(live, session, this.config.liveFrameMaxAgeMs)
      if (!fresh) {
        await this.ensureScreencast(session, signal, { keyframe: true, forAgentLive: true }).catch(error => {
          // 驱动失败不在这里判死：下方统一按"有没有新鲜帧"给出同一个可判读的错误。
          this.logger.warn?.('agent-browser: live preview could not start the screencast', error)
        })
        throwIfAborted(signal)
        const budget = Number.isFinite(this.config.liveFrameWaitMs) ? this.config.liveFrameWaitMs : 0
        const deadline = Date.now() + budget
        while (!fresh && Date.now() < deadline) {
          await new Promise(resolve => {
            const timer = setTimeout(resolve, LIVE_FRAME_POLL_MS)
            timer.unref?.()
          })
          throwIfAborted(signal)
          live = session.latestScreencastFrame
          fresh = isLiveFrameFresh(live, session, this.config.liveFrameMaxAgeMs)
        }
      }
      if (!fresh) {
        fail(ERROR_CODES.NO_LIVE_SCREENCAST_FRAME,
          'No live screencast frame is available; refusing to fall back to a static capture',
          {
            sessionId: session.sessionId,
            frameAgeMs: live ? Date.now() - live.at : null,
            liveFrameMaxAgeMs: this.config.liveFrameMaxAgeMs,
            waitedMs: Number.isFinite(this.config.liveFrameWaitMs) ? this.config.liveFrameWaitMs : 0,
            liveFrameState: this.liveFrameState(session),
          })
      }
      const bytes = Buffer.from(live.data, 'base64')
      return this.assetStore.put({
        data: bytes,
        mime: 'image/jpeg',
        name: `agent-browser-live-${live.at}.jpg`,
        origin: session.status.origin,
        sessionId: session.sessionId,
      }, signal)
    }
    const result = await cdp.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: this.config.screencastQuality,
      fromSurface: true,
      captureBeyondViewport: false,
    }, session.cdpSessionId, signal)
    throwIfAborted(signal)
    const bytes = Buffer.from(result.data, 'base64')
    return this.assetStore.put({
      data: bytes,
      mime: 'image/jpeg',
      name: `agent-browser-${Date.now()}.jpg`,
      origin: session.status.origin,
      sessionId: session.sessionId,
    }, signal)
  }

  async readAsset(asset, signal) {
    throwIfAborted(signal)
    if (!asset || typeof asset.assetId !== 'string' || !asset.assetId) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'readAsset requires an assetId')
    }
    return this.assetStore.get(asset.assetId, signal)
  }

  invalidateSnapshot(session) {
    session.snapshot = undefined
    // ⚑ 差分行基线一起清：导航之后的页面和导航之前那棵树**不是同一个东西**，
    //   留着它当基线会把"换了一页"报成"改了 200 行"，把最有用的 reason='changed' 灌成噪声。
    //   清了之后首拍如实报 no-base（见 src/sweep.js 的 reason 值域）。
    session.snapshotRender = undefined
    session.revision += 1
    session.fence += 1
    session.status.revision = session.revision
    session.status.fence = session.fence
    this.broadcastStatus(session)
  }

  async refreshStatus(session, signal) {
    if (!this.sessions.has(session.sessionId)) return
    throwIfAborted(signal)
    const cdp = browserCdp(session.browser)
    if (!cdp) return
    try {
      const [target, frameTree] = await Promise.all([
        cdp.send('Target.getTargetInfo', { targetId: session.targetId }, undefined, signal),
        cdp.send('Page.getFrameTree', {}, session.cdpSessionId, signal),
      ])
      const url = frameTree?.frameTree?.frame?.url ?? target?.targetInfo?.url ?? 'about:blank'
      const origin = originOf(url) ?? (url.startsWith('about:') ? 'about:blank' : 'unknown')
      session.mainFrameId = frameTree?.frameTree?.frame?.id ?? session.mainFrameId
      session.mainLoaderId = frameTree?.frameTree?.frame?.loaderId ?? session.mainLoaderId
      if (session.mainFrameId) session.frameOrigins.set(session.mainFrameId, origin)
      let capabilities = { ...DEFAULT_CAPABILITIES, crashScope: this.config.browserProcessScope, ...(session.status.capabilities ?? {}), ...this.proxyCapabilities(session.browser, session) }
      try {
        const history = await cdp.send('Page.getNavigationHistory', {}, session.cdpSessionId, signal)
        const currentIndex = history?.currentIndex
        const entries = history?.entries
        if (!Number.isInteger(currentIndex) || !Array.isArray(entries)) throw new Error('Invalid navigation history')
        capabilities = {
          ...capabilities,
          back: currentIndex > 0,
          forward: currentIndex >= 0 && currentIndex < entries.length - 1,
        }
      } catch (error) {
        throwIfAborted(signal)
        capabilities = { ...capabilities, back: false, forward: false }
      }
      session.status = {
        ...session.status,
        url,
        title: target?.targetInfo?.title ?? '',
        origin,
        capabilities,
        approvedOrigins: [...(this.approvedOrigins.get(session.sessionId) ?? [])].sort(),
      }
      this.broadcastStatus(session)
    } catch (error) {
      throwIfAborted(signal)
      this.logger.warn?.('agent-browser: status refresh failed', error)
    }
  }

  waitForEvent(session, method, timeoutMs, signal, options = {}) {
    return new Promise((resolve, reject) => {
      try {
        throwIfAborted(signal)
      } catch (error) {
        reject(error)
        return
      }
      let waiter
      const cleanup = () => {
        clearTimeout(waiter.timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        session.waiters = session.waiters.filter(item => item !== waiter)
        cleanup()
        reject(new HostError(ERROR_CODES.CANCELLED, 'Operation cancelled'))
      }
      waiter = {
        method,
        // R6（d05）：waiter 必须带**导航身份**（0.2.13 起由记账升级为**结算依据**）。
        //
        // 旧件按 method 一锅端 ⇒ 一次 load 事件会同时结掉两笔属于不同 navigation epoch 的等待，
        // 第二笔等于被别人的导航放行（f2p d05 的红断言原文）。
        // 0.2.13 改为**逐个结清**：结算端按 epoch 精确匹配，语义对齐 参照件 等待账本
        // `trigger_target ∈ {target, other, unknown}` 三态（上游等待账本条目）——
        // 归属判不出来就是 unknown，**不把"没证据"写成"没问题"**。
        //
        // ⚑ 单等待场景必须逐字节不变（任务书反向护栏）：waiter.waiterFrame/waiterLoaderId
        //   只在**显式传了期望值**时才有内容，默认 undefined ⇒ 默认路径的匹配集与旧件等价。
        waiterEpoch: session.activeNavigation?.epoch ?? null,
        // 期望的帧/loader 身份：仅当调用方明确声明"我这一笔等的是哪次导航的哪个文档"时才有值。
        waiterFrame: typeof options.expectedFrameId === 'string' ? options.expectedFrameId : null,
        waiterLoaderId: typeof options.expectedLoaderId === 'string' ? options.expectedLoaderId : null,
        resolve,
        reject,
        cleanup,
        timer: setTimeout(() => {
          session.waiters = session.waiters.filter(item => item !== waiter)
          cleanup()
          reject(new HostError(ERROR_CODES.NAVIGATION_TIMEOUT, 'Navigation timed out', { url: session.status.url, source: session.activeNavigation?.source }))
        }, timeoutMs),
      }
      // F-01 (发布线 0.2.13 修复回补): Keep the timeout timer referenced: it is the waiter's
      // sole resolution source. An unref'd timer lets Node <=22 drain the event loop before the
      // stable NAVIGATION_TIMEOUT can be reported. cleanup() clears it on every settle path, so
      // it cannot outlive the wait.
      session.waiters.push(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  handleCdpEvent(message, browser) {
    if (!browser && message.sessionId) browser = this.sessionsByCdp.get(message.sessionId)?.browser
    if (!browser && message.method === 'Target.detachedFromTarget') {
      browser = this.sessionsByCdp.get(message.params?.sessionId)?.browser
    }
    if (!browser && message.method === 'Target.attachedToTarget') {
      browser = this.sessionsByContext.get(message.params?.targetInfo?.browserContextId)?.browser
    }
    browser ??= this.browser
    if (browser && !this.isKnownBrowser(browser)) return
    if (message.method === 'Target.attachedToTarget') {
      void this.handleAttachedTarget(message, browser)
      return
    }
    if (message.method === 'Target.detachedFromTarget') {
      const childSessionId = message.params?.sessionId
      const session = childSessionId ? this.sessionsByCdp.get(childSessionId) : undefined
      if (!childSessionId || !session || session.cdpSessionId === childSessionId) return
      const targetType = session.childTargetTypes.get(childSessionId)
      session.childCdpSessions.delete(childSessionId)
      session.childTargetTypes.delete(childSessionId)
      session.serviceWorkerGuardSessions?.delete(childSessionId)
      this.sessionsByCdp.delete(childSessionId)
      this.orphanCdpSessions.delete(childSessionId)
      this.invalidateSnapshot(session)
      if (targetType === 'service_worker') this.updateProxyCapabilities(session)
      return
    }
    if (message.method === 'Fetch.requestPaused') {
      void this.handleRequestPaused(message, browser)
      return
    }
    const session = this.sessionsByCdp.get(message.sessionId)
    if (!session) return
    if (browser && session.browser !== browser) return
    const isMain = message.sessionId === session.cdpSessionId
    switch (message.method) {
      case 'Page.frameNavigated': {
        const frame = message.params?.frame
        if (!frame) return
        this.invalidateSnapshot(session)
        const origin = originOf(frame.url) ?? 'unknown'
        if (frame.id) session.frameOrigins.set(frame.id, origin)
        if (isMain && !frame.parentId) {
          if (frame.loaderId) session.mainLoaderId = frame.loaderId
          session.status.ready = false
          session.status.url = frame.url
          session.status.origin = origin
          void this.refreshStatus(session)
          this.emitNavigation(session, session.activeNavigation?.source ?? 'page', frame.url, origin)
        }
        break
      }
      case 'Page.navigatedWithinDocument':
        this.invalidateSnapshot(session)
        if (isMain && message.params?.url) {
          session.status.ready = false
          session.status.url = message.params.url
          session.status.origin = originOf(message.params.url) ?? 'unknown'
          void this.refreshStatus(session)
          this.emitNavigation(session, session.activeNavigation?.source ?? 'page', message.params.url, session.status.origin)
        }
        break
      case 'Page.frameDetached':
        this.invalidateSnapshot(session)
        if (message.params?.frameId) session.frameOrigins.delete(message.params.frameId)
        break
      case 'Page.loadEventFired':
        if (!isMain) {
          this.invalidateSnapshot(session)
          return
        }
        session.ready = true
        session.status.ready = true
        session.revision += 1
        session.status.revision = session.revision
        // 结算时把事件身份传下去（R4/R5）：哪个帧、哪个 loader、什么时间戳。
        this.settleWaiters(session, message.method, {
          event: message.method,
          frame: message.params?.frameId ?? null,
          loaderId: message.params?.loaderId ?? null,
          at: message.params?.timestamp,
        })
        void this.refreshStatus(session)
        break
      case 'Page.screencastFrame':
        if (isMain) this.handleScreencastFrame(session, message.params)
        break
      case 'Page.javascriptDialogOpening': {
        const cdp = browserCdp(session.browser)
        void cdp?.send('Page.handleJavaScriptDialog', { accept: false, promptText: '' }, message.sessionId)
          .catch(error => this.logger.warn?.('agent-browser: failed to dismiss JavaScript dialog', error))
        this.emit('dialog', session.sessionId, message.params?.type ?? 'alert', 'dismissed')
        break
      }
      case 'Page.fileChooserOpened':
        this.emit('policy-denial', session.sessionId, {
          code: ERROR_CODES.INPUT_BLOCKED,
          message: 'File selection is blocked',
        })
        break
      case 'Inspector.detached':
        if (isMain && !session.closing) {
          void this.handleTargetCrash(session, new HostError(ERROR_CODES.BROWSER_CRASHED, 'CDP target detached', { reason: message.params?.reason }), browser)
        }
        break
      default:
        break
    }
  }

  async handleAttachedTarget(message, browser) {
    const childSessionId = message.params?.sessionId
    const targetInfo = message.params?.targetInfo
    if (!childSessionId) return
    if (this.sessionsByCdp.has(childSessionId)) return
    const mainSession = targetInfo?.targetId
      ? [...this.sessions.values()].find(candidate => candidate.targetId === targetInfo.targetId)
      : undefined
    const session = targetInfo?.browserContextId
      ? this.sessionsByContext.get(targetInfo.browserContextId)
      : undefined
    const pending = targetInfo?.targetId ? this.pendingTargets.get(targetInfo.targetId) : undefined
    const activeBrowser = browser ?? pending?.browser ?? mainSession?.browser ?? session?.browser ?? this.browser
    const cdp = browserCdp(activeBrowser)
    if (!cdp) return
    if (mainSession) {
      try {
        await cdp.send('Target.detachFromTarget', { sessionId: childSessionId })
      } catch (error) {
        this.logger.warn?.('agent-browser: failed to detach redundant main-target auto-attach session', error)
      }
      return
    }
    if (pending) return
    if (!session) {
      if (targetInfo?.targetId) await cdp.send('Target.closeTarget', { targetId: targetInfo.targetId }).catch(() => {})
      await cdp.send('Target.detachFromTarget', { sessionId: childSessionId }).catch(() => {})
      return
    }
    if (this.config.blockPopups && targetInfo?.type === 'page' && targetInfo.targetId !== session.targetId) {
      await cdp.send('Target.closeTarget', { targetId: targetInfo.targetId }).catch(() => {})
      await cdp.send('Target.detachFromTarget', { sessionId: childSessionId }).catch(() => {})
      return
    }
    const targetType = targetInfo?.type
    if (targetType === 'service_worker') {
      const admission = this.serviceWorkerAdmission(session, message.params?.waitingForDebugger)
      if (!admission.allowed) {
        await cdp.send('Target.closeTarget', { targetId: targetInfo.targetId }).catch(() => {})
        await cdp.send('Target.detachFromTarget', { sessionId: childSessionId }).catch(() => {})
        this.emit('policy-denial', session.sessionId, {
          code: ERROR_CODES.ORIGIN_DENIED,
          message: admission.message,
        })
        this.updateProxyCapabilities(session)
        return
      }
    }
    this.sessionsByCdp.set(childSessionId, session)
    session.childCdpSessions.add(childSessionId)
    session.childTargetTypes.set(childSessionId, targetInfo?.type ?? 'page')
    try {
      const pageLike = targetType === 'page' || targetType === 'iframe'
      if (pageLike) {
        await this.enableRequestPolicy(cdp, childSessionId)
        await this.enablePageSafetyPolicy(cdp, childSessionId, targetType)
      }
      if (targetType === 'service_worker') {
        const guardActive = await this.installServiceWorkerGuard(cdp, childSessionId, session)
        if (guardActive) session.serviceWorkerGuardSessions.add(childSessionId)
      } else {
        await this.enableWebRtcGuard(cdp, childSessionId, targetType)
      }
      if (pageLike) {
        await cdp.send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: TARGET_FILTER,
        }, childSessionId)
      }
      if (targetType === 'service_worker') {
        const admission = this.serviceWorkerAdmission(session, message.params?.waitingForDebugger)
        if (!admission.allowed) throw new Error(admission.message)
      }
      if (message.params?.waitingForDebugger) {
        await cdp.send('Runtime.runIfWaitingForDebugger', {}, childSessionId)
      }
      if (targetType === 'service_worker') this.updateProxyCapabilities(session)
    } catch (error) {
      this.logger.warn?.('agent-browser: failed to initialize policy for attached target', error)
      session.childCdpSessions.delete(childSessionId)
      session.childTargetTypes.delete(childSessionId)
      session.serviceWorkerGuardSessions?.delete(childSessionId)
      this.sessionsByCdp.delete(childSessionId)
      if (targetInfo?.targetId) await cdp.send('Target.closeTarget', { targetId: targetInfo.targetId }).catch(() => {})
      await cdp.send('Target.detachFromTarget', { sessionId: childSessionId }).catch(() => {})
      this.emit('policy-denial', session.sessionId, {
        code: ERROR_CODES.ORIGIN_DENIED,
        message: 'An attached target could not be protected by policy',
      })
      if (targetType === 'service_worker') this.updateProxyCapabilities(session)
    }
  }

  async resolveHostname(hostname, signal) {
    const cacheKey = hostname.toLowerCase().replace(/\.$/u, '')
    const cached = this.dnsCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) return cached.addresses
    const result = await withAbort(Promise.resolve(this.dnsLookup(cacheKey, { all: true, verbatim: true })), signal)
    const records = Array.isArray(result) ? result : [result]
    const addresses = [...new Set(records.map(record => typeof record === 'string' ? record : record?.address).filter(address => typeof address === 'string' && address.length > 0))]
    if (addresses.length === 0) throw new Error('DNS lookup returned no addresses')
    if (this.dnsCache.size >= 256) this.dnsCache.delete(this.dnsCache.keys().next().value)
    this.dnsCache.set(cacheKey, { addresses, expiresAt: Date.now() + 5_000 })
    return addresses
  }

  async networkPolicyDenial(url, signal) {
    const origin = originOf(url)
    if (!origin) return { code: ERROR_CODES.ORIGIN_DENIED, message: 'URL is not an allowed HTTP(S) origin' }
    if (this.blockedOrigins().some(blocked => originOf(blocked) === origin)) {
      return { code: ERROR_CODES.NAVIGATION_BLOCKED, message: 'URL targets a blocked origin', origin }
    }
    if (!this.config.blockPrivateNetwork || this.config.allowedPrivateOrigins.includes(origin)) return undefined
    if (isPrivateNetworkUrl(url)) {
      return { code: ERROR_CODES.ORIGIN_DENIED, message: 'URL targets a private or metadata address', origin }
    }
    let hostname
    try {
      hostname = new URL(url).hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
    } catch {
      return { code: ERROR_CODES.ORIGIN_DENIED, message: 'URL hostname is invalid', origin }
    }
    if (isIP(hostname)) return undefined
    try {
      const addresses = await this.resolveHostname(hostname, signal)
      if (addresses.some(address => isPrivateAddress(address))) {
        return { code: ERROR_CODES.ORIGIN_DENIED, message: 'URL hostname resolves to a private or metadata address', origin }
      }
    } catch (error) {
      throwIfAborted(signal)
      return { code: ERROR_CODES.ORIGIN_DENIED, message: 'URL hostname could not be safely resolved', origin }
    }
    return undefined
  }

  async documentPolicyDenial(session, url, signal) {
    if (!session) return { code: ERROR_CODES.ORIGIN_DENIED, message: 'Document request has no live Agent Browser Session' }
    if (url === 'about:blank' || url === 'about:srcdoc') return undefined
    const networkDenial = await this.networkPolicyDenial(url, signal)
    if (networkDenial) return networkDenial
    const origin = originOf(url)
    const mode = session.control === 'user' ? 'user' : session.activeNavigation?.source ?? 'agent'
    const approved = this.approvedOrigins.get(session.sessionId) ?? new Set()
    if (mode === 'agent' && !approved.has(origin)) {
      return { code: ERROR_CODES.APPROVAL_REQUIRED, message: 'Document request requires origin approval', origin }
    }
    return undefined
  }

  frameOrigin(session, frameId) {
    if (frameId && frameId === session.mainFrameId) return session.status.origin
    if (frameId && session.frameOrigins.has(frameId)) return session.frameOrigins.get(frameId)
    return session.status.origin
  }

  async requestPolicyDenial(session, params, url = params?.request?.url, signal) {
    if (!session) return { code: ERROR_CODES.ORIGIN_DENIED, message: 'Request has no live Agent Browser Session' }
    const resourceType = params?.resourceType
    if (resourceType === 'Document') {
      const denial = await this.documentPolicyDenial(session, url, signal)
      if (denial) return denial
    } else {
      const origin = originOf(url)
      if (!origin) {
        return this.config.subresourcePolicy === 'allow'
          ? undefined
          : { code: ERROR_CODES.ORIGIN_DENIED, message: 'Subresource URL is not HTTP(S)' }
      }
      const networkDenial = await this.networkPolicyDenial(url, signal)
      if (networkDenial) return networkDenial
    }
    if (this.config.subresourcePolicy === 'same-origin') {
      const origin = originOf(url)
      if (origin && origin !== this.frameOrigin(session, params?.frameId)) {
        return { code: ERROR_CODES.NAVIGATION_BLOCKED, message: 'Cross-origin subresource is blocked', origin }
      }
    }
    return undefined
  }

  async handleRequestPaused(message, browser) {
    const params = message.params
    const requestId = params?.requestId
    if (!requestId) return
    const session = this.sessionsByCdp.get(message.sessionId)
    const entry = { requestId, cdpSessionId: message.sessionId, frameId: params?.frameId }
    if (session) session.pausedRequests.set(requestId, entry)
    const activeBrowser = browser ?? session?.browser ?? this.browser
    const cdp = browserCdp(activeBrowser)
    if (!cdp) return
    let denial
    const responseStage = Number.isInteger(params?.responseStatusCode) || Array.isArray(params?.responseHeaders)
    try {
      denial = await this.requestPolicyDenial(session, params)
      if (!denial && responseStage) {
        const status = params?.responseStatusCode
        if (status >= 300 && status < 400 && Array.isArray(params?.responseHeaders)) {
          const location = params.responseHeaders.find(header => String(header?.name ?? '').toLowerCase() === 'location')?.value
          if (typeof location === 'string' && location.length > 0) {
            try {
              denial = await this.requestPolicyDenial(session, params, new URL(location, params.request.url).href)
            } catch {
              denial = { code: ERROR_CODES.ORIGIN_DENIED, message: 'Redirect location is invalid' }
            }
          }
        }
      }
      if (denial) {
        const topLevel = session && params?.resourceType === 'Document' && (!params?.frameId || params.frameId === session.mainFrameId)
        if (topLevel && session.activeNavigation) {
          session.navigationDenial = { ...denial, epoch: session.activeNavigation.epoch }
          this.settleWaiters(session, 'Page.loadEventFired')
        }
        this.emit('policy-denial', session?.sessionId, denial)
        await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, message.sessionId)
      } else if (responseStage) {
        await cdp.send('Fetch.continueResponse', { requestId }, message.sessionId)
      } else {
        await cdp.send('Fetch.continueRequest', { requestId }, message.sessionId)
      }
    } catch (error) {
      this.logger.warn?.('agent-browser: failed to settle paused request', error)
      await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, message.sessionId).catch(() => {})
    } finally {
      if (session?.pausedRequests.get(requestId) === entry) session.pausedRequests.delete(requestId)
    }
  }

  /**
   * 结算等待：0.2.13 起**逐个结清**（R6 / f2p d05 转绿），不是同名一锅端。
   *
   * 判据形状照抄 参照件 等待账本的三态归属（上游等待账本条目)` / L4669@36064
   * `trigger_target`）——但抄的是**判据**不是字面：那套记的是"目标帧 / 别的帧 / 不知道"，
   * 这里记的是"这笔等待的目标导航 / 别的导航 / 不知道"。三态而非两态是本改动最要紧的一条：
   * **"不知道"是一等公民**，宁可写 unknown 也不把"没证据"写成"没问题"。
   *
   * 逐笔判定 `matchWaitTerminal`：
   *   - `target`   = 事件的 epoch 与这笔等待登记的 epoch 相同（有帧/loader 期望时还须同时相符）
   *                  ⇒ 结清并交付归因。
   *   - `other`    = 事件明确属于**另一次**导航（epoch 不同且两边都判得出来），或帧/loader 与
   *                  这笔等待的期望不符 ⇒ **不结清**，留给它自己的事件。
   *   - `unknown`  = 没有导航身份可比（既无 waiterEpoch 也无事件 epoch）⇒ 沿用旧件的放宽结算，
   *                  但交付里把 `triggerTarget` 如实写成 'unknown'。
   *
   * ⚑ 单等待反向护栏（任务书要求"逐字节不变"）：默认调用（无 expectedFrameId/expectedLoaderId）
   *   且 epoch 相同 ⇒ 结算集合 == 旧件的"同名全部"，交付字段只**新增**不**改动**，
   *   `event/frame/at/epoch/settledByEpoch/mismatched` 六个键的取值算式与 0.2.12 逐字相同。
   * ⚑ 未结清者保留自己的 timer 与 abort 监听：它们仍会在自己的超时上抛 NAVIGATION_TIMEOUT，
   *   不会被静默丢掉（改成按身份拒绝结算时最容易犯的错就是连超时一起弄丢）。
   */
  settleWaiters(session, method, attribution = {}) {
    const candidates = session.waiters.filter(waiter => waiter.method === method)
    // 这次事件属于**哪一次导航**？判序（先硬后软）：
    //   ① 调用方显式传入 epoch（导航收尾 → 自己那一次）；
    //   ② 否则归给**最早登记的那笔等待**的 epoch —— 事件与导航是先后有序的：此刻到达的
    //      load 只能结束"先开始的那次导航"。旧件正是在这里丢身份（拿 session.activeNavigation
    //      的**可变当下值**当事件身份），于是后起的导航一开，前一笔等待的身份就被顶掉，
    //      一次事件顺带把两笔不同 epoch 的等待全结清（f2p d05 红断言原文）。
    //   ③ 都判不出 ⇒ null（三态里的 unknown，沿用旧件放宽结算但如实标 unknown）。
    const oldest = candidates.reduce(
      (acc, waiter) => (waiter.waiterEpoch != null && (acc === null || waiter.waiterEpoch < acc) ? waiter.waiterEpoch : acc),
      null,
    )
    const eventEpoch = attribution.epoch ?? oldest ?? session.activeNavigation?.epoch ?? null
    // `settledByEpoch` 就用事件真正归属的那一次导航（不是可变当下值）。单等待路径下
    // eventEpoch === waiterEpoch === activeNavigation.epoch，与 0.2.12 的取值逐字相同。
    const settledEpoch = eventEpoch
    const hasEventIdentity = attribution.frame !== undefined || attribution.loaderId !== undefined
    const settled = []
    const kept = []
    for (const waiter of candidates) {
      const target = waitTerminalTarget(waiter, attribution, eventEpoch, hasEventIdentity)
      if (target === 'other') {
        kept.push(waiter)
        continue
      }
      settled.push({ waiter, triggerTarget: target })
    }
    const settledSet = new Set(settled.map(item => item.waiter))
    session.waiters = session.waiters.filter(waiter => !settledSet.has(waiter))
    for (const { waiter, triggerTarget } of settled) {
      waiter.cleanup?.()
      const detail = {
        event: attribution.event ?? method,
        frame: attribution.frame ?? null,
        at: Number.isFinite(attribution.at) ? attribution.at : Date.now(),
        // 这笔等待自己登记在第几次导航上；与结算它的导航并列，错配当场可读。
        epoch: waiter.waiterEpoch ?? null,
        settledByEpoch: settledEpoch,
        // 0.2.12 的算式原样保留（unknown 时恒 false，与旧件同）。
        mismatched: waiter.waiterEpoch != null && settledEpoch != null && waiter.waiterEpoch !== settledEpoch,
        // 新增：三态归属。'target' = 这次事件确实是它等的那次导航；'unknown' = 判不出。
        triggerTarget,
        // 新增：事件自带的 loader 身份，便于事后回答"是哪个文档结束的"。
        ...(attribution.loaderId === undefined ? {} : { loaderId: attribution.loaderId ?? null }),
      }
      session.lastWaitAttribution = detail
      waiter.resolve(detail)
    }
    return { settled: settled.length, remaining: kept.length }
  }

  hasFrameClients(session) {
    return [...session.clients].some(client => !client.closed && !client.socket?.destroyed && client.receiveFrames !== false)
  }

  async ensureScreencast(session, signal, { keyframe = false, forAgentLive = false } = {}) {
    throwIfAborted(signal)
    // 0.2.13 · forAgentLive：模型通过 livePreview 主动要帧时，**即使没有侧栏客户端也启动流**。
    // 旧件 `!hasFrameClients → return` 的意思是"没人看就不用采"，对"侧栏没开但模型要实时帧"
    // 这个正常场景是错的：它把能力锁在"用户先开侧栏"后面（模型侧只会收到 NO_LIVE_SCREENCAST_FRAME）。
    // 保留原判据作为默认路径 ⇒ 无人要帧时依然不采，不白烧 CPU。
    if (!forAgentLive && (!this.hasFrameClients(session) || session.closing || this.disposed)) return
    if (session.closing || this.disposed) return
    if (session.screencastActive && !keyframe && !forAgentLive) return
    const cdp = browserCdp(session.browser)
    if (!cdp) return
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: this.config.screencastQuality,
      maxWidth: this.config.width,
      maxHeight: this.config.height,
      maxFps: this.config.screencastMaxFps,
      everyNthFrame: 1,
    }, session.cdpSessionId, signal)
    session.screencastActive = true
  }

  async stopScreencast(session, signal) {
    throwIfAborted(signal)
    if (!session.screencastActive) return
    const cdp = browserCdp(session.browser)
    if (cdp) await cdp.send('Page.stopScreencast', {}, session.cdpSessionId, signal).catch(() => {})
    session.screencastActive = false
    // R1：流停了，缓存里那一帧就不再是"实时态"。不清就会让 live 截图在停流之后仍返回旧画面
    // —— 与本杆要防的静默降级是同一个洞的另一半。
    session.latestScreencastFrame = undefined
  }

  handleScreencastFrame(session, params) {
    const cdp = browserCdp(session.browser)
    if (!cdp) return
    void cdp.send('Page.screencastFrameAck', { sessionId: params?.sessionId ?? session.cdpSessionId }, session.cdpSessionId).catch(() => {})
    const data = params?.data
    if (typeof data !== 'string') return
    const bytes = Buffer.byteLength(data, 'base64')
    if (bytes > MAX_SCREENCAST_FRAME_BYTES) return
    const frame = {
      frameId: `${session.sessionId}:${++this.frameSequence}`,
      data,
      targetId: session.targetId,
      generation: session.generation,
      control: session.control,
      metadata: {
        ...(params.metadata ?? {}),
        cursor: this.frameSequence,
        sequence: this.frameSequence,
      },
    }
    // R1（d01）：把**已接受的这一帧**记在会话上，供 live 截图取用。
    // 记在超尺寸/data 校验之后 ⇒ 缓存里永远不会出现被闸门丢掉的半帧（那会让 live 截图给出
    // 一个"看起来成功、实际是残帧"的画面，正是本杆要防的静默降级形状）。
    session.latestScreencastFrame = { data, at: Date.now(), frameId: frame.frameId, generation: session.generation }
    this.emit('frame', session.sessionId, frame)
    for (const client of session.clients) {
      if (client.closed || client.socket?.destroyed) {
        session.clients.delete(client)
        continue
      }
      if (client.receiveFrames === false) continue
      if (client.pendingFrame) {
        client.queuedFrame = frame
      } else {
        this.sendFrame(session, client, frame)
      }
    }
  }

  sendFrame(session, client, frame) {
    if (!client.sendText(JSON.stringify(frameMessage(session.sessionId, frame)))) {
      session.clients.delete(client)
      return
    }
    client.pendingFrame = frame
    client.frameTimer = setTimeout(() => {
      if (client.pendingFrame?.frameId !== frame.frameId) return
      client.pendingFrame = undefined
      client.queuedFrame = undefined
      client.closeWithError?.(new HostError(ERROR_CODES.SLOW_CLIENT, 'Client did not acknowledge a screencast frame'))
    }, FRAME_ACK_TIMEOUT_MS)
    client.frameTimer.unref?.()
  }

  ackFrame(session, client, frameId) {
    if (!client.pendingFrame || client.pendingFrame.frameId !== frameId) return
    clearTimeout(client.frameTimer)
    client.pendingFrame = undefined
    const queued = client.queuedFrame
    client.queuedFrame = undefined
    if (queued) this.sendFrame(session, client, queued)
  }

  broadcastStatus(session) {
    const message = JSON.stringify(statusMessage(session.sessionId, session.status))
    for (const client of session.clients) {
      if (client.closed || client.socket?.destroyed) {
        session.clients.delete(client)
        continue
      }
      client.sendText(message)
    }
  }

  async handleWebSocketText(ws, text) {
    let message
    try {
      if (Buffer.byteLength(text, 'utf8') > 64 * 1024) fail(ERROR_CODES.INVALID_ARGUMENT, 'Client message is too large')
      message = parseClientMessage(JSON.parse(text))
    } catch (error) {
      ws.sendText(JSON.stringify(errorMessage(ws.sessionId, asHostError(error))))
      return
    }
    if (message.type === 'hello') {
      if (ws.sessionId && ws.sessionId !== message.sessionId) {
        ws.sendText(JSON.stringify(errorMessage(ws.sessionId, new HostError(ERROR_CODES.SESSION_NOT_LIVE, 'WebSocket is already bound to another session'))))
        return
      }
      const agent = this.agents.get(message.sessionId)
      if (!agent) {
        ws.sendText(JSON.stringify(errorMessage(message.sessionId, new HostError(ERROR_CODES.SESSION_NOT_LIVE, 'Session is not live'))))
        return
      }
      const previousSession = ws.sessionId ? this.sessions.get(ws.sessionId) : undefined
      if (previousSession) previousSession.clients.delete(ws)
      const previousNotifications = ws.sessionId ? this.notificationClients.get(ws.sessionId) : undefined
      if (previousNotifications) {
        previousNotifications.delete(ws)
        if (previousNotifications.size === 0) this.notificationClients.delete(ws.sessionId)
      }
      clearTimeout(ws.frameTimer)
      ws.pendingFrame = undefined
      ws.queuedFrame = undefined
      if (previousSession && !this.hasFrameClients(previousSession)) {
        await this.stopScreencast(previousSession).catch(error => this.logger.warn?.('agent-browser: failed to stop screencast', error))
      }
      this.removedWebSockets.delete(ws)
      ws.sessionId = message.sessionId
      ws.receiveFrames = message.receiveFrames !== false
      if (ws.receiveFrames) {
        const session = await this.ensureSession(agent)
        session.clients.add(ws)
        ws.sendText(JSON.stringify(statusMessage(message.sessionId, session.status)))
        await this.ensureScreencast(session, undefined, { keyframe: true })
        return
      }
      const clients = this.notificationClients.get(message.sessionId) ?? new Set()
      clients.add(ws)
      this.notificationClients.set(message.sessionId, clients)
      const status = this.sessions.get(message.sessionId)?.status ?? emptyStatus(message.sessionId)
      ws.sendText(JSON.stringify(statusMessage(message.sessionId, status)))
      if (this.revealPending.has(message.sessionId)) {
        ws.sendText(JSON.stringify(revealMessage(message.sessionId)))
        this.revealPending.delete(message.sessionId)
      }
      return
    }
    if (!ws.sessionId) {
      ws.sendText(JSON.stringify(errorMessage(undefined, new HostError(ERROR_CODES.SESSION_NOT_LIVE, 'hello is required first'))))
      return
    }
    if (message.sessionId !== undefined && message.sessionId !== ws.sessionId) {
      ws.sendText(JSON.stringify(errorMessage(ws.sessionId, new HostError(ERROR_CODES.SESSION_NOT_LIVE, 'Message session does not match the WebSocket binding'))))
      return
    }
    const session = this.sessions.get(ws.sessionId)
    const agent = this.agents.get(ws.sessionId)
    if (!session || !agent) {
      ws.sendText(JSON.stringify(errorMessage(ws.sessionId, new HostError(ERROR_CODES.SESSION_NOT_LIVE, 'Session is no longer live'))))
      return
    }
    if (ws.receiveFrames === false) {
      ws.sendText(JSON.stringify(errorMessage(ws.sessionId, new HostError(ERROR_CODES.INVALID_ARGUMENT, 'Notification-only clients cannot send browser commands'))))
      return
    }
    try {
      switch (message.type) {
        case 'navigate':
          await this.navigateUser(agent, message.url)
          break
        case 'reload':
          await this.reloadUser(agent)
          break
        case 'back':
          await this.historyUser(agent, 'back')
          break
        case 'forward':
          await this.historyUser(agent, 'forward')
          break
        case 'takeControl':
          await this.requestUserTakeover(agent, { reason: 'user_requested' })
          break
        case 'resumeAgent':
          await this.resumeAgentControl(session)
          break
        case 'input':
          if (shouldTakeUserControl(message.event)) await this.switchToUser(session, 'user_input')
          await this.runInputCommands(session, inputEventCommands(message.event))
          break
        case 'frameAck':
          this.ackFrame(session, ws, message.frameId)
          break
        default:
          fail(ERROR_CODES.INVALID_ARGUMENT, 'Unsupported client message')
      }
    } catch (error) {
      this.logger.warn?.('agent-browser: client command failed', error)
      ws.sendText(JSON.stringify(errorMessage(ws.sessionId, asHostError(error))))
    }
  }

  removeWebSocket(ws) {
    if (this.removedWebSockets.has(ws)) return
    this.removedWebSockets.add(ws)
    if (!ws.sessionId) return
    const notificationClients = this.notificationClients.get(ws.sessionId)
    if (notificationClients) {
      notificationClients.delete(ws)
      if (notificationClients.size === 0) this.notificationClients.delete(ws.sessionId)
    }
    const session = this.sessions.get(ws.sessionId)
    if (!session) return
    session.clients.delete(ws)
    clearTimeout(ws.frameTimer)
    ws.pendingFrame = undefined
    ws.queuedFrame = undefined
    if (ws.receiveFrames !== false) {
      void this.releaseHeldInputs(session).catch(error => this.logger.warn?.('agent-browser: held input cleanup failed', error))
    }
    if (!this.hasFrameClients(session)) {
      void this.stopScreencast(session).catch(error => this.logger.warn?.('agent-browser: failed to stop screencast', error))
    }
  }

  async failPausedRequests(session) {
    const cdp = browserCdp(session.browser)
    const pending = [...session.pausedRequests.values()]
    session.pausedRequests.clear()
    if (!cdp) return
    await Promise.allSettled(pending.map(entry => cdp.send('Fetch.failRequest', {
      requestId: entry.requestId,
      errorReason: 'BlockedByClient',
    }, entry.cdpSessionId)))
  }

  async disposeSession(sessionId) {
    const session = this.sessions.get(sessionId)
    if (!session) return
    if (session.closing) return session.closing
    session.closing = (async () => {
      await this.closeEgressProxy(session.browser?.egressProxy).catch(() => {})
      await this.failPausedRequests(session).catch(() => {})
      await this.releaseHeldInputs(session).catch(() => {})
      for (const client of session.clients) {
        clearTimeout(client.frameTimer)
        client.close?.()
      }
      session.clients.clear()
      for (const waiter of session.waiters) {
        waiter.cleanup?.()
        waiter.resolve(undefined)
      }
      session.waiters = []
      const cdp = browserCdp(session.browser)
      if (cdp) {
        await this.stopScreencast(session).catch(() => {})
        await cdp.send('Target.closeTarget', { targetId: session.targetId }).catch(() => {})
        if (session.browserContextId) {
          await cdp.send('Target.disposeBrowserContext', { browserContextId: session.browserContextId }).catch(() => {})
        }
      }
      for (const childSessionId of session.childCdpSessions) {
        if (this.sessionsByCdp.get(childSessionId) === session) this.sessionsByCdp.delete(childSessionId)
      }
      if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId)
      this.pendingTargets.delete(session.targetId)
      if (this.sessionsByCdp.get(session.cdpSessionId) === session) this.sessionsByCdp.delete(session.cdpSessionId)
      if (session.browserContextId && this.sessionsByContext.get(session.browserContextId) === session) {
        this.sessionsByContext.delete(session.browserContextId)
      }
      this.approvedOrigins.delete(sessionId)
      this.revealPending.delete(sessionId)
      const notificationClients = this.notificationClients.get(sessionId)
      if (notificationClients) {
        for (const client of notificationClients) client.close?.()
        this.notificationClients.delete(sessionId)
      }
      if (this.config.browserProcessScope === 'session') {
        if (this.sessionBrowsers.get(sessionId) === session.browser) this.sessionBrowsers.delete(sessionId)
        if (this.browser === session.browser) this.browser = undefined
        await this.closeBrowser(session.browser)
      }
    })()
    return session.closing
  }

  async handleTargetCrash(session, error, browser) {
    if (this.sessions.get(session.sessionId) !== session || session.closing) return
    this.emit('crash', error, session.sessionId)
    await this.disposeSession(session.sessionId).catch(cleanupError => {
      this.logger.warn?.('agent-browser: target crash cleanup failed', cleanupError)
    })
  }

  handleCrash(error, browser) {
    if (!browser || this.closingBrowsers.has(browser) || !this.isKnownBrowser(browser)) return
    void this.closeEgressProxy(browser.egressProxy).catch(cleanupError => {
      this.logger.warn?.('agent-browser: egress proxy cleanup after crash failed', cleanupError)
    })
    const affected = [...this.sessions.values()].filter(session => session.browser === browser)
    if (affected.length === 0 && browser !== this.browser && browser !== this.browserStarting && !this.startingBrowsers.has(browser)) return
    if (this.config.browserProcessScope === 'shared') this.browserGeneration += 1
    this.browserStartError = error
    for (const session of affected) {
      for (const client of session.clients) client.close?.()
      session.clients.clear()
      for (const waiter of session.waiters) {
        waiter.cleanup?.()
        waiter.resolve(undefined)
      }
      session.waiters = []
      session.pausedRequests.clear()
      session.inputQueue.clearHeld()
      session.snapshot = undefined
      session.screencastActive = false
      session.control = 'user'
      session.status.control = 'user'
      this.bumpGeneration(session)
      session.status.ready = false
      this.clearApprovedOrigins(session)
      if (this.sessions.get(session.sessionId) === session) this.sessions.delete(session.sessionId)
      this.pendingTargets.delete(session.targetId)
      if (this.sessionsByCdp.get(session.cdpSessionId) === session) this.sessionsByCdp.delete(session.cdpSessionId)
      for (const childSessionId of session.childCdpSessions) {
        if (this.sessionsByCdp.get(childSessionId) === session) this.sessionsByCdp.delete(childSessionId)
      }
      if (session.browserContextId && this.sessionsByContext.get(session.browserContextId) === session) {
        this.sessionsByContext.delete(session.browserContextId)
      }
      if (this.sessionBrowsers.get(session.sessionId) === browser) this.sessionBrowsers.delete(session.sessionId)
      const notificationClients = this.notificationClients.get(session.sessionId)
      if (notificationClients) {
        for (const client of notificationClients) client.close?.()
        this.notificationClients.delete(session.sessionId)
      }
      this.revealPending.delete(session.sessionId)
      this.sessionPromises.delete(session.sessionId)
    }
    this.orphanCdpSessions.clear()
    if (this.browser === browser) this.browser = undefined
    if (this.browserStarting === browser) this.browserStarting = undefined
    this.startingBrowsers.delete(browser)
    if (this.config.browserProcessScope === 'shared') this.browserPromise = undefined
    const closing = this.closeBrowser(browser).finally(() => {
      this.emit('crash', error, affected.length === 1 ? affected[0].sessionId : undefined)
    })
    if (this.config.browserProcessScope === 'shared') {
      this.browserClosing = closing
      const cleanup = () => {
        if (this.browserClosing === closing) this.browserClosing = undefined
      }
      closing.then(cleanup, cleanup)
    }
    return closing
  }

  async waitForBrowserCloses() {
    while (this.browserClosePromises.size > 0) {
      await Promise.allSettled([...this.browserClosePromises.values()])
    }
  }

  dispose() {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    this.disposePromise = this.disposeOnce()
    return this.disposePromise
  }

  async disposeOnce() {
    clearInterval(this.assetSweeper)
    await Promise.allSettled([...this.egressProxies].map(proxy => this.closeEgressProxy(proxy)))
    this.egressProxies.clear()
    await Promise.allSettled([...this.sessions.keys()].map(sessionId => this.disposeSession(sessionId)))
    for (const clients of this.notificationClients.values()) {
      for (const client of clients) client.close?.()
    }
    this.notificationClients.clear()
    this.revealPending.clear()
    const browsers = new Set([
      ...this.sessionBrowsers.values(),
      ...this.startingBrowsers,
      this.browserStarting,
      this.browser,
      this.injectedBrowser,
    ].filter(Boolean))
    for (const browser of browsers) this.closeBrowser(browser)
    await this.waitForBrowserCloses()
    for (const slot of [...this.retainedFirewallSlots]) {
      try {
        await this.releaseFirewallSlot(slot)
      } catch (error) {
        this.logger.warn?.('agent-browser: retained firewall slot remains allocated after dispose retry', error)
      }
    }
    for (const browser of [...this.retainedFirewallBrowsers]) {
      const released = await this.releaseBrowserFirewall(browser)
      if (!released) {
        this.logger.warn?.('agent-browser: retained browser firewall slot remains allocated after dispose retry', {
          slotId: browser.firewallSlot?.id,
        })
      }
    }
    this.sessionBrowsers.clear()
    this.startingBrowsers.clear()
    this.pendingTargets.clear()
    this.browser = undefined
    this.browserStarting = undefined
    await this.assetStore?.close()
    if (this.ownsAssetRootDir && this.assetStore?.rootDir) {
      await fs.rm(this.assetStore.rootDir, { recursive: true, force: true }).catch(() => {})
    }
    await this.waitForBrowserCloses()
    this.removeAllListeners()
  }
}
