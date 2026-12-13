# T005 设计稿 — 原生 webview 后端（A1 零改壳 → A2 壳 patch）

状态：设计 v0（2026-12-09），待新版上游 diff 复核与维护者拍板后开工。
上游：`dsh-sidebar-port.md`（T02 接驳面调研）§5/§6/§8/§9/§10；`CODEX_IAB_PARITY.md`（行为规格与验收契约）。第三方样本的取证与重建产物**不在本仓库内**，见根 README 的 Method & provenance。

## 0. 目标与分层

把「用户在 DSH 右侧栏看到的浏览器页面」从 JPEG canvas 升级为真实 Chromium 页面（宿主原生合成，零逐帧编码），agent 与用户操作同一 WebContents。分两步降风险：

- A1（插件内，今天可成）：原生 `<webview>` guest + WebviewTag 原生方法控制（executeJavaScript/sendInputEvent/capturePage/insertCSS/findInPage）。
- A2（改壳 ~60 行 additive，终态）：guest `WebContents.debugger` CDP 白名单，补齐 AX 全树/DOMSnapshot/坐标无关输入/Network 拦截缺口，与 Codex 完全同构。

## 1. 已证事实（引用，不重复劳动）

1. `window.dshDesktop.browser.acquire/release/onOpenRequested` 第三方插件天然可用（T002 §4.3：鉴权只认主窗主帧；X 级→T004 真机运行后转 S）。
2. WebviewTag 可用方法面与不存在方法清单（T002 §8.1，含行号）；`sendInputEvent` 类型收窄 12 种、要求窗口 focused（@18704，S）。
3. `executeJavaScriptInIsolatedWorld` WebviewTag 上没有 → A1 的 JS 必然落进页面世界（污染页面可感知，需纪律）。
4. guest 被禁止回连 DSH Host（T002 §3.4，S）→ 注入脚本反馈只能走返回值。
5. 真 CDP 唯一入口 = 主进程 `WebContents.debugger.sendCommand`（electron.d.ts:18931/7711）；renderer 无任何形式拿到（§5.2）。
6. 官方双后端分发模板：`ui-sidebar-browser/src/client/index.ts:69-101`（判 `globalThis.dshDesktop`）。
7. 壳改动落点 4 文件（ipc.ts / browser-guests.ts / main.ts / preload-browser.ts，§10.2 已精确到函数与行号）。

## 2. A1 架构（插件内）

```
Host AgentBrowserService（不改）
  │ per-session 页面状态 = guest 描述符（不再 spawn Chromium，browserMode:'guest'）
  ▼ WS /agent-browser/ws（现有协议扩展 3 个消息族）
client（本插件 renderer 主世界）
  ├─ GuestFrame implements BrowserFrame（抄 ElectronWebViewImpl.ts 骨架改）
  │    acquire(lease,partition) → createElement('webview') → present → dom-ready → loadURL
  ├─ 控制腿（Host 命令下发后由 client 执行并回传结果）：
  │    snapshot：executeJavaScript(自造 DOM/可访问性采集脚本) → JSON → Host 归一化
  │    click/type/scroll/press：坐标换算后 sendInputEvent（trusted）
  │    screenshot：capturePage(rect) → 回传（NativeImage 跨界方式待验：toDataURL 或 dataURL 化在 renderer 完成）
  └─ 状态面：did-navigate/page-title-updated/context-menu/console-message 事件 → status
```

