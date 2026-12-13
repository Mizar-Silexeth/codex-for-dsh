# PORT_DESIGN — Agent Browser 侧栏化（对标 Codex IAB 的用户可见体验 → DSH 适配）

状态：**P0 已实现并隔离真机验收通过（2026-12-09）**。验收证据在隔离环境产出，不随仓库分发（e2e-report.json、protocol-report.json、load-graph-report.json 与两张现场截图）。
接驳面调研见 `docs/research/dsh-sidebar-port.md`；A1/A2 原生后端设计见 `docs/T005-native-backend-DESIGN.md`；行为规格见 `docs/CODEX_IAB_PARITY.md`。上游证据链（新版安装包的反编译产物）按设计维护在本产品仓库之外，本仓库只保留可自证的结论与测试。

## 1. 目标体验（一句话）

浏览器不再只在浮动小窗里，而是嵌在会话界面右侧栏（这是 Codex IAB 的用户可见形态）：开一个 browser tab，画面常驻侧栏，用户与 agent 操作同一页面。

## 2. 目标形态的行为基线（本包采纳的性质）

1. 呈现：宿主主窗口右侧面板挂原生渲染目标（Electron WebContents），另有浮动窗与隐藏页两种分发（行为规格 §2.1）。
2. 面板组件需要表达的语义：几何/裁剪、可见性、不透明度、缩放、隐藏时是否保留挂载与是否绘制、挂载代次（本包命名见行为规格 §2.1）。
3. 身份是分层的：session/turn → 宿主窗口与拥有者渲染上下文 → 浏览器 tab / CDP target → 挂载代次/宿主代次/导航版本（行为规格 §2.2）。
4. agent 控制：宿主进程对同一渲染目标附 debugger 走 CDP，turn 结束清理 debugger、解绑 tab、关闭临时 tab。
5. 用户接管：显式的 takeover 请求 + 结束当前 turn（本包工具 `agent_browser_request_takeover`）。

## 3. DSH 现实（2026-12-09 直证）

1. DSH 桌面壳 = Electron 44.7（apps/desktop），主窗 webPreferences `webviewTag: primary`（main.ts:294）。
2. DSH 官方已有用户向右侧栏浏览器 `@deepseek-ai/dsh-client-ui-sidebar-browser`：tab 定义 kind='browser'（definition.tsx:9-26），Electron 侧 `ElectronWebViewImpl` 走 lease+guest 模型（browser-guests.ts + preload-browser.ts）。
3. 右侧栏是 dockkit pane/tab 体系，有官方 keyed 扩展槽：`sidebar.right.pane.tab`（注册 tab body）、`sidebar.right.pane.tab.title`、`sidebar.right.tab.menu.item`；tab 定义接口 `SidebarRightTabDefinition`（含 `multiple`、`keepMounted`、`priority:'extension'`）；`SidebarRightDestination = 'sidebar' | 'float'`——dockkit 原生支持同一 tab 类型落侧栏或浮动面板（ui-sidebar-right/src/client/contract/slots.ts、tab-registry.ts）。
4. Node host 与桌面壳是两个进程；host 由桌面壳 spawn（host-process.ts，stdio IPC）。agent 工具执行在 host；渲染在 renderer。host→guest WebContents 没有现成控制通道（T002 问题 4 复核中）。

## 4. 适配决策（分层交付，全部对齐行为规格）

### P0（本战役主体，纯插件内完成，热装载可交付）

- 呈现形态：agent browser 注册为右侧栏 tab 类型（kind='agent-browser'，multiple:true，keepMounted:true），默认目的地 = sidebar；现有浮动窗保留为 detached 呈现（侧栏 ↔ 浮动窗双呈现）。
- 体组件复用：canvas 渲染、输入中继、toolbar、状态覆盖层（connecting/offline/approval/error）、dialog 条、viewer 门控（C-05）全部从 AgentBrowserWindow 抽出共用；几何从自由拖拽切换为 pane 自适应（ResizeObserver + browserViewport 钳制）。
- 生命周期对齐：tabInfo.signal 断开 → 释放 viewer/停帧；`navigation.revision` → 重复 open 复用同一 tab（reveal 语义）；turn/Session dispose 语义不动。
- 状态机对齐：user control/agent control/takeover 已有；侧栏形态下补「侧栏隐藏≠页面销毁」（keepMounted 语义：隐藏时停帧流、保留挂载、不销毁页面）。

