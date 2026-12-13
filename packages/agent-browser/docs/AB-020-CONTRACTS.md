# Agent Browser 0.2.0 跨模块合同

本文件是 0.2.0 修复阶段的冻结接口。任何超出合同的新增字段/行为先写回本文件并通知 lead。

## 共同边界

- 只改源码与测试；禁止安装、刷新、重启 Host、操作屏幕/前台、向其他会话发消息。
- 生产 profile 与 node_modules 由 lead 最后统一安装。
- 每个写者只改自己的 write scope；跨文件需求在报告中说明，不越界。
- 所有修复必须有正常样本 + 反向样本；安全修复必须有 fail-closed 测试。

## Tools → Host 合同

### 移除

- 删除 `userRequestedUrl` 文本启发式及 `allowUserRequestedNavigation` 配置。
- Tools 不再调用 `host.navigateUser`；用户导航只属于真实 UI/用户动作。

### 新增配置

- `navigationPolicy: 'policy' | 'ask-always'`，默认 `policy`。
  - `policy`：Session approval policy 为 `never` 时，公共 HTTP(S) origin 不弹审批；为 `ask` 时按 origin 审批。
  - `ask-always`：始终按 origin 审批。
- `approvalLifetime: 'turn' | 'session'`，默认 `session`。
- `allowObservationDuringUserControl: boolean`，默认 `false`。
- `deferAdvancedTools` 暂时保留但默认 false；0.2.0 不依赖 broken dispatcher。

### 调用身份

- `plansByCall` 改为 `sessionId + callId` 复合键。
- approval 查询必须校验 `plan.agent === request.agent`。

### 审批缓存

- Tools 缓存只作为“是否需要问”的优化，Host 仍是最终权威。
- 监听 `agent-browser/control`、`agent-browser/navigation`、`agent-browser/crash`，立即清理对应 Session 的 snapshot/approval 缓存。
- `approvalLifetime=turn` 时 turn 结束清空 approval；session 模式保留到 user navigation/takeover/resume/crash/dispose。

### 截图

- `agent_browser_screenshot` 与 `agent_browser_snapshot({includeScreenshot:true})` 新增 `persist?: boolean`，默认 false。
- `persist=false` 返回临时 `path/mime/bytes/expiresAt`，不写 DSH 永久 attachment；模型可用 `read_image` 读取。
- `persist=true` 才导入 DSH attachment。
- 工具描述与 skill 必须说明临时路径会过期。

## Host 合同

### 用户控制

- `snapshot()`、`screenshot()` 默认调用 `assertAgentControl`。
- `status()` 始终允许。
- `open/navigate` 始终要求 agent control；`navigateUser` 仅供真实 UI。

### 网络/target 策略

- 新配置：
  - `blockPrivateNetwork: boolean`，默认 true。
  - `allowedPrivateOrigins: string[]`，默认 []。
  - `blockPopups: boolean`，默认 true。
  - `subresourcePolicy: 'block-sensitive' | 'same-origin' | 'allow'`，默认 `block-sensitive`。
- `block-sensitive` 至少拦截：DSH origin、blockedOrigins、loopback/private/link-local/云元数据地址、file/data 等非 HTTP(S) 资源。
- Document 请求仍按 origin approval。
- 所有相关 target（page/iframe）必须 attach policy；popup 默认关闭。
- 增加 download behavior：默认拒绝或写入受控临时目录，不落用户下载目录。
- WebSocket 网络出站若无法可靠拦截，必须在 status/文档中明确标 UNVER，不得宣称完整网络隔离。
- 2026-12-09 实测：Edge CDP `Network.setBlockedURLs` 对 WebSocket 无效（control/blocked 均建立 1 条连接）；在 `Network.webSocketCreated` 或 `Network.webSocketWillSendHandshakeRequest` 时关闭 target 仍已建立 1 条连接；当前 CDP Network 域没有 `closeWebSocket` 方法。因此单纯 CDP 方案必须标 UNVER。0.2.5 引入每 Session 本机 HTTP/CONNECT 代理；只有真实 Chromium 证明页面可加载而私有 WebSocket 在服务器收到连接前被阻断后，才允许把 `websocketPolicy` 改为 `proxy-enforced`。WebRTC UDP 仍需独立证据。

### 浏览器进程隔离