要点与风险：
- **输入焦点约束**：sendInputEvent 要求窗口 focused。侧栏场景下用户正看着 DSH = 大概率满足，但失焦时命令必须显式失败（不静默丢），Host 侧报 `FOCUS_REQUIRED`。Codex 无此限制（其控制腿在主进程 CDP），这是 A1 的固有退化，写进 DETAIL。
- **JS 污染面**：A1 采集脚本跑进页面主世界，站点可检测/可对抗。纪律：脚本一次性、只读语义、不挂钩 window、不缓存引用；长期解药是 A2 的 isolated world/CDP。
- **capturePage 只在可见区**：侧栏隐藏时不出图 → viewer 门控语义与 screencast 一致，可接受。
- DevTools 共存：A1 不受 debugger 互斥限制（没用 debugger），这也是 A2 的一个已知代价（T002 §11）。
- **同一页面双呈现**：guest 只存在于侧栏 DOM；浮动窗对 guest Session 改为「预览镜像」（capturePage 轮询画进 canvas）或直接禁用 detach（决策点 D2）。

## 3. Host 协议扩展（A1）

现有 client→Host 命令（navigate/reload/input/text/takeControl/resumeAgent/hello）不动；新增方向 = Host→client 的命令回执族：

```
client → Host: {"type":"guestHello","sessionId","capabilities":["webview","sendInputEvent",...]}
Host → client: {"type":"command","cmd":"guest.snapshot"|"guest.input"|"guest.capture"|"guest.navigate"|..., "id", "payload"}
client → Host: {"type":"commandResult","id","ok":true,"result":...} / {"ok":false,"error":{code,message}}
```

- `AgentBrowserHost` 的 `browserCdp` 调用点在 `session.backend==='guest'` 时改走 command 中继（`await relay.send(...)` 带超时与 abort），snapshot/click/type/scroll/press/screenshot 工具语义不变——tools 包零改动，契约不破。
- approval/origin policy/凭据脱敏/redaction 全部留在 Host（renderer 是执行体不是决策体）；`guest` 模式下 Host 无法在请求前拦截子资源/弹窗 → **A1 的安全面比 screencast 后端弱一档**，必须：guest 模式仅桌面壳可用 + DETAIL/skill 明确标注差异 + 默认仍 screencast，guest 需配置或用户显式选择（决策点 D1）。
- WS 断连 = guest 页面失联：Host 把该 session 标 `stale-backend`，拒绝 agent 命令并提示用户重开侧栏 tab（Codex 的 hidden prewarm 语义在此复用：client 重连后把 lease/guest 状态回灌，页面其实还活着）。

## 4. A2 壳 patch（终态，交付形式=补丁+文档，用户择机重启激活）

按 T002 §10.2 的 5 行落点执行，两条纪律：
1. **可选字段软回退**：preload 只增 `browser.debugger?` 命名空间；旧壳上 `ipcRenderer.invoke` 得 "No handler registered" → client 捕获后落回 A1 腿。类型经 `declare module` 在插件侧增补，不改官方包。
2. 白名单 + 身份（§10.2 表内已定）：方法白名单、`assertProductSender`、lease 表核对、release 先 detach；明确禁 `Network.*/Target.*/Debugger.*/Emulation.*`。

A2 落地后的能力差：
- AX 全树 `Accessibility.getFullAXTree`、`DOMSnapshot.captureSnapshot`（Codex 双表示快照）
- `Input.dispatchMouseEvent/KeyEvent`（**无 focused 限制**，消除 A1 最大退化）
- `Page.startScreencast`（浮动窗镜像从轮询升级回推流）
- isolated world / 凭据 redaction 数据源升级

必须写进 PR 说明的代价（T002 §10.2 尾注）：README「No renderer receives raw Electron IPC」承诺打折 + DevTools 与 debugger 互斥。

## 5. 决策点（需维护者拍板）

- **D1 默认后端**：侧栏里 agent-browser 默认（a）screencast（安全面最强）（b）A1 native guest（体验最强，安全面降一档）（c）用户显式切换。我的建议：(c)，UI 给「原生模式」开关并在 tooltip 说明安全差异。
- **D2 浮动窗与 guest 的关系**：A1 下浮动窗是否保留（镜像/禁用）。建议：guest Session 禁 detach，浮动窗只服务 screencast Session——语义最干净。
- **D3 A2 是否推进**：接受「README 承诺打折 + 需用户重启桌面壳」的代价。
- **D4 与官方 browser tab 的关系**：agent-browser 独立 kind（现状方案）。是否将来申请接管 builtin `browser` kind（tab-registry 支持 extension 盖 builtin）——暂不。

