# Agent Browser Host Contract v1

本契约固定 `ctx.agentBrowser` 服务、Client WebSocket 消息、审批证明与生命周期语义。Host 不注册 `browserUse`，不替代现有浏览器 provider；它使用独立 `agent_browser_*` 工具命名空间。

## 1. Service

Cordis service key：`agentBrowser`。

```ts
interface AgentBrowserService {
  status(agent: Agent, signal?: AbortSignal): Promise<BrowserStatus>
  open(agent: Agent, args?: { url?: string; expectedOrigin?: string; approval?: ApprovalProof }, signal?: AbortSignal): Promise<BrowserStatus>
  navigate(agent: Agent, args: { url: string; expectedOrigin: string; approval?: ApprovalProof }, signal?: AbortSignal): Promise<BrowserStatus>
  reload(agent: Agent, signal?: AbortSignal): Promise<BrowserStatus>
  history(agent: Agent, direction: 'back' | 'forward', signal?: AbortSignal): Promise<BrowserStatus>
  snapshot(agent: Agent, signal?: AbortSignal): Promise<BrowserSnapshot>
  click(agent: Agent, args: SnapshotActionArgs & { nodeId: string }, signal?: AbortSignal): Promise<ActionResult>
  type(agent: Agent, args: SnapshotActionArgs & { nodeId: string; text: string }, signal?: AbortSignal): Promise<ActionResult>
  scroll(agent: Agent, args: SnapshotActionArgs & { nodeId?: string; deltaX?: number; deltaY?: number }, signal?: AbortSignal): Promise<ActionResult>
  press(agent: Agent, args: SnapshotActionArgs & { key: string; code?: string; action?: 'down' | 'up' | 'press'; modifiers?: number }, signal?: AbortSignal): Promise<ActionResult>
  screenshot(agent: Agent, args?: { snapshotId?: string; revision?: number; fence?: number }, signal?: AbortSignal): Promise<{ asset: BrowserAsset; bytes: Uint8Array }>
  requestUserTakeover(agent: Agent, args: { reason?: 'authentication' | 'captcha' | 'user_requested' | 'other' }, signal?: AbortSignal): Promise<BrowserStatus>
  resumeAgent(agent: Agent, signal?: AbortSignal): Promise<BrowserStatus>
  releaseSessionInputs(sessionId: string, signal?: AbortSignal): Promise<void>
  disposeSession(sessionId: string, signal?: AbortSignal): Promise<void>
}
```

所有方法只接受 `agents.get(agent.id) === agent` 的精确 live Agent。Session id 本身不是授权凭据。

## 2. 公共类型

```ts
type BrowserControl = 'agent' | 'user'

interface BrowserStatus {
  sessionId: string
  url: string
  title: string
  origin: string
  ready: boolean
  fence: number
  revision: number
  control: BrowserControl
  generation: number
  targetId: string | null
}

interface SnapshotActionArgs {
  snapshotId: string
  revision: number
  fence: number
}

interface BrowserSnapshot {
  snapshotId: string
  revision: number
  fence: number
  origin: string
  url: string
  title: string
  nodes: Array<{
    nodeId: string
    role: string
    name?: string
    value?: string
    bounds?: { x: number; y: number; width: number; height: number }
    credential: boolean
  }>
  createdAt: number
  expiresAt: number
}

interface ActionResult {
  ok: true
  revision: number
  fence: number
}

interface BrowserAsset {
  assetId: string
  name: string
  mime: 'image/jpeg' | 'image/png' | 'image/webp'
  bytes: number
  sha256: string
  createdAt: number
  expiresAt: number
  origin?: string
  sessionId?: string
}
```

`nodeId` 只在当前 `snapshotId + revision + fence` 内有效。Host 不向模型暴露 CDP backend node id。

## 3. 状态与世代

- 每个 live Session 最多一个 `targetId` 和一个 CDP page session。
- `revision` 在导航、reload、history、load、同文档导航时递增。
- `fence` 在快照失效、导航、接管、恢复、重连或目标失效时递增。
- `generation` 在用户接管、恢复 agent、用户导航、reload/history 或崩溃时递增。
- `control='agent'`：agent 可执行导航与输入动作。
- `control='user'`：agent 的 navigate/reload/history/click/type/scroll/press 返回 `USER_CONTROL`；snapshot/screenshot 仍可只读执行。
- 用户第一次真实 WebSocket input 自动把 control 切为 `user`。
- 恢复 agent 必须显式调用 `resumeAgent` 或发送 `{type:'resumeAgent'}`；恢复后旧 snapshot 全部失效。