- 新配置 `browserProcessScope: 'shared' | 'session'`，默认 `session`。
- `session` 模式每个 Host Session 独立 Chromium process；crash/dispose 只影响该 Session。
- `shared` 模式保留单进程多 BrowserContext，但必须明确记录共享 crash 域；target 级崩溃不得无条件清空所有 Session。
- Client 多窗口与 Host Session 隔离必须同时成立；窗口、target、cookie/localStorage、process 生命周期一致。

### 进程级防火墙

- 新配置 `firewallMode: 'required' | 'best-effort' | 'off'`，默认 `required`；`firewallManifest` 固定为 `/usr/local/libexec/dsh-agent-browser/manifest.json`。
- 每个 Session 分配独立 slot：专用 gid、root-owned setgid launcher、固定 loopback proxy 端口。
- launcher 只锁定 real/effective/saved gid 后 `execv` 真 Chromium；不使用 `--browser-subprocess-path` wrapper，不给 Chromium browser process 预加 seatbelt，保持 Chrome Helper 签名/JIT 与原生 sandbox。
- pf 使用现有 `com.apple/*` 通配引用下的 `com.apple/dsh-agent-browser` anchor；每条规则只匹配对应 slot gid，仅放行该 slot 的 `127.0.0.1:<proxyPort>` TCP，拒绝其他 inet/inet6 TCP/UDP 与入站。
- Host 在启动 Chromium 前验证 manifest、helper owner/mode/hash、Host gid 不冲突；启动后验证全进程树 gid 与 active pf slot，全部通过才设 `browser.firewallActive=true`。
- 防火墙不可用、helper 不可信、gid 不符、端口冲突时：`required` 拒绝启动并释放 slot；`best-effort` 明确标 `firewallPolicy='UNVER'`；`off` 仅用于显式调试。
- status `firewallPolicy='enforced'|'UNVER'`；`serviceWorkerPolicy='auto'` 只在 enforced 时放行 ServiceWorker。
- 真实验收必须同时证明：代理 TCP 可通、其他本机 TCP 拒绝、外部 TCP 拒绝、STUN/QUIC UDP 拒绝、入站拒绝、Host/Node 不受影响、跨 Session 不借用代理。
- 威胁模型限定为普通网页与受陷 renderer；不宣称 per-slot gid 能抵抗完全控制同用户 native 进程的攻击者。`--helper-pid` 仅为防误用屏障，PF 仍把所有 slot 限制在 proxy 端口。

### 每 Session 网络出口代理

- 新配置 `egressProxy` 默认 `true`；启用时要求 `browserProcessScope='session'`，否则 init fail closed。
- Host 在 Chromium 启动前启动每 Session 独立的 `EgressProxy`；防火墙 slot 模式监听 slot 固定端口，非防火墙模式保留随机端口。
- 代理处理 HTTP absolute-form（含 WebSocket Upgrade）与 CONNECT；不 MITM。
- 私网/loopback/link-local/metadata/DSH/blocked origin 默认拒绝；`allowedPrivateOrigins` 精确放行。
- hostname 解析后任一地址为私网即拒绝；上游连接固定到已验证 IP，防 DNS rebinding TOCTOU。
- Chromium 参数：`--proxy-server=127.0.0.1:<port>`、`--proxy-bypass-list=<-loopback>`、`--disable-quic`、`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`。
- session+proxy 时 `websocketPolicy='proxy-enforced'`；WebRTC 由脚本守卫与进程防火墙分层防护，status 分别报告 `webrtcPolicy='script-blocked'` 与 `firewallPolicy='enforced'`。
- 新配置 `blockWebRtcScripts` 默认 `true`：page/iframe 在文档代码前安装 guard，worker/shared_worker/service_worker 在 resume 前执行 guard，禁用 `RTCPeerConnection`/`webkitRTCPeerConnection`/`WebTransport`。
- guard 安装成功时 `webrtcPolicy='script-blocked'`；这是普通 web content 的脚本级边界，不是 kernel/UDP firewall。真实 STUN 测试必须证明开启时 packets=0、关闭对照 packets>0；安装失败不得 resume target。
- 新配置 `serviceWorkerPolicy: 'auto' | 'block' | 'allow'`，默认 `auto`：进程防火墙 enforced 时允许 ServiceWorker；否则 auto 阻断。显式 allow 在无 firewall 且 guard 无法于 resume 前安装时仍 fail closed。status 返回真实 `firewallPolicy` 与 `serviceWorkerPolicy`。
- crash/dispose/Host dispose 必须关闭 proxy 与所有 socket；现有 Fetch policy 保留为纵深防御。
- proxy 自身 server error/异常关闭必须 fail closed：Host 发 crash 并销毁受影响 Session/浏览器，不得只把 capabilities 降为 UNVER 后继续运行。
- client 关闭必须同步销毁 upstream socket；releaseState 不得把仍打开的 upstream 从跟踪集合移除后遗留。