## 6. 验收增量（T004 的 S-01..07 之上）

| ID | 判据 |
|---|---|
| N-01 | A1 快照含 role/name/value/bounds 且有版本（snapshotId），旧 id 动作返回 stale |
| N-02 | A1 输入在窗口聚焦时 trusted 生效（测试页事件 isTrusted=true）；失焦时明确 FOCUS_REQUIRED 错误，不静默 |
| N-03 | A1 截图非空且 ≤1.5s 返回；侧栏隐藏时明确错误 |
| N-04 | WS 断连→重连，guest 页面 URL/表单状态保留（hidden prewarm 语义）；断连期间 agent 命令被拒 |
| N-05 | A1 模式 origin policy 由 Host 决策、client 执行，approval 绑 origin+generation，导航后旧授权失效 |
| N-06（A2）| CDP 白名单外方法在壳侧直接拒绝；旧壳软回退 A1 无崩溃；detach→lease 释放无孤儿 guest |

## 7. 开工顺序

1. ~~新版样本 diff 回来，校准侧栏语义~~ ✅ 已完成（2026-12-09，比对报告在仓外证据链）。校准出的设计约束见 §7.1。
2. T004 P0 落地验收（浮动窗不受扰 + screencast 进侧栏）。
3. C-dev 实测（零改动）：用 DSH 官方 dev 壳 + `--remote-debugging-port` 手工把 CDP 打到 sidebar guest，拿「原生合成手感」的第一手证据，顺便验证 D1 是否值得开 native 后端。
4. A1 实现（T005 本稿细化成任务书派工）。
5. A2 patch 编写 + 隔离验证 → 交付维护者拍板 D3。

## 7.1 样本比对后本包采纳的设计约束（2026-12-09 校准）

1. **架构判断维持**：侧栏形态的原生实现路径是宿主渲染目标 + debugger/CDP 控制，而不是把 screencast 帧画进面板。**因此本包的双后端方向（screencast→侧栏 → A1/A2 原生）在架构上同构，不是权宜复刻。**
2. **tab 存活判定必须读 Host 侧权威态**（turn 清理时以持久化标记为准，handoff 用排除式）。约束：DSH 侧栏化必须单一状态权威源（Host），renderer 只是呈现体——T004/T005 协议设计里 guest 状态回灌必须走 commandResult 而非第二事实源。
3. **可见画面链路不许静默降级**：取不到帧直接 throw，只在会话受控且面板在场时启用。落到本包：screencast 后端在「viewer 在场」时帧获取失败要显式报错，不得静默换 captureScreenshot 假绿；A1 的 capturePage 同理——侧栏可见时截图失败就报错。
4. **clip 坐标域澄清（曾误读，已纠偏）**：截图裁剪区原点为 document 左上角 + CSS 像素，两版样本一致。DSH 无迁移工作；坐标域契约测试仍要做（防未来漂移）。
5. **会话分区隔离**：partition 决策收敛到单点判断，未就绪态只放行一条建立通道。约束：A1 GuestFrame 的 acquire/partition 解析同样要单点化，禁止多处推导。
6. **下载需认领闸门**：DSH P1 范围不含下载，维持拒绝即可。
7. takeover 语义、权限 UI（全 deny）、CSP 指令集——比对无变化，本包旧契约继续有效。

## 7.2 方法论备忘（本包工程纪律，与任何第三方样本无关）

- 跨版本比对禁按行号窗口对齐（打包整体漂移可达数千行）；口径=计数 → 集合差 → 锚点对齐。
- "搬家 ≠ 变化"：位置变动本身不构成契约变更，判定要看语义集合是否等价。
- 任何哈希归属结论必须回到清单核对，禁止凭记忆配对。