### P1（原生 webview 后端，需改桌面壳，交付 patch + 由用户亲手重启激活）

- 目标：DSH.app 内 agent browser tab 用真实 WebContents 合成（零逐帧编码路径），Web 场景自动回退 P0 screencast。
- 通路（待 T002 复核，两条候选）：
  a. apps/desktop 增 IPC：`browserGuest.debug`（senderFrame 校验 + webContentsId 必须来自 browser-guests lease 表 + CDP 方法白名单 + host 端 token 绑定）；host 的 agent_browser_* 工具经此通道操作侧栏 guest。
  b. 复用 ui-sidebar-browser lease 体系：给官方 guest 增「受控 attach」状态，agent 与用户共享同一 WebContents（单一宿主渲染上下文归属）。
- 改动面约束：不新增 TCP 端口；不读 cookie/storage；deny 优先策略保持。

### P2（明确不做，与 CODEX_IAB_PARITY §5 一致）

多标签组、下载上传、raw CDP、WebMCP、annotation/design mode、云端 handoff 等。

## 5. 验收增量（在 AB-020 矩阵之上）— T006 状态 2026-12-09

| ID | 判据 | 样本 | 状态 |
|---|---|---|---|
| S-01 | 侧栏 tab 打开/隐藏/恢复不销毁页面（keepMounted） | 导航→隐藏→恢复，URL/表单/滚动保留 | ✅ 隐藏侧栏停帧但页面存活（恢复首帧≤1s）：protocol-report e；DOM 挂载 E-4 |
| S-02 | 同一 Session 重复 open 复用同一 tab（reveal 语义） | open 两次 → 单 tab 单 targetId | ✅ protocol-report f（clients=2 同 targetId 同 browser 进程） |
| S-03 | 侧栏与浮动窗切换呈现时 targetId 不变 | detach/reattach 状态连续 | ✅ E-2→E-4（浮动窗开→移侧栏，双呈现共存帧流不断 g） |
| S-04 | 侧栏隐藏时停 screencast 帧流（viewer 门控） | C-05 在侧栏形态复测 | ✅ protocol-report d + sidebar.test 门控三源表 |
| S-05 | 双后端分发正确：桌面壳=webview（P1 后），浏览器=screencast | 两宿主各测一轮 | ⏸ A1/A2 交付后（T005 设计已按 T001 校准） |
| S-06 | 焦点不抢夺条款在侧栏形态成立（4.1 全量复跑） | 20 次开关焦点变化=0 | ✅ 结构成立（headless Chromium 无 OS 窗口；client 无 activate/focus OS 调用，0.1.x 起直证）；生产 UI 手动复跑待升级窗口 |
| S-07 | turn/tab/generation stale 语义在侧栏形态不变 | 旧 snapshotId 拒绝 | ✅ 侧栏与浮动窗共用同一 runtime 身份表（stale 帧只 ack 不 promote，74 测试） |

## 6. 风险与未验证（更新 2026-12-09）

- ~~样本改版后目标架构改变~~ → **已排除**：改版未触动本包关心的架构面（面板挂载语义与 debugger 控制链形态不变；比对锚点在仓外证据链）。
- ~~侧栏 tab 静默不出现~~ → **真机证伪**：E-0/E-1 dock 在真实会话出现，P-1..P-4 交互+门控全对（`isolated/ab-sidebar/`）。
- ~~画布高度塌陷~~ → **真机证伪**：E-5 boundingBox 575×682，canvas 挂载。
- 桌面壳改动需重启 DSH.app 才生效 → 纪律：只交付 patch 与说明，重启动作由用户亲手执行。
- 侧栏内快捷键桌面分支到不了 DOM（keyboard.ts 主进程闸门）——Web 分支已兜底（T004-R），桌面根治归 A1/A2（webview 天然命中官方 `[data-sidebar-browser-frame]` 归属机制）。
- ui-sidebar-browser 与 agent browser 两个 tab 类型并存的品牌/入口混淆：guide 卡与 dock 按钮命名需区分（「Agent 浏览器」vs 用户「浏览器」）。
- screencast 在侧栏宽度下的可读性：侧栏窄时自动降分辨率/建议 detach（对齐 4.5 量化门槛）。