### 凭据/敏感字段

- 截图前执行独立、非截断的敏感字段扫描，覆盖主框架与已 attach 子框架。
- 扫描结果 truncated、无法确认或页面 revision 变化时 fail closed。
- 扩展敏感字段：password、OTP、MFA/2FA、verification/recovery/backup code、API/private key、SSN、passport、payment 等。
- `input[type=file]` 标记为 blocked，Host click/type 也拒绝，不只依赖 Tools 层。

### 资产

- `ephemeralAssets` 默认 true。
- AssetStore 启动时扫描磁盘，按 mtime/TTL 清理孤儿；增加目录总字节上限与 LRU。
- 截图资产返回临时 `path` 与 `expiresAt`；Host spool 与 DSH attachment 生命周期分离。

### URL 与状态

- status/snapshot 默认返回脱敏 URL（隐藏 query/fragment），提供显式 `includeUrlDetails` 才返回完整 URL。
- status 增加 `capabilities.back/forward`、`approvedOrigins`（或等价 authorization summary）、`generation/targetId`。
- 错误对外只返回稳定 code/通用消息；原始路径/CDP 细节仅服务端日志。

### 事件

- Host service 转发 Cordis 事件：
  - `agent-browser/control` `{sessionId,control,reason}`
  - `agent-browser/navigation` `{sessionId,source,url,origin}`
  - `agent-browser/crash` `{sessionId?,error}`

### 生命周期/超时

- `agent/disposed` 只有在当前 `agents.get(id) === agent` 或已无当前 Agent 时才 dispose Host session。
- `removeWebSocket` 幂等释放 held inputs。
- CDP send 支持 AbortSignal；Tools abort 后不继续 snapshot/attachment 等副作用。
- navigation timeout 必须小于 Tools 预算，并返回明确 timeout 错误。
- Tools `requestTimeoutMs` 默认 120s；Host launch 10s + handshake 5s + navigation 60s 的最坏路径必须落在 Tools 预算内，避免冷启动出现“30s 假超时但 Host 迟到成功”。

## Client 合同

- 每个 Session 独立 floating window；多个 open Session 可同时存在。
- `activeSessionId` 只决定置顶/焦点，不过滤其他窗口。
- 新窗口级联偏移，避免完全重叠；窗口显示 Session title。
- 每个窗口独立 WebSocket、frame、status、geometry、held input。
- frame/input 信封校验 targetId+generation；旧 generation 丢弃/拒绝。
- 无活跃 viewer 或 document hidden 时通知 Host 暂停 screencast；恢复时请求 keyframe。
- pointermove rAF 合并；拖拽/缩放 rAF 提交。
- 状态覆盖层：connecting/ready/offline/approval/error；aria-live。
- 可访问页面摘要：URL/title/control/status + 有界 AX 文本。
- 历史按钮按 Host capabilities 禁用。
- 支持 JavaScript dialog 状态与受控 dismiss。

## Skill 合同

-  canonical 文件：`skills/agent-browser/SKILL.md`。
- model-invocable，description ≤500 字符，覆盖 live page、URL、visual verification、browser interaction、per-session window、takeover。
- Tools 插件通过 `ctx.skills.register` 全局注册；skills 服务缺失时安全跳过。
- 正文给决策树、标准工具序列、临时截图读取、接管/恢复、stale snapshot、审批失败处理。
- `skills/agent-browser/evals/` 随包交付正/负触发样本与行为场景。

## 验收

- Tools/Client/Host 全量测试。
- 真实 Chromium：多 Session 隔离、popup/private network、敏感字段、截图临时资产、断线 held input、generation、dialog/download。
- 真实模型：中性 URL 任务主动调用；静态文本走 read_page；普通知识不过触发；skill 触发与行为改善。
- 生产安装字节、Host HTTP 401、dump-config、无屏幕/进程副作用。