## 4. 导航与审批

### Agent 导航

Agent 调用 `navigate()` 必须提供：

```ts
{
  url: string
  expectedOrigin: string
  approval?: ApprovalProof
}
```

- 只允许 HTTP(S)。
- URL 不得包含 username/password。
- DSH Web 应用 origin 在 blocklist 中。
- `expectedOrigin` 必须与 URL origin 完全一致。
- 每个 Session + origin 首次 agent 导航必须提供审批证明；之后该 Session 可复用已批准 origin。
- 用户导航、reload/history、接管、恢复 agent 会清空旧 origin approval。

### ApprovalProof

```ts
interface ApprovalProof {
  approvalRequestId: string
  sessionId: string
  origin: string
  actionHash: string
  nonce: string
  expiresAt: number
  singleUse: true
}
```

`actionHash` 固定为：

```text
sha256("agent-browser.navigate\0" + sessionId + "\0" + origin)
```

格式为 `sha256:<64 hex>`。`nonce` 至少 16 字符。Host 校验 session、origin、action hash、过期时间，并在本进程内按 approvalRequestId 与 nonce 双重防重放。审批证明只证明 DSH tools 侧已完成一次性审批；Host 不再次弹审批。

### 用户导航

WebSocket `navigate`、`reload`、`back`、`forward` 来自已认证 owner UI，视为用户显式授权：

- 直接允许 HTTP(S)，仍 block DSH origin 与 credentials。
- 不改变 `control`；地址栏导航/刷新/历史不属于 canvas 真实输入。
- 清空旧 approval，只把当前目标 origin 作为用户授权 origin。
- 只有 canvas input 或显式 `takeControl` / `requestUserTakeover` 才切到 `control='user'`。

## 5. Client WebSocket

路径固定为：

```text
/agent-browser/ws
```

升级请求必须通过 `ctx.connection.admit(req)`。未认证请求返回 401/403。URL 中不携带 token。

### Client → Host

```ts
type ClientMessage =
  | { type: 'hello'; sessionId: string }
  | { type: 'navigate'; url: string }
  | { type: 'reload' }
  | { type: 'back'; sessionId: string }
  | { type: 'forward'; sessionId: string }
  | { type: 'takeControl'; sessionId: string }
  | { type: 'resumeAgent'; sessionId: string }
  | { type: 'input'; event: InputEvent }
  | { type: 'frameAck'; sessionId: string; frameId: string }
```

`hello` 必须第一条发送，并把 WebSocket 绑定到一个 live Session。后续带 `sessionId` 的消息必须与绑定一致。

### InputEvent

```ts
type InputEvent =
  | { kind: 'mouse'; action: 'move' | 'down' | 'up' | 'press' | 'release' | 'click'; x: number; y: number; button?: 'none' | 'left' | 'right' | 'middle'; clickCount?: number; modifiers?: number }
  | { kind: 'wheel'; x: number; y: number; deltaX?: number; deltaY?: number; modifiers?: number }
  | { kind: 'key'; action: 'down' | 'up' | 'press'; key: string; code?: string; modifiers?: number }
  | { kind: 'text'; text: string }
```

文本最多 20,000 字符。坐标必须为有限数。所有输入最终走 CDP `Input.*`，不使用页面合成 click 作为可信输入替代。

### Host → Client

```ts
type ServerMessage =
  | { type: 'status'; sessionId: string; url: string; title: string; origin: string; ready: boolean; fence: number; revision: number; control: BrowserControl; generation: number; targetId: string | null }
  | { type: 'frame'; sessionId: string; frameId: string; mime: 'image/jpeg'; data: string; metadata: Record<string, unknown> }
  | { type: 'error'; sessionId?: string; code: string; message: string }
```

`frame.data` 是 base64 JPEG。`metadata` 保留 CDP metadata，并附加 `cursor/sequence/targetId/generation/control`。

## 6. Screencast 与背压

