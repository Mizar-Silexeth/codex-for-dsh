import { Service } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { DIFFERENCE_BYTE_GATE, DIFFERENCE_GATE_MODES, WS_PATH, errorMessage } from './src/protocol.js'
import { AgentBrowserHost } from './src/service.js'
import { WebSocketConnection, websocketAccept } from './src/websocket.js'
import { createHostContract } from './src/proxy.js'
import { bindHostEvents, shouldDisposeAgentSession } from './src/lifecycle.js'

export { bindHostEvents, shouldDisposeAgentSession } from './src/lifecycle.js'

export const name = 'dsh-agent-browser-host'
export const inject = ['webServer', 'connection', 'agents']

export const Config = Schema.object({
  executablePath: Schema.string(),
  profileDir: Schema.string(),
  assetRootDir: Schema.string(),
  width: Schema.number().min(320).max(4096).default(1024),
  height: Schema.number().min(240).max(4096).default(768),
  deviceScaleFactor: Schema.number().min(1).max(3).default(1),
  screencastQuality: Schema.number().min(30).max(95).default(80),
  screencastMaxFps: Schema.number().min(1).max(60).default(60),
  // 0.2.13 · live 预览的新鲜度界与等待预算（见 src/service.js 同名项注释）。
  liveFrameMaxAgeMs: Schema.number().min(100).max(60_000).default(1_000),
  liveFrameWaitMs: Schema.number().min(0).max(5_000).default(250),
  // 0.2.14 · Swift 清扫九道适配（src/sweep.js）。降载会**少发节点**，故留一键回退；
  // 差分行预算是 DSH 侧工程值（Codex 的阈值在本盘证据里是未关账项，不是抄来的数）。
  snapshotReduction: Schema.boolean().default(true),
  differenceLineBudget: Schema.number().step(1).min(1).max(200).default(32),
  differenceLines: Schema.boolean().default(true),
  // 0.2.17 · 跨拍稳定 nodeId（src/snapshot.js 的别名表 + src/sweep.js 的 removed 行）。
  // 键必须在**插件 Config schema** 里，否则 profile 写了会被宿主丢弃 ⇒ service 层有默认值也拨不动
  // （0.2.15 的 F-02 教训：半接线 = 假开关）。默认 true = 本件的行为变更本身；false 逐字回位置号。
  stableNodeIds: Schema.boolean().default(true),
  // 0.2.15 · 差量闸 差量闸的配置面（F-02 修复：round-2 五键此前**只在 service 层**，写进
  // cordis.patch.yml 会被宿主 schema 丢弃 ⇒ 半接线，shadow 采账在现网根本拨不动）。
  // 界照 protocol.js：模式表 = DIFFERENCE_GATE_MODES；地板/比率默认 = DIFFERENCE_BYTE_GATE。
  // 默认必须停在 count/false —— 换判据属行为变更，先由 shadow 采够账、维护者择期再切。
  differenceGate: Schema.union([...DIFFERENCE_GATE_MODES]).default('count'),
  deltaDelivery: Schema.boolean().default(false),
  differenceFloorBytes: Schema.number().step(1).min(1).default(DIFFERENCE_BYTE_GATE.floorBytes),
  differenceRatioNumerator: Schema.number().step(1).min(0).default(DIFFERENCE_BYTE_GATE.ratioNumerator),
  differenceRatioDenominator: Schema.number().step(1).min(1).default(DIFFERENCE_BYTE_GATE.ratioDenominator),
  helperAppPath: Schema.string(),
  runtimeRoot: Schema.string(),
  launchTimeoutMs: Schema.number().min(1_000).max(60_000).default(10_000),
  handshakeTimeoutMs: Schema.number().min(1_000).max(30_000).default(5_000),
  ephemeralProfile: Schema.boolean().default(false),
  ephemeralAssets: Schema.boolean().default(true),
  browserProcessScope: Schema.union(['shared', 'session']).default('session'),
  firewallMode: Schema.union(['required', 'best-effort', 'off']).default('required'),
  firewallManifest: Schema.string().default('/usr/local/libexec/dsh-agent-browser/manifest.json'),
  egressProxy: Schema.boolean().default(true),
  proxyIdleTimeoutMs: Schema.number().min(1_000).max(600_000).default(30_000),
  proxyMaxConnections: Schema.number().min(1).max(65_536).default(256),
  allowObservationDuringUserControl: Schema.boolean().default(false),
  blockPrivateNetwork: Schema.boolean().default(true),
  // origin 每动作前置·影子记账（docs/ORIGIN-C-20261214.md）：缺省关；开=只记账不拦截（纯旁路）。
  originShadowRecord: Schema.boolean().default(false),
  allowedPrivateOrigins: Schema.array(Schema.string()).default([]),
  blockPopups: Schema.boolean().default(true),
  blockWebRtcScripts: Schema.boolean().default(true),
  serviceWorkerPolicy: Schema.union(['auto', 'block', 'allow']).default('auto'),
  subresourcePolicy: Schema.union(['block-sensitive', 'same-origin', 'allow']).default('block-sensitive'),
  cdpTimeoutMs: Schema.number().min(1000).max(60000).default(10000),
  navigationTimeoutMs: Schema.number().min(100).max(60000).default(60000),
  blockedOrigins: Schema.array(Schema.string()).default([]),
  maxAssetBytes: Schema.number().min(1024).max(64 * 1024 * 1024).default(32 * 1024 * 1024),
  assetTtlMs: Schema.number().min(60_000).max(24 * 60 * 60 * 1000).default(15 * 60 * 1000),
})

