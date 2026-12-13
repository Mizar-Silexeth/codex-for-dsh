# Agent Browser 行为规格（Behavior Parity Spec）— DSH Agent Browser P1 验收契约

- 文档性质：**行为规格**——只描述本包要求自身满足的性质与验收判据；不是运行时行为报告，也不含任何第三方实现的内部标识。
- 写作边界：本文不引用任何第三方产品的文件名、行号、内部符号名或安装路径。行为目标从何而来、凭什么判定对齐，属于**证据链**，按设计在本仓库之外单独维护（见根 README 的 [Method & provenance](../../../README.md#method--provenance)）；本仓库内可自证的只有下列规格、测试与检查脚本。
- DSH 侧参照：本包当前架构见 [`ARCHITECTURE.md`](ARCHITECTURE.md)，用户可见限制见 [`DETAIL.md`](DETAIL.md)，默认配置见 [`../cordis.patch.yml`](../cordis.patch.yml)。
- 结论等级：**已实现并测**＝本包测试或验收脚本可复跑；**规格**＝我们要求达到的判据（尚未全部有运行时证据）；**未验证**＝缺证据，禁止当既成事实引用。

## 0. 一页结论

1. **侧栏浏览器的正确形态是"真实页面常驻侧栏"，不是"把网页录屏贴进 canvas"。** 本包据此要求：页面状态的唯一来源是同一个渲染目标（target），canvas/screencast 只是它的一个视图，而不是另一份需要同步的副本。
2. **持续画面（screencast）与按需截图是两条不同链路，性能不可互相类推。** 本包用 screencast 持续驱动可见 UI，因此必须自带帧率、延迟、丢帧、内存的量化门槛（§4.5），不能借用别种架构的流畅印象。
3. **P1 对齐的是用户可见契约，不是传输实现**：小窗口不抢屏幕、用户与 agent 共用同一页面、页面状态连续、输入可信、快照新鲜、侧栏可发现、turn 结束可清理。
4. **本包最初最大的缺口不是"能不能点"，而是生命周期与并发语义**：只有 `sessionId` 不够，需要 `turnId/tabId/generation`；需要显式用户接管状态；需要快照版本与 stale 拒绝；需要 turn-ended 清理；需要焦点不抢夺的 OS 级验收。
5. **"流畅实时画面"必须单独设量化门槛。** 必须用帧率、帧间隔、输入到画面延迟、丢帧、内存与恢复行为证明可接受，不能只写"实时"。
6. **P1 不追求能力面全覆盖。** 多标签组、下载上传、raw CDP、WebMCP、SIWC、注释/设计模式、云端 handoff、全页截图、AX diff 明确放到 P2 或更后（§5）。

## 1. 口径与自证范围

- 本仓库内的自证手段只有三类：单元/契约测试（`packages/*/test/**`）、构建与产物检查（`npm run check`）、隔离环境的验收脚本（产出 `e2e-report.json` 一类报告，**报告本身是否随包分发按各文档标注**）。
- 任何"对齐 X 产品"的历史判断、样本标识、逐行锚点，都在仓外证据链里；读者若不接受该证据链，仍然可以只按本文规格复跑测试——这是把证据链与产品分离的全部意义。
- 本文对第三方产品只做**行为层面的类比说明**（为什么定这条门槛），不做实现层面的引用。

## 2. 目标行为形态

### 2.1 Surface 与窗口

侧栏浏览器应呈现为宿主界面右侧面板内的真实页面，而不是独立 OS 浏览器窗口。承载它的面板组件需要能表达这些语义（本包用自有命名）：

```text
几何（含裁剪区）
可见性
不透明度
缩放（含宿主 zoom）
隐藏时是否保留挂载 / 是否绘制
挂载代次（mount generation）
```

宿主侧负责 attach/detach、设备指标、缩放、主题、导航历史、媒体状态、权限提示与页面持久化。同一页面应支持"侧栏内"与"浮动窗"两种呈现，切换时不销毁页面。

**这意味着：**

- 页面绘制应尽量走宿主原生合成路径，避免每帧 JPEG 序列化。
- 用户与 agent 共享同一个渲染目标，不存在"用户一个页面、agent 另一个页面再同步"的问题。
- 侧栏关闭或隐藏时，页面可以保留、挂起或销毁，由显式生命周期策略决定，不由实现细节决定。
- "不抢屏幕"主要由"没有独立 OS 窗口 + 内嵌渲染目标"保证，而不是靠 CSS。

### 2.2 session / tab / turn 生命周期

身份不能只有一层。本包要求的多层身份（本包命名）：

```text
session / turn
  → 宿主窗口与拥有者渲染上下文
  → 浏览器 tab / CDP target
  → 挂载代次 / 宿主代次 / 导航版本
```

关键行为要求：

- 每个会话绑定精确的窗口与渲染上下文；重复 capture 不得抢走仍存活的同类路由。
- turn 清理只作用于当前 turn 记录的资源；过期 turn 的清理请求直接忽略。
- turn 结束必须：恢复页面剪贴板、清理 debugger、释放控制、隐藏 agent cursor、清空 pending intents。
- 临时 tab 默认关闭；被标记为 **handoff** 的保留给下一轮，被标记为 **deliverable** 的作为用户可见产出保留（两个标记是本包自有状态，见 §4.3）。
- 用户 tab 释放控制但保持打开。
- 页面 attach 有超时；隐藏预热可先创建页面，面板可见时再呈现。

### 2.3 用户接管

本包对外提供显式接管请求（工具 `agent_browser_request_takeover`），原因限定为：

```ts
reason?: "authentication" | "captcha" | "user_requested" | "other"
```

语义：请求用户手动控制当前 tab、向用户说明下一步，然后结束当前 turn。

需要区分两件事：

1. **agent 主动请求接管**：用于登录、CAPTCHA、支付确认、用户要求等场景；通常伴随 turn 结束或 handoff。
2. **用户直接操作页面**：用户与 agent 本来就在同一渲染目标上；agent control 状态影响 cursor、导航限制、annotation/site permission 等 UI 门控。

**未验证：** "用户一碰页面就自动接管"这类行为，本包不做既成陈述；本包只承诺 §4.4 写明的状态机行为。

### 2.4 输入

核心输入必须是平台级可信输入（CDP 输入域），不是页面内任意 JavaScript 合成事件：

- 鼠标：move / press / release / click / double click / drag / wheel。
- 键盘：key down / up、修饰键、keypad、持续时长。
- 文本：可信输入或页面虚拟 clipboard，不逐字符合成。
- 焦点：输入目标绑定焦点令牌；监听 blur / pagehide / 元素移除，防止焦点漂移。
- 滚动：使用同一条可信输入通道（`Input.dispatchMouseEvent{type:"mouseWheel"}`）。
- 取消：不撤销已送达输入，但必须清理 held key / mouse button / debugger / clipboard bridge。

### 2.5 快照与观察

观察层应是多表示：

- **AX 为主**：`Page.getFrameTree` + `Accessibility.getFullAXTree`（配合 DOM 快照类方法），把 iframe 子树挂回父帧。
- **可见 DOM**：带稳定 ref、rect、viewport clip、interactive tag/role 过滤。
- **截图**：JPEG q80，支持 viewport；full-page / crop 属 P2。
- **AX diff**：本包在 computer-use 侧提供语义 diff（`~` changed、`+` added、removed 汇总）；浏览器侧 P1 可只给全量快照。
- **脱敏**：username/email/password/OTP/phone 等凭据节点清空 name/value/description/valuetext。
- **新鲜度**：AX 索引、DOM ref、snapshotId、文档身份、session/turn 共同绑定；页面变化后必须重取快照。

### 2.6 侧栏体验

侧栏应至少具备：

- tab 打开/激活/reveal/focus；侧栏与浮动两种落点。
- 地址栏、前进/后退/刷新、加载/错误状态、标题、favicon、安全状态。
- zoom、find、复制 URL、截图复制。
- 外部链接打开、下载处理策略、权限提示。
- 媒体状态：audible、muted、camera/microphone capture。
- 页面持久化与恢复：URL/title/favicon/navigation history。
- annotation/comment/design mode：明确**不在**本包 P1 最小闭环（§5）。

## 3. DSH 侧基线与差距（规格制定时的现状）

大方向（已实现）：

- 专用 headless Chromium，`--remote-debugging-pipe`，不开 TCP 调试端口。
- 每个 DSH Session 一个 page/target map。
- JPEG screencast → DSH canvas。
- 真实鼠标/滚轮/键盘/文本输入中继。
- snapshot / click / type / scroll / press / screenshot 工具。
- approval + origin policy。
- 独立 local profile，不读取用户 Chrome profile/cookies。
- 不替换现有 `browserUse` provider，使用独立 `agent_browser_*` namespace。

规格制定时识别出的差距（逐项在 §4 变成可验收条款；现状列于各测试与本包文档）：

| 维度 | 差距 |
|---|---|
| 窗口 | 无 OS 焦点不抢夺的量化验收；无隐藏/恢复/多窗口策略 |
| 共享页面 | 未明确 UI 重连、remount、双 viewer 时复用同一 target |
| 生命周期 | 缺 turnId/tabId/generation/targetId 与 stale 拒绝 |
| 用户接管 | 缺 takeover/pause/resume、输入优先、光标与审批失效规则 |
| 实时画面 | 无帧率/延迟/丢帧/内存门槛；无 backpressure 细节 |
| 输入 | 缺 IME、DPR/zoom 坐标映射、held key/button 清理、焦点令牌 |
| 快照 | 缺 AX/DOM 双表示、版本、redaction、节点/字节预算、iframe 策略 |
| 侧栏 | 缺 tab 身份、加载/错误/权限/安全状态、find/zoom/截图复制等完整体验 |
| 清理 | 缺 turn-ended、handoff/deliverable、临时资源与剪贴板清理 |
| 安全 | 缺网络层强制执行、deny 优先级、权限提示绑定、raw CDP 负面清单 |
| 沙箱 | harness 需要 `--no-sandbox` 时，生产风险未闭环，不能静默当作默认安全配置 |

## 4. P1 必须达到的验收项

下列门槛是**验收契约**，不是已测结果。性能数字需在参考机器上实测；若达不到，应降低分辨率/帧率或改用宿主原生渲染目标，而不是用"基本流畅"糊过去。

### 4.1 小窗口不抢屏幕

**必须：**

- 打开、关闭、最小化、恢复、导航、刷新、resize、启动/停止 screencast 都不改变 OS 当前 App 或窗口焦点。
- 不创建可见 OS 浏览器窗口，不调用 `show/focus/alwaysOnTop/setVisibleOnAllWorkspaces` 之类会抢前台的路径。
- 用户只有显式点击 DSH 浮动窗口时，DSH 才获得焦点。
- 侧栏隐藏后页面可继续运行，但不得把窗口重新带到前台。
- Desktop 与 Web 两种宿主都验证；Web 至少验证浏览器 tab 焦点不被 canvas 抢走。

**验收方法：**

- 记录操作前后的 OS active app / focused window id。
- 连续执行 20 次 open/close/navigate/reload，焦点变化次数必须为 0。
- 用户正在另一个 App 打字时，打开侧栏浏览器不得截获键盘输入。

### 4.2 用户与 agent 共用同一页面

**必须：**

- 每个 `sessionId` 只有一个活跃 `targetId`；UI 与 agent tool 指向同一 target。
- 用户在 canvas 中输入的内容，agent 下一次 snapshot 必须立即可见。
- agent 导航或输入后，用户画面同步更新，不需要刷新或重新打开。
- WebSocket 重连、UI remount、窗口隐藏/恢复不能创建第二个页面或重置当前 URL/表单状态。
- 双 viewer 同时打开时只能有一个 page owner；第二个 viewer 订阅同一 frame stream。

**验收方法：**

- 同一 Session 打开两个客户端窗口，检查 `targetId` 相同。
- 用户填写表单 → agent 读取 snapshot → agent 提交 → 用户看到结果。
- 重连 10 次，URL、滚动位置、输入内容不丢失。

### 4.3 session / turn / tab 生命周期

**必须：**

- 每个 agent 命令携带 `sessionId`、`turnId`、`tabId`、`targetId`、`generation`。
- 服务端拒绝过期 turn、旧 generation、已关闭 tab、已销毁 target 的命令。
- turn 开始记录当前 turn；turn 结束只清理该 turn 拥有的临时资源。
- turn 结束必须：取消在途输入、释放 held key/button、隐藏 agent cursor、清理临时 clipboard bridge、detach 临时 debugger、按策略关闭或保留 tab。
- `handoff` 与 `deliverable` 是显式状态；未标记的临时 tab 在 turn 结束后关闭，用户 tab 保留。
- Session dispose 后无孤儿 Chromium、WebSocket、timer、frame buffer 或 approval。

**验收方法：**

- 构造旧 turn 的迟到回调，确认不会关闭新 turn 的 tab。
- turn 结束前后检查进程、socket、timer、snapshot/grant 数量。
- handoff tab 跨 turn 保留；普通临时 tab 自动关闭。

### 4.4 用户接管

**必须：**

- UI 提供明确的 `Take control` / `Resume agent` 状态，不只靠隐藏光标。
- 用户第一次真实鼠标/键盘输入时，agent 输入在下一个事件循环内暂停；正在飞行的 agent 输入被取消或隔离，不能与用户抢同一个控件。
- 接管后 agent cursor 隐藏，导航限制与 annotation/site permission 门控同步关闭。
- 未完成的 approval 若绑定旧 tab/generation/origin，接管或导航后立即失效。
- 恢复 agent 必须显式操作；恢复后先取新 snapshot，不能复用接管前的元素 ID。
- agent 可主动请求 takeover，并结束当前 turn；原因限定为 `authentication/captcha/user_requested/other`。

**验收方法：**

- agent 连续输入时用户点击/打字，确认没有字符交错或重复点击。
- 接管后导航到新 origin，旧 approval 不能复用。
- 恢复后旧 snapshotId 被拒绝，必须重新读取。

### 4.5 实时 screencast

**参考配置：** 1280×800、JPEG q80、maxFps 20。P1 门槛：

- 静态页面首帧：导航完成后 ≤ 1.0s。
- 持续帧率：≥ 15fps；帧间隔 p95 ≤ 100ms。
- 输入到可见反馈：p95 ≤ 150ms。
- 滚动、打字、视频/动画场景不得出现 > 500ms 的连续卡死；允许丢帧，但必须报告丢帧。
- 30 分钟连续运行内存无单调增长；frame queue 有上限，旧帧可丢弃。
- resize / DPR / zoom 变化时必须重建 viewport 并立即请求 keyframe，不能继续用旧坐标。
- screencast 停止、窗口隐藏、Session dispose 后不再接收/解码帧。

**必须实现：**

- frame sequence、timestamp、viewport metadata、session/tab/target/generation。
- frame ack 与有界队列；慢客户端丢旧帧，不堆积 base64。
- 停止 screencast 的幂等清理。
- 输入坐标转换覆盖 CSS pixel、devicePixelRatio、zoom、scroll offset。

### 4.6 输入

**必须：**

- 鼠标：move、down/up、click、double click、right click、drag、wheel。
- 键盘：down/up、修饰键、功能键、keypad；文本插入与 IME composition。
- 坐标映射在 DPR 1/2、zoom 80%/100%/125% 下正确。
- 取消、接管、导航、turn 结束后没有 stuck mouse button 或 held key。
- 输入目标绑定 focus token；焦点丢失、元素移除、页面跳转时停止后续输入。
- 不通过任意 JS 执行完成核心点击/输入；P1 只允许白名单 CDP 方法。

**验收方法：**

- 在测试页记录 pointer/key/input/composition 事件序列。
- 输入中切换 tab、关闭侧栏、断线重连，确认无重复字符、无卡键。
- 用户与 agent 并发输入时，确认 takeover 状态机生效。

### 4.7 快照与观察

**P1 最小快照必须包含：**

- session/turn/tab/target/generation、snapshotId、URL、title。
- viewport 与 frame tree；至少支持主 frame 和同源 iframe。
- AX 或等价语义树：role、name、value、state、enabled、focused、editable、selected、bounds。
- 可见 DOM ref 或 backend node id，用于精确动作。
- credential redaction：password、OTP、token、secret 字段不返回明文。
- 节点数与序列化字节上限；超限时明确 truncated，不能静默截断。
- 动作后重新读取；旧 snapshotId 的动作返回 `stale_snapshot`。

**P1 可以不做：** AX diff、全量历史 revision、closed shadow root 深挖、跨源 OOPIF 自动动作。但必须对不支持的内容给出明确错误，不能假装成功。

### 4.8 侧栏体验

**P1 必须有：**

- 打开/关闭/最小化；地址栏；前进/后退/刷新；加载中、错误、离线状态。
- 当前 URL、标题、favicon、安全状态、agent 控制状态。
- zoom、find、截图复制、在外部浏览器打开。
- 权限提示绑定当前 tab/origin/generation；导航后旧提示失效。
- 页面崩溃/进程退出时显示可恢复错误，不能留下永久黑屏。
- 所有按钮有 keyboard shortcut 与可访问名称；canvas 有文字替代状态。

**P1 可以简化：** 单 Session 单活页；不做多标签栏、tab group、bookmark、history、annotation/comment/design mode。

### 4.9 安全与权限

**必须：**

- 只允许 HTTP(S)；拒绝 userinfo、DSH 自身 origin、非法 redirect。
- origin deny 优先于 allow；approval 不能绕过 policy。
- 每个 approval 绑定 session/turn/tab/origin/capability/actionHash/nonce。
- 页面内容永远标记为 untrusted，不直接进入系统指令。
- P1 不暴露 raw CDP、任意 JS、cookie/storage 读取、文件、下载、上传。
- 专用 local profile；不读取用户 Chrome/Edge profile 或 cookies。
- `--no-sandbox` 必须显式配置并记录风险；生产验收要么开启 Chromium sandbox，要么由用户书面接受隔离风险。

### 4.10 可靠性与可观测性

**必须：**

- Chromium 崩溃、WebSocket 断线、renderer crash 都能回到可恢复状态。
- 重连不重放有副作用的输入；迟到帧丢弃。
- 结构化日志记录 session/turn/target/generation、方法、结果、延迟、丢帧；不记录页面正文、表单值、cookie、token。
- 指标至少包括：首帧延迟、fps、frame interval p95、input latency p95、dropped frames、snapshot bytes/nodes、输入失败数。
- 30 分钟 soak test 无内存单调增长、无孤儿进程。

## 5. 明确不在 P1 范围

以下能力不应阻塞 P1，但必须在文档/UI 中明确"暂不支持"：

1. 多标签页、tab group、bookmark、浏览历史、跨窗口 tab 迁移。
2. 下载、上传、file chooser、page assets、跨 origin 文件传输。
3. raw CDP、任意 JavaScript、`Runtime.evaluate` 自由执行。
4. WebMCP、SIWC、browser auth 自动填凭据、CAPTCHA 自动处理。
5. annotation、comment、design mode、tweaks editor。
6. 云端 browser handoff、remote-hosted PiP、远端活动卡片。
7. full-page / element / crop 截图；P1 只做 viewport 截图。
8. AX diff 与增量 revision；P1 做有界全量快照。
9. 剪贴板二进制读写；P1 只做输入所需的最小文本路径。
10. WebRTC/屏幕录制/视频会议式实时流；P1 用本地 CDP screencast。
11. 外部 Chrome/Edge 扩展接管；P1 只操作 DSH 专用 Chromium。
12. 企业 DNR、云端策略同步、自动内容审查。

## 6. 专项复核：三个最容易被漏掉的点

### 6.1 "小窗口不抢屏幕"不是 CSS 能保证的

只要宿主调用 `show/focus/alwaysOnTop`，再小的浮动窗一样会抢屏幕。因此这必须是 OS 级测试，不是 UI 自测。

### 6.2 "用户与 agent 共用页面"不等于"共享截图"

如果 agent 操作的是 headless target，而用户看的是另一条截图流，两者可能短暂一致，但很难保证表单、焦点、滚动、选择、视频和 WebSocket 状态始终同步。P1 必须坚持一个 target、一个页面状态源；canvas 只是该 target 的视图。

### 6.3 "流畅实时画面"是本包最大技术风险

宿主原生合成（WebContents 直接上屏）与 JPEG screencast 是两条路径，后者天然多出编码、传输、解码、绘制延迟。P1 必须用数据证明可接受，并准备降级路径：降低分辨率、质量、帧率，或在宿主允许时切换原生渲染目标。不得用别种架构的流畅印象充当本包验收结果。

## 7. P1 放行条件

P1 只有同时满足以下条件才可放行：

- [ ] 20 次 open/close/navigate/reload 的 OS 焦点变化为 0。
- [ ] 用户与 agent 在同一 Session、同一 target 上双向可见状态。
- [ ] 协议具备 session/turn/tab/generation，旧命令会被拒绝。
- [ ] takeover/pause/resume 状态机通过并发输入测试。
- [ ] screencast 达到首帧、fps、帧间隔、输入延迟与 30 分钟内存门槛。
- [ ] 输入覆盖 DPR/zoom/IME/取消清理，无卡键、漏键或重复键。
- [ ] 快照有版本、redaction、节点/字节预算与 stale 拒绝。
- [ ] turn 结束与 Session dispose 无残留资源。
- [ ] P1 安全负面清单全部生效，`--no-sandbox` 风险已显式处理。
- [ ] 侧栏基本状态、权限提示、错误恢复、可访问性完整。

## 8. 未验证项

- 未测量本包 screencast 在参考机上的首帧/fps/延迟/内存（§4.5 是门槛，不是结果）。
- "用户每次输入即自动暂停 agent"未作既成陈述，仅有 §4.4 的状态机规格。
- 侧栏形态在 Web 宿主与桌面宿主的全平台渲染回退矩阵未做完整验证。
- `--no-sandbox` 是否为特定 harness 的硬限制，未做运行时复验。
- 真实站点的跨源 iframe、WebSocket、视频、IME 与权限弹窗兼容性未验证。

---

## 修订记录（只记本包可自证的改动；原文含逐行锚点的版本已迁出产品仓）

- **2026-12-13 发布面收口（本文件现行写法）**：删除对第三方产品的文件名、行号、内部符号名与安装路径引用；此类引用迁至产品仓之外单独维护。行为条款本身（§2–§8）保留，措辞改为"本包要求自身满足的性质"。
- **2026-12-09 / 12-10 累计校准**：更正了 6 处早期误读（挂载代次不是组件直接 prop 而是挂载权语义；deliverable 的免关通例；观察三件套位于服务层而非面板 bundle；取消语义是逐条前置检查；截图 clip 坐标域为 document 原点 + CSS 像素；§3/§4.4 的"缺接管状态机"已过时——本包 `switchToUser` 链路已实现 releaseHeldInputs→control 翻转→bumpGeneration→invalidateSnapshot→clearApprovedOrigins→emit）。上述每条都由本包测试或代码可复核，原始取证锚点不在仓库内。