- 使用 `Page.startScreencast`，JPEG q80，默认 1280×800。
- 每个 `Page.screencastFrame` 立即用事件参数中的 screencast `sessionId` 调用 `Page.screencastFrameAck`。
- 每个 Client 同时最多一个 in-flight frame；新帧只替换 `queuedFrame`。
- Client 必须发送 `frameAck`；5 秒未 ack 关闭该 Client。
- WebSocket `writableLength` 超过 8 MiB 时关闭慢 Client。
- Session dispose、turn 清理或 Host dispose 后停止 screencast，不再广播帧。

## 7. 输入串行与 held 状态

- 每个 Session 一个 `InputQueue`，用户与 agent 的 CDP 输入共用同一队列。
- `keyDown` 与 `mousePressed` 记录 held 状态；`keyUp`/`mouseReleased` 清除。
- `requestUserTakeover`、`agent/turn-stopping`、`agent/disposed`、崩溃与 dispose 都会发送 held `keyUp`/`mouseReleased`。
- 正在排队的 agent 输入在 takeover 前完成或取消，不与用户输入交错。

## 8. Snapshot 与动作

- snapshot 由 `Accessibility.getFullAXTree` + `DOM.describeNode` + `DOM.getBoxModel` 组成。
- 默认最多 200 节点、20,000 可见字符、30 秒 TTL。
- password/OTP/username/email/phone/token 等 credential 节点名与值脱敏。
- click 使用 snapshot node 对应的 backend node 重新取 bounds，再发送可信鼠标事件。
- type 先 `DOM.focus`，再 `Input.insertText`。
- scroll 使用 `Input.dispatchMouseEvent{type:'mouseWheel'}`。
- press 使用 `Input.dispatchKeyEvent`。
- 用户导航、reload、history、takeover、resume 后旧 snapshot 全部返回 `STALE_SNAPSHOT`。

## 9. Screenshot 与资产

```ts
const result = await ctx.agentBrowser.screenshot(agent, { snapshotId, revision, fence })
// result = { asset, bytes }
```

- `bytes` 是原始 JPEG `Uint8Array`。
- Host 不调用 `attachments.saveImage()`；tools 侧负责写入 DSH attachments。
- 资产默认写入 `~/.dsh/agent-browser/assets`，目录 0700、文件 0600、默认 TTL 15 分钟。
- 只有显式测试配置才使用临时资产目录并在关闭时删除。

## 10. Chromium Profile

- 默认持久目录：`~/.dsh/agent-browser/profile`。
- 关闭 Host 不删除默认 profile，用户登录态跨重启保留。
- 只有 `ephemeralProfile:true` 或显式测试配置使用临时 owned profile，并在关闭时删除。
- 不读取用户 Chrome/Edge profile，不导出 cookie/localStorage。
- 启动参数必须包含 `--remote-debugging-pipe`，不得包含 `--remote-debugging-port`。
- `noSandbox` 默认 false；测试或受限环境显式开启。

## 11. 错误码

| Code | 含义 |
|---|---|
| `SESSION_NOT_LIVE` | Agent 不存在或不是精确 live Agent |
| `USER_CONTROL` | 当前由用户控制，agent 动作被拒绝 |
| `APPROVAL_REQUIRED` | 缺少 origin approval |
| `APPROVAL_EXPIRED` / `APPROVAL_REPLAYED` / `APPROVAL_MISMATCH` | 审批证明无效 |
| `ORIGIN_DENIED` / `NAVIGATION_BLOCKED` | origin 或导航目标被拒绝 |
| `STALE_SNAPSHOT` / `NODE_NOT_FOUND` | snapshot/fence/node 失效 |
| `CDP_ERROR` / `BROWSER_CRASHED` / `CONNECTION_LOST` | CDP/浏览器/连接失败 |
| `SLOW_CLIENT` | WebSocket 背压超限 |
| `INVALID_ARGUMENT` / `INTERNAL` | 参数或内部错误 |

## 12. 明确不提供

P1 Host 不暴露：

- raw CDP；
- 任意 `Runtime.evaluate`；
- cookie、localStorage、IndexedDB；
- 本机文件选择、上传、下载；
- 用户浏览器 profile 读取；
- TCP debugging port；
- 其他 Session 的 target、snapshot、frame 或 approval。