function rejectUpgrade(socket, status) {
  const reason = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Bad Request'
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

function handshake(req, socket) {
  const key = req.headers['sec-websocket-key']
  const upgrade = req.headers.upgrade
  const connection = req.headers.connection
  if (upgrade?.toLowerCase() !== 'websocket' || !String(connection ?? '').toLowerCase().includes('upgrade')) {
    rejectUpgrade(socket, 400)
    return false
  }
  let accept
  try {
    accept = websocketAccept(key)
  } catch {
    rejectUpgrade(socket, 400)
    return false
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )
  return true
}

export class AgentBrowserService extends Service {
  static inject = inject
  static Config = Config

  constructor(ctx, config) {
    super(ctx, 'agentBrowser')
    this.config = config
    let appOrigin
    let approval
    try {
      appOrigin = ctx.webServer.getOrigin()
    } catch {
      appOrigin = undefined
    }
    try {
      approval = ctx.get('approval')
    } catch {
      approval = undefined
    }
    this.host = new AgentBrowserHost({
      agents: ctx.agents,
      webServer: ctx.webServer,
      connection: ctx.connection,
      approval,
      config: {
        ...config,
        appOrigin,
      },
      logger: ctx.logger,
    })
    this.sockets = new Set()
    Object.assign(this, createHostContract(this.host))
  }

  async [Service.init]() {
    await this.host.init()
    const ctx = this.ctx
    const host = this.host
    const sockets = this.sockets
    const unbindHostEvents = bindHostEvents(ctx, host)
    ctx.effect(function* () {
      const disposeRoute = ctx.webServer.registerUpgrade({
        path: WS_PATH,
        handler: (req, socket, head) => {
          const admission = ctx.connection.admit(req)
          if ('rejection' in admission) {
            rejectUpgrade(socket, admission.rejection)
            return
          }
          if (!handshake(req, socket)) return
          let ws
          ws = new WebSocketConnection(socket, {
            onMessage: text => {
              void host.handleWebSocketText(ws, text).catch(error => {
                ctx.logger.warn('agent-browser: WebSocket command failed', error)
                ws.sendText(JSON.stringify(errorMessage(ws.sessionId, error)))
              })
            },
            onClose: () => {
              sockets.delete(ws)
              host.removeWebSocket(ws)
            },
          })
          sockets.add(ws)
          if (head.length > 0) ws.handleData(head)
        },
      })
      const disposeAgent = ctx.on('agent/disposed', ({ agent }) => {
        if (!shouldDisposeAgentSession(ctx.agents, agent)) return
        void host.disposeSession(agent.id).catch(error => {
          ctx.logger.warn('agent-browser: session cleanup failed', error)
        })
      }, { global: true })
      const releaseTurnInputs = ctx.on('agent/turn-stopping', ({ agent, signal }) =>
        host.releaseSessionInputs(agent.id, signal).catch(error => {
          ctx.logger.warn('agent-browser: turn input cleanup failed', error)
        }), { global: true })
      yield async () => {
        disposeAgent()
        releaseTurnInputs()
        unbindHostEvents()
        disposeRoute()
        for (const ws of sockets) ws.close()
        sockets.clear()
        await host.dispose()
      }
    }, 'agent-browser host lifecycle')
  }
}

export default AgentBrowserService
