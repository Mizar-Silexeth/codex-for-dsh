# DSH 侧栏接驳面勘察报告（T002）

> 调研对象：本机 DSH 源码检出（下文统一记作 `$DSH_SRC`，git HEAD `e67b6e79`，只读）
> 对照插件：`codex-for-dsh-agent-browser` 0.2.7（浮动窗 + headless Chromium screencast）
> 结论口径：**S** = 源码直证（读过该行）；**X** = 跨文件静态关系（多处对照推出）；**I** = 推断（无直接源码）；**U** = 未验证（需真跑）
> 纪律：全程只读，未修改 DSH 源码检出、未改 profile、未装插件、未重启、未截屏、未触碰屏幕、未启动任何进程。

---

## 0. 摘要与决定性结论

| # | 问题 | 一句话答案 | 证据等级 |
|---|---|---|---|
| 1 | 外部插件能否新增右侧栏 tab？ | **能，且这就是官方唯一推荐路径**：两阶段注册——`ctx.sidebarRightTabs.register(definition)` 声明类型 + `ctx.slots.inject('sidebar.right.pane.tab')` 提供 body，生命周期挂 `ctx.effect`，持久化由框架按 Session 自动写 localStorage。 | S |
| 4 | 不改 `apps/desktop` 主进程能否让 agent 的 CDP 操作落到侧栏 webview guest？ | **真 CDP（`WebContents.debugger.sendCommand`）不行——必须改壳**；但**一个可观的子集（executeJavaScript / sendInputEvent / capturePage / insertCSS / findInPage）不改壳就能用**，因为 guest 元素就在宿主文档里，而插件 JS 就跑在宿主主世界。 | S |
| 5 | 纯 Web（3080 浏览器）场景 | **`window.electronBridge` 在 DSH 全仓不存在**（0 命中）；桌面探测的官方写法是 `'dshDesktop' in globalThis`。`ui-sidebar-browser` 的分发就靠这一个字段，Web 下自动落 iframe，这就是我们做双后端的现成模板。 | S |

**最重要的一条工程判断**（决定要不要动 Electron）：
改壳这件事本身不难（`apps/desktop` 4 个文件、约 60 行、纯 additive），**真正难的是"谁替 agent 发这条 CDP 命令"**。DSH 的 agent 工具活在 **Host（Node 子进程）**，而 guest 的 `WebContents` 活在 **Electron 主进程**，中间隔着一条**闭合枚举的子进程 IPC 协议**——而且这条协议对未知消息的处理是 `this.fail()` + `child.kill('SIGTERM')`（`host-process.ts:241-245`）。也就是说：**扩那条子进程协议 = 埋一个版本错配就整台 DSH 崩的雷**。正确的做法是让 **renderer 当 CDP 中继**（走插件已有的 WS 控制面 + 一条新 `ipcMain.handle`），旧壳上只会得到 "No handler registered" 的软失败。

---

## 1. 接驳面总表

| 接驳面 | 定义位置（文件:行） | 第三方插件可达性 | 能力范围 |
|---|---|---|---|
| `SlotMap` 槽位体系（`sidebar.right.pane.tab` 等） | `packages/client/ui-sidebar-right/src/client/contract/slots.ts:41-106` | ✅ 可达（`declare module` 增补） | 右栏 body/title/guide/menu 四个座位 |
| `ctx.sidebarRightTabs`（tab 类型注册表） | `.../ui-sidebar-right/src/client/tab-registry.ts:229-281`；provide 于 `.../client/index.ts:182` | ✅ 可达 | 注册/接管 tab 类型；`extension` band 可盖 `builtin` |
| `ctx.sidebarRight`（导航与呈现面） | `.../ui-sidebar-right/src/client/service.ts:216-298`（接口）、`:301-865`（实现）；provide 于 `.../client/index.ts:183` | ✅ 可达 | `openTab/openResource/close/split/float/dock/registerCloseHandler` |
| `ctx.slots.inject/register` | `packages/client/ui-renderer/src/client/registry.ts:209`（inject）、`:181`（register）、`:120`（class） | ✅ 可达 | 纯 UI 挂载 |
| `window.dshDesktop.browser`（桌面 guest 桥） | `packages/client/ui-sidebar-browser/src/types.ts:19-27`；实现 `apps/desktop/src/preload-browser.ts:7-32`；暴露 `apps/desktop/src/preload-app.ts:128` | ✅ 可达（只读现成字段） | **只有** `acquire / release / onOpenRequested` |
| `window.dshDesktop`（产品 API 全集） | `apps/desktop/src/ipc.ts:93-111` | ✅ 可达 | fileActions / browser / fileDrag / keyboard / shortcuts / deviceInfo / updates |
| `<webview>` DOM 元素自身 | Electron `electron.d.ts:20063-20717` | ✅ 可达（DOM 里就有） | executeJavaScript、sendInputEvent、capturePage、insertCSS、findInPage、getWebContentsId… |
| `ipcMain.handle` 新通道 | `apps/desktop/src/main.ts:821-961` 等 43 处，全硬编码；通道表 `ipc.ts:12-47` | ❌ **需改壳** | 唯一通往 `WebContents.debugger` 的路 |
| `contextBridge.exposeInMainWorld` 新桥 | 5 个 preload 文件（全在 `apps/desktop/src/`）；`packages/` 下 **0 处** | ❌ **需改壳** | renderer 能力的唯一来源 |
| guest `webPreferences` / guest preload | `apps/desktop/src/browser-guests.ts:82-91` | ❌ **需改壳（且被显式对抗）** | 所有 preference 删空重写，`webviewTag:false`、无 preload |
| Host ↔ Electron 子进程 IPC | `apps/desktop/src/host-process.ts:28-47`（枚举）、`:64-111`（校验）、`:308-339`（control） | ❌ **需改壳（闭合枚举，未知消息杀 Host）** | starting / ready / platform-session / fatal / update-tasks / quit-inspection / file-drag-resource / shutdown-complete / plugin-operation |
| `apps/desktop-host` 注入函数 | `apps/desktop-host/src/index.ts:12-19` | ❌ 不可达 | 4 个私有 helper，非 Service、非 `@Remote` |
| `ctx.webServer.register / registerUpgrade / registerFallback / tapIndex` | `packages/host/webserver/src/index.ts:445 / 460 / 477 / 519` | ✅ 可达（**host 侧**插件） | 任意 HTTP 路由 / 裸 WS upgrade / 兜底 / HTML 改写 |
| `webserver/index-inject` 事件（`script`/`html`/`style`/`global` 行） | `packages/host/webserver/src/index.ts:44`、`:725-738`；解释器 `packages/client/web/src/apply-injections.ts:28-29`；桌面侧交给 renderer `main.ts:825` | ✅ 可达（host 侧） | 向 `dsh-app://app` 文档注入任意主世界 JS——但**仍进不了主进程** |
| `ctx.tools.register / ctx.tools.guard` | `docs/architecture.md` 「Add a model-facing capability」；本插件用例 `packages/tools/src/runtime.ts:148`、`:205` | ✅ 可达（host 侧） | 给 agent 加能力；可 spawn/附着**外部** Chromium |
| `ctx.configEditor` | `packages/boot/config-editor/src/index.ts:14-19`、`:26-44` | ✅ 可达（host 侧） | **只改配置**（profile patch 的条目 config），不改代码、不注册能力 |
| cordis 插件能力/权限声明 | 全仓搜索 `capability`/`permission` 清单 | — | **不存在这种机制**：`dsh.client` 合法字段只有 `platform / inject / external / immediately`（`packages/client/modules/src/client/manifest.ts:173-193`） |
| `ctx.desktop` / `DesktopBridge` / `electronBridge` / `window.electron` | — | — | **全仓 0 命中，不存在** |

**读法**：✅ 的这些都是"插件内可完成"的地基；❌ 的四行合起来就是 Q4 的答案边界。DSH 的安全模型不是"给权限名再 gate"，而是**根本不给那个 API**（`apps/desktop/README.md:148` 明文：*"No renderer receives filesystem access, raw Electron IPC, a shell, or arbitrary pnpm arguments."*）。

---

## 2. 问题 1：右侧栏 tab/panel 注册契约

### 2.1 外部客户端插件**能**新增右侧栏 tab（S）

注册是**两阶段**的，全部走公开服务，官方自己在注释里点名"外部包照这条路走"：

> `packages/client/ui-sidebar-right/src/client/index.ts:22-25`
> *"Tab types register in two stages: the type itself into `ctx.sidebarRightTabs`, its body into the keyed `sidebar.right.pane.tab` seat under the same kind. The guide registers through those stages unmodified, exactly as a type shipped from another package does — `ui-sidebar-documentpreview` is the live proof."*

`ui-sidebar-documentpreview`（一个独立包）的注册就是两行：
- `packages/client/ui-sidebar-documentpreview/src/client/index.ts:94` → `ctx.sidebarRightTabs.register(textDefinition())`
- `.../index.ts:104` → `ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(...))`

### 2.2 注册函数 / key / 生命周期 / 持久化（逐项定位）

| 要素 | 位置 | 说明 |
|---|---|---|
| **四个座位（槽位契约）** | `ui-sidebar-right/src/client/contract/slots.ts:41-106` | `rightbar.session`(43)、`sidebar.right.pane.tab`(**59-64**)、`sidebar.right.pane.tab.title`(**73-78**)、`sidebar.right.tab.guide`(84)、`.guide.actions`(91)、`.guide.entry`(93)、`sidebar.right.tab.menu.item`(105) |
| **stage one：类型声明接口** | `tab-registry.ts:94-139`（`SidebarRightTabDefinition`） | 必填 `id`、`kind`、`title(address)`；可选 `multiple`(106)、`keepMounted`(108)、`patterns`(119)、`priority`(121)、`canOpen`(130)、`guide`(138) |
| **stage one：注册函数** | `tab-registry.ts:253-281`（`register`） | `id` 重复即 throw(258)；同 `kind` 冲突判定在 `coexists`(181-183) |
| **stage one：ctx 挂载点** | `ui-sidebar-right/src/client/index.ts:91-98`（`declare module '@deepseek-ai/cordis'`）、`:182-183`（`ctx.reflect.provide('sidebarRightTabs', tabs)` / `provide('sidebarRight', controller)`） | 服务名 = `sidebarRightTabs` / `sidebarRight`，任何插件在 `inject` 里写名字即可拿到 |
| **stage two：body 注册（keyed）** | `ui-sidebar-browser/src/client/index.ts:82-95`；`ui-sidebar-terminal/src/client/index.ts:95-99` | key 用 **definition 的 `id`**（不是 kind）：`{ name:'sidebar.right.pane.tab', key: BROWSER_ID, ... }` |
| **stage two：title 注册** | `ui-sidebar-browser/src/client/index.ts:102-104`；`ui-sidebar-terminal/src/client/index.ts:100-102` | 不注册则用开 tab 时抓的 `title(address)` |
| **dispatch key 语义** | `tab-registry.ts:99-101`（注释）、`:20-22`（文件头） | *"the key its body and title register under"*；座位按「当前生效定义的 `id`」找 body |
| **生命周期** | `tab-registry.ts:270-280`（`ctx.effect(...)` 包住 add/remove，返回幂等 disposer）；`contract/slots.ts:205-207`（`tab.signal`：**只在记录消失或本插件卸载时 abort**，隐藏/切 Session 不 abort）；`tab-domain.ts:49-63`（`TabOccurrence`：`id`/`signal`/`navigation`/`tabActions`） | 插件卸载 → 所有 occurrence abort → 资源 pin 释放（`index.ts:186-192` 注释） |
| **持久化（布局）** | `persistence.ts:7`（命名空间 `dsh.sidebar-right.v1`）、`:63-79`（读+schema 校验+引用校验）、`:86-91`（写）、`:97-101`（清）；接线在 `stores.ts:325-328`（`defineStore`）、`:512-522`（`create(scopeKey)` 覆写里按 Session 读回/写盘） | 我们的 tab **自动**被持久化：layout 里存 `kind/contentId/title`(20) |
| **持久化（tab 内状态）** | `ui-sidebar-browser/src/client/browser/store.ts:20-35`（`persist: 'dsh.sidebar-browser.v1'`） | 自带命名空间即可，框架不管内容 |
| **打开方式** | `service.ts:250`（`openTab(kind, {params})`）、`:243`（`openResource(address, ...)`）、`:416-419`（`openTabIn(sessionId, ...)` 供 tab 内部动作）、`:661-681`（`openTabFromTarget`，快捷键/引导页用） | page 地址由框架拼：`sidebar://<kind>`（`contract/seed.ts:45-47`）；`multiple:true` 时再挂 uuid（`service.ts:482`） |
| **关闭钩子** | `service.ts:317-321`（`registerCloseHandler(kind, handler)`）；调用点 `:437-440` | terminal 用它做进程回收：`ui-sidebar-terminal/src/client/index.ts:76-78` |
| **导航参数（类型增补）** | `contract/params.ts:32`（空 map）+ `ui-sidebar-browser/src/client/index.ts:32-37`（`declare module ... { interface SidebarRightTabParamsMap { browser: { url?: string } } }`） | 我们的 kind 照抄这段 |
| **引导页条目（可发现性）** | `tab-registry.ts:62-83`（`SidebarRightGuideEntry`）+ `ui-sidebar-terminal/src/client/index.ts:72-75`、`ui-sidebar-browser/src/client/definition.tsx:22-25` | `guide:[{id:'new', order, title, description, icon, commandId}]` |

### 2.3 `ui-sidebar-terminal` 是怎么进去的（逐条枚举，S）

这是最干净的第三方范式，七件事：

| 步骤 | 行号（`packages/client/ui-sidebar-terminal/src/client/index.ts`） |
|---|---|
| ① 声明依赖服务 | `:24` `export const inject = ['slots','locale','sidebarRight','sidebarRightTabs','webTerminals','theme','shortcuts']` |
| ② 注册类型（stage one，`priority:'builtin'`、`multiple:true`） | `:72-75` |
| ③ 注册 body（stage two，key = 包名） | `:95-99` |
| ④ 注册 title | `:100-102` |
| ⑤ 注册引导页卡片 | `:87-94`（`sidebar.right.tab.guide.entry`） |
| ⑥ 注册快捷键 → 打开本 kind | `:55-70`（`ctx.sidebarRight.openTabFromTarget('terminal', target)`） |
| ⑦ 关闭钩子 + 反向自动开 tab（agent 建的 terminal 自动出现在侧栏） | `:76-78`；`:103-112`、`:128-143`（挂 `conversation.session.header.actions` 观察 roster） |

**第 ⑦ 条对我们极重要**：terminal 已经证明「**agent 侧新建的资源，客户端侧栏自动长出 tab**」这条链路是官方支持的形态——我们做 agent browser 侧栏化时可以照抄（用 `ctx.sidebarRight.openTabIn(sessionId, 'agent-browser', {params:{url}})`，`:107` 是同款调用）。

### 2.4 `shell.overlay`（现状用的洞）与右栏的关系

- 本插件现在挂 `shell.overlay`：`packages/client/index.js:1921-1927`；`registerClient` 在 `:1913`；模块注册在 `:1943-1952`（`window.__ModuleLoader__.load({ id, factory })`，`inject: ['slots','locale','connection']`）。
- `shell.overlay` 是**列表洞（可叠加）**，而 `root` 是**单例洞**——`ui-renderer/src/client/registry.ts:36-44` 明确警告"不要注册到 root，要叠加请注册 `shell.overlay`"。
- 侧栏 tab 用的是**按 key 分派的洞**，与 overlay 完全不相干，两者可共存（浮动窗可保留为回退）。

### 2.5 插件被装进浏览器图的门槛（X）

- 客户端包必须 `dsh.client.platform === 'web'` 才会进浏览器装配图：`packages/client/modules/src/index.ts:916`（`if (decl === undefined || decl.platform !== 'web') return null`）。
- 字段校验：`packages/client/modules/src/client/manifest.ts:173-193`（`platform` 必须是字符串；合法值实测全仓 18/18 都是 `"web"`，没有 `"desktop"`）。
- 装配来源是 **bundle patch 层的条目**：`apps/web/tests/assembled-boot.ts:94-126` 用与 `dsh web` 相同的 `composeEntries` + 包声明推出图；本插件 `package.json:26-33` 已经完整声明（`dsh.bundle.patch` + `dsh.client`）。→ **我们已有装进侧栏的资格，无需新增任何 manifest 字段。**

---

## 3. 问题 2：`ui-sidebar-browser` 的页面模型与桌面桥

### 3.1 四层职责（S）

```
BrowserInjected（Session 级回调面）
  └─ createBrowserControllers()  browser/BrowserController.ts:214-266   ← 持有 tabId→Controller 表
       └─ BrowserController      browser/BrowserController.ts:32-169    ← 地址校验/状态聚合/生命周期
            ├─ BrowserPage       browser/BrowserPage.ts:14-17           ← { frame, presentation } 二件套
            │    ├─ BrowserFrame browser/BrowserFrame.ts:30-42          ← 导航状态机（carrier 无关）
            │    │    ├─ IframeImpl         browser/IframeImpl.ts:10-104
            │    │    └─ ElectronWebViewImpl electron/ElectronWebViewImpl.ts:17-271
            │    └─ BrowserPresentation view/BrowserPresentation.ts:2-9 ← mount(viewportId)→disposer
            │         ├─ IframePresentation         view/IframePresentation.ts:23-88
            │         └─ ElectronWebviewPresentation electron/ElectronWebviewPresentation.ts:27-94
            └─ BrowserPersistence  browser/BrowserPersistence.ts:18-44  ← 可序列化记录 + checkpoint 工具
```

- **BrowserController**：`loadUrl`(:110-115) 先 `parseBrowserAddress` 校验，失败只发 `addressFailure`(:159-161) 不导航；`start(initialUrl)`(:94-98) 幂等消费一次开 tab 参数；`mount(viewportId)`(:85-88) 只挂 presentation，**不转移所有权**；`dispose()`(:146-153) 幂等（`disposal` 复用）；订阅 frame 变化并只在 URL 变时清 `addressFailure`(:63-71)。
- **BrowserFrame 状态机**（`BrowserFrame.ts:12-21`）：`address: 'empty'|'requested'|'observed'|'unknown'`。Electron 实现在 `loadUrl` 置 `requested`(:82)，`dom-ready`/`did-navigate` 后 `observe()` 读 `getURL()` 成功才置 `observed`(:219-221)。
- **ElectronWebViewImpl 私有状态**（S）：`ready`、`pending`、`revision`、`firstDocument`、`lease`、`element`、`initializing`、`disposal`、`attachment`、`releases`（`:19-32`）。关键不变量：`attach()` 前 `pending` 必须留档（`:56`），`detach()` 落盘 `pending` 后丢 guest（`:65-70`），`createGuest` 失败先 `dropGuest` 再 `commandFailed`（`:135-141`），`dispose` 等 `dropGuest` + `initializing` + 所有 `releases`（`:112-120`）。
- **BrowserPersistence**：只存「可读回的最小事实」——`entries/index/request/navigation/failure`（`BrowserPersistence.ts:18-24`）。**Electron 分支不序列化原生历史**，只 `browserAddressCheckpoint` 存当前地址（`:41-44`；调用点 `ElectronWebViewImpl.ts:234-238`）。

### 3.2 `DesktopBrowserBridge` 完整接口面（S，全文只有 3 个方法）

`packages/client/ui-sidebar-browser/src/types.ts:19-27`：
- `acquire(workspace: string): Promise<DesktopBrowserReservation{lease,partition}>`
- `release(lease): Promise<void>`
- `onOpenRequested(lease, listener): () => void`

注释直接自述边界（`types.ts:19`）：*"Origin-scoped operations; **no Electron objects or arbitrary IPC cross this interface.**"* → **接口面上不存在任何 CDP/输入/截图入口**。preload 实现：`preload-browser.ts:20-22`（`ipcRenderer.invoke(DESKTOP_IPC.browserAcquire|browserRelease)`）+ `:9-18`（`browserOpenRequested` 事件按 lease 分线）。

### 3.3 lease 语义（S）

**获取**：`browser-guests.ts:29-42`。`workspace` 必须是 1..4096 字符串（30-32）；按 workspace 缓存 partition（33-38），**同 workspace 共享同一 partition**；`lease = randomUUID()`，登记 `{owner: <宿主 WebContents>, partition, attached:false}`（39-40）。
**挂载校验**（`will-attach-webview`，`:72-93`）：从 `params.src` 的 `about:blank#<lease>` 反解 lease（73-74）；四道门——存在、owner 是宿主、未被占用、`params.partition === lease.partition`，任一不过 `event.preventDefault()`（76-79）；过则**删空所有 webPreferences 再重写固定集**（82-91）。
**绑定 guest**（`did-attach-webview`，`:94-128`）：等首次 `dom-ready`（即 about:blank 引导文档）→ 再核 lease + `lease.guest === undefined`（98-105）→ 存 `lease.guest = guest`、`lease.releaseInput = attachInput(guest, id)`（106-109）→ 装 popup 转开（111-119，`owner.send(DESKTOP_IPC.browserOpenRequested, {lease,url})` 后 **一律 deny**）、主框架导航白名单（120-125）、禁嵌套 webview（126）、吞掉 basic-auth 弹窗（127）。
**释放**：`:49-63`，非本人 owner 直接 throw（54）；`releaseInput()` + 删表 + `guest.close({waitForBeforeUnload:false})` 并等 `destroyed`（55-62）。
**兜底回收**：`:129-138`，宿主主框架导航、渲染进程崩溃、窗口销毁 → `releaseAll()`。
**客户端侧的等价纪律**：`ElectronWebViewImpl.ts:144-151`（acquire 返回时若已 abort 就地 release）、`:252-270`（dropGuest→release，release 失败只 log 且被 `releases` 集合记账）。
**partition 命名**：`dsh-sidebar-browser-${randomUUID()}`（`:35`），**进程级生命周期、不随 tab 关闭清理**（注释 `:15`、`:45`），workspace 身份由 `electron/workspace.ts:11-32` 解析（`cwd:<path>`，未分组退化为 `session:<sessionId>`）。

### 3.4 guest 的隔离策略（S，全文读完）

- 权限三刀全关：`setPermissionRequestHandler(()=>false)` / `setPermissionCheckHandler(()=>false)` / `setDevicePermissionHandler(()=>false)`（`:142-144`）；`setDisplayMediaRequestHandler(callback({}))`（145）；下载一律 preventDefault（146）。
- 网络：只放 `http/https/ws/wss`，且**禁止带 userinfo**、**禁止访问当前 DSH Host**（`isApplicationHost`，147-153 + 163-169）；`about/data/blob` 例外；其余协议一律 cancel。
- ⚠️ **对方案的硬约束**：guest 连"我们自己的 DSH Host 地址"都被 cancel。→ **任何注入 guest 的驱动脚本都不可能被允许回连 `/agent-browser/ws`**；反馈必须走 renderer（`executeJavaScript` 的返回值），不能走网络。
- ⚠️ 二次约束：`allowedNavigation` 只放 http/https + 无 userinfo + 非 app host（156-161），`will-frame-navigate`/`will-redirect` 双重把关（120-125）→ 侧栏 guest 打不开 `file://`，也打不开 DSH 自身的 `dsh-resource://`。

---

## 4. 问题 3：桌面壳 ↔ Node Host 的通信通道

### 4.1 子进程 IPC 消息全集（S）

**入站（Host → 壳）**，联合类型在 `host-process.ts:10-47`：
`ready{url,injections?}`(10-14) · `fatal{message,diagnostic?}`(16-21) · `platform-session{session|null}`(23-26) · `starting{runId}`(28-30) · `shutdown-complete`(31) · `file-drag-resource{requestId,resource|null,error?}`(32-36) · `update-tasks{requestId,active,error?}`(37-41) · `quit-inspection{requestId,activeTasks,scheduledTasks,error?}`(42-47)；另有在类型外旁路处理的 `plugin-operation{record}`(230-240)。

**分发**：`host-process.ts:229-259`。**关键**（241-245）：
```
if (!isDesktopHostEvent(message)) { this.fail(new Error('dsh desktop host sent an invalid IPC event')); child.kill('SIGTERM'); return }
```
校验器 `isDesktopHostEvent` 是 `switch(candidate.type)` + `default: return false`（64-111）。**→ 协议是闭合枚举，且"新增消息"在旧壳上 = 直接 SIGTERM 掉整个 Host。**

**出站（壳 → Host）**：`shutdown`(352)、`update-tasks{action}`(279)、`quit-inspection`(290)、`file-drag-resource{address}`(303)、`file-drag-cancel`(321)——同样只这 5 种，Host 侧的 `process.on('message')` 也只认这几种并**静默 return**（`apps/desktop-host/src/index.ts:70-126`）。

### 4.2 Host 有没有回调 Electron 主进程的既有通道？（S，答案：除 HTTP/WS 外没有）

`DesktopHostProcess` 暴露的方法只有 `start/updateTasks/inspectQuit/resolveDragResource/stop`（`host-process.ts:208/278/289/300/347`）。`control()`(308-339) 的 request 联合类型写死三项（309-310）。壳侧**不存在**任何"泛化 passthrough / RPC 注册表"。`apps/desktop-host/src/index.ts:12-19` import 的四个 helper（update-tasks / quit-inspection / platform-session / operation-diagnostics）是普通函数，不 provide 成 cordis 服务、不标 `@Remote`，插件不可达。

### 4.3 `preload-app.ts` 暴露的桌面能力面（S，可复用清单）

| 字段 | 行号 | 是否对我们有用 |
|---|---|---|
| `protocolVersion: 1` | `:18`、门槛 `:72`（browser 侧）/`:128`（暴露） | ✅ 特性探测锚 |
| `fileActions.save / readClipboardImage` | `:19-23` | 可复用（导出截图落盘） |
| **`browser.acquire / release / onOpenRequested`** | `:24` → `preload-browser.ts:20-30` | ✅✅ **可复用：不改壳就能拿到 guest 租约与 partition** |
| `fileDrag.*` | `:25-35` | 拖拽上传 |
| `keyboard.closeWindow / subscribe` | `:37-57` | ✅ 内含 guest 焦点判定（`:44` `iframe[data-sidebar-browser-frame]`、`:49` `webview[data-sidebar-browser-frame]`）——证明 DSH 已有"侧栏内嵌页的键盘归属"机制，我们注册同名 dataset 即可白拿 |
| `shortcuts.get/edit/recording/subscribe` | `:58-67` | 快捷键持久化 |
| `deviceInfo()` | `:36` | 反馈问卷 |
| `updates.*` | `:68-85` | 无关 |

同文件其它全局：`dshOnboarding`(:90)、`__DSH_DIRECTORY_PICKER__`(:104)、`__DSH_HOST_PATHS__`(:110)、`dshDesktopBoot`(:113)、`dshPlatform`(:117)、`__DSH_LOCALE__`(:131)。鉴权：`assertDesktopSender`（`ipc.ts:121-128`，只认 `dsh-app:` + 白名单 hostname）+ `assertProductSender`（`main.ts:508-515`，再要求 sender 是主窗 mainFrame）+ 通道注册点 `main.ts:837-844`。

> 关键推论（X）：**鉴权只认"你是不是 DSH 应用文档的主帧"，不认"你哪段代码"**。第三方 client 插件的 JS 就跑在这个文档的主世界，所以 `window.dshDesktop.browser.acquire()` 对我们**天然可用**——不需要任何授权动作。

---

## 5. 问题 4（决定性）：真 CDP 落不到 guest 上，官方扩展点已穷尽

### 5.1 逐个扩展点验证（全部 S）

| 官方扩展点 | 验证 | 结论 |
|---|---|---|
| **cordis `ctx` 注入** | 全仓 183 处 `declare module '@deepseek-ai/cordis'` 的 `interface Context` 增补逐条抽取（排除 node_modules / lib / tests），**无一项名为 `desktop`/`electron`/`webContents`/`debugger`/`native`**；最近邻只有 `cuaAccess`（`packages/experimental/cua/src/access.ts:34`，管**原生权限同意**，非 CDP）。右栏相关的两项是 `sidebarRight`/`sidebarRightTabs`（`ui-sidebar-right/src/client/index.ts:91-98`），纯 UI。见 §1 表 | ❌ 无落点 |
| **`DesktopBridge` / `window.dshDesktop`** | `ipc.ts:93-111` 是全字段；`types.ts:19-27` 里 browser 只有 3 方法，注释自述"不传 Electron 对象、不传任意 IPC" | ❌ 无 debugger |
| **`ipc` 命名空间** | 通道表硬编码 `ipc.ts:12-47`（34 条 `dsh-desktop:*`）+ `platform-ipc.ts:3-9` + welcome/update-dialog/mandatory 各自表；`ipcMain.handle/on` 共 43 处全在 `apps/desktop/src/`；**`packages/` 下 `contextBridge.exposeInMainWorld` 0 处** | ❌ 无动态命名空间 |
| **`shell.overlay`** | `ui-slots` 洞（`registry.ts:36-44`）纯 React 挂载；本插件 `packages/client/index.js:1921` 用法即证 | ❌ 无主进程能力 |
| **`configEditor`** | `packages/boot/config-editor/src/index.ts:14-19`（`/** Persistent edits to the active profile's plugin configuration. */`）+ `:26-27` `static inject = ['loader','profileContext']`，只读写 patch 条目 config | ❌ 只改配置，不改能力 |
| **`webServer.register / registerUpgrade / registerFallback / tapIndex`** | `packages/host/webserver/src/index.ts:445/460/477/519`；本插件已在用（`packages/host/index.js:118-143`） | ✅ 可达，但**只到 Host 的 HTTP/WS**，够不到 Electron |
| **`webserver/index-inject` 的 `script` 行** | `packages/host/webserver/src/injections.ts:16-31`（global/script/script-src/script-preload/style/html）；解释器 `packages/client/web/src/apply-injections.ts:28-29` 直接塞 `<script>`；桌面侧 `main.ts:825` 把 `injections` 交给 renderer 走同一解释器 | ✅ 可达，但**注进去的仍是 renderer JS**，权限等同于我们已经有的主世界代码 → 对 CDP 零增益 |
| **`@Remote` RPC** | `docs/api-gateway.md:9-13`：只有标了 `@Remote` 的 host 方法进 `ctx.remote`，壳不参与 | ❌ 无桌面方法可远调 |
| **Electron 主进程侧插件系统** | `apps/desktop/src/*.ts` **不 import 任何 cordis/loader/plugin host**（仅 `main.ts` 两处 type-only import），且**无一处动态 `import(`** | ❌ 壳根本不认识"插件"概念 |
| **能力/权限声明机制** | `dsh.client` 合法字段仅 `platform/inject/external/immediately`（`packages/client/modules/src/client/manifest.ts:179-191`）；全仓搜 `desktop.cdp`、`browser.debugger` 之类权限名 → 未找到 | ❌ 无"申请权限"这条路 |
| **远程调试口（生产）** | `apps/desktop/src/` 内 `app.commandLine.appendSwitch` **0 命中** → **打包后的 DSH 桌面壳不开放任何 CDP 口**。可调试口子只有 Node inspector（`main.ts:229-233` `DSH_DESKTOP_HOST_INSPECT_PORT` + `host-process.ts:213`），那是 **Node 进程调试，不是 renderer/guest 的 CDP** | ❌ 生产不可达 |
| **远程调试口（开发态，重要）** | `apps/desktop/scripts/dev.ts:87` 与 `apps/desktop/scripts/development-app.ts:73` **就在 Electron 启动参数上写死 `--remote-debugging-port=<rendererPort>`**（macOS 走 `development-app.ts` 生成的 launcher，非 mac 走 `dev.ts:85-90` 直传），并配 `--inspect=<mainPort>`、`DSH_DESKTOP_DEV_APP=1`（`development-app.ts:66`） | ⚠️ **仅开发态**，但对我们是金矿：见 §9 的「验证前置 C-dev」 |
| **官方文档明文** | `apps/desktop/README.md:148`（*"Electron exposes no plugin-management IPC…"*）、`:152`（guest 无 nodeIntegration、无 guest preload）、`packages/client/AGENTS.md:27` Data-access ladder 第 3 条（*"anything else is a new framework extension point and needs main-thread arbitration"*）、`docs/architecture.md:144-170`「Where new behavior goes」全表**无一行桌面/Electron/CDP**、`docs/capability-seams.md` 全表 grep `webview|electron` **0 命中** | ❌ 官方立场明确 |
| **`webContents.debugger` 在本仓的存在证据** | `apps/desktop/src/`：**0 命中**。唯一出现处是测试夹具 `apps/desktop/tests/fixtures/mandatory-frame.mjs:16,21`（`webContents.debugger.attach('1.3')` + `sendCommand('Input.dispatchMouseEvent')`） | ✅ 反证：DSH 从未把该能力接进产品链路 |

### 5.2 判定：**必须改壳**（若目标是 Codex 同款真 CDP）

（把话说直，不留含糊余地。）

`WebContents.debugger` 在 Electron 44.7.0 的类型上只有一个入口：`electron.d.ts:18931`（`readonly debugger: Debugger`），而 `class Debugger`（`7573-7712`）的唯一发命令口是 `sendCommand(method, commandParams?, sessionId?)`（`7711`）。这个对象**只活在主进程**：
- `interface WebviewTag`（`20063-20717`）内**没有任何成员类型是 `Debugger`/`WebContents`**；
- 没有 `getWebContents()`，只有 `getWebContentsId(): number`（`20385`），数字换对象要靠 main 的 `WebContents.fromId`（`16271`）；
- `Electron.Renderer` 命名空间（`26179-26518`）**不含** `Debugger`/`WebContents`/`Session`/`App`，只给 `contextBridge`/`ipcRenderer`/`webFrame`/`webUtils`（`26181-26187`）。
- ⚠️ 陷阱（U，但类型层已看清）：`declare module 'electron'` → `Electron.CrossProcessExports`（`27331`）里**同时**有 `session`/`webContents`/`Debugger`，所以 renderer 的 TS 里 `import { session } from 'electron'` **能编译过但运行时 undefined**。验收必须真跑。

→ **DSH 的 8 个官方扩展点（cordis ctx / 注入服务 / desktop bridge / ipc 命名空间 / shell.overlay / configEditor / webServer 路由 / index-inject）逐个验证完毕，没有一个能把 `debugger.sendCommand` 交到插件手里。真 CDP 必须改 `apps/desktop`。**

### 5.3 但这条结论有两个重要补语（这才是对用户有用的部分）

**补语一：renderer 不改壳就能拿到 guest 的一个大子集。**
`<webview>` 元素就挂在侧栏 body 的容器里（`ElectronWebviewPresentation.ts:53-60` 建元素、`:72` `host.append`），而我们的 JS 与它同文档同主世界。以下全部是 **WebviewTag 原生方法、零改壳**（行号为 `electron.d.ts`）：

| 能力 | 方法 | 对应 CDP |
|---|---|---|
| 任意 guest JS | `executeJavaScript(code, userGesture?)` | **20362** | `Runtime.evaluate`（同源世界版） |
| 注入/撤销 CSS | `insertCSS` / `removeInsertedCSS` | **20417 / 20516** | `CSS域`（近似） |
| 原生输入事件（**trusted**） | `sendInputEvent(event)` | **20550** | `Input.dispatchMouseEvent` / `dispatchKeyEvent` |
| 像素快照 | `capturePage(rect?) → NativeImage` | **20325** | `Page.captureScreenshot`（缺 `fromSurface/clip/captureBeyondViewport`） |
| PDF | `printToPDF(options) → Uint8Array` | **20497** | `Page.printToPDF` |
| 页内查找 / 历史 / 缩放 / 编辑命令 | `findInPage`(20369) `stopFindInPage`(20600) `clearHistory`(20333) `setZoomLevel`(20586) `copy/paste/cut/selectAll/insertText/replace` | | 若干 |
| 文本输入 | `insertText(text)` | **20421** | `Input.insertText` |
| 目标身份 | `getWebContentsId()` | **20385** | （只给数字） |

`sendInputEvent` 实际可用类型被收窄到 12 种（`MouseInputEvent.type` @ `9938`：mouseDown/mouseUp/mouseMove/mouseEnter/mouseLeave/contextMenu/mouseWheel；`KeyboardInputEvent.type` @ `9524`：rawKeyDown/keyDown/keyUp/char；`InputEvent.modifiers` @ `9017`）。**没有 `TouchInputEvent`/`GestureInputEvent` 接口**（全文 0 命中），故 `InputEvent.type` 那 41 个取值里的 touch/gesture/pointer 在类型上不可达。另有运行时限制：`WebContents.sendInputEvent` 的注释 `18704` 明写**"The `BrowserWindow` containing the contents needs to be focused"**——**这是相对 CDP 的一个真实退化**（agent 会在用户没聚焦窗口时输入失败）。

**改壳真正独占、插件拿不到的**：`Accessibility.getFullAXTree`（DSH 侧栏 browser 根本没有 AX 需求）、`DOMSnapshot.captureSnapshot`、`Network.*`（拦截/改写/mock）、`Emulation.setDeviceMetricsOverride`（**该名字在整个 d.ts 里 0 命中**，视口仿真只能走 CDP）、`executeJavaScriptInIsolatedWorld`（不污染页面的隔离世界；只在 `WebContents` @18304 与 `WebFrame` @19106）、`Session.*`（权限/cookies/webRequest/clearCache，运行时只在主进程）、`Target.*` 多 session（`sendCommand` 的第 3 参 `sessionId` @7711 只有 CDP 层能用）。

**补语二：改壳的落点极小，且不必扩子进程协议。**
见 §7「必须改桌面壳」——4 个文件、约 60 行、纯 additive，用 **renderer 中继**绕开子进程枚举。

---

## 6. 问题 5：Web（3080 浏览器）场景与双后端分发模板

### 6.1 `window.electronBridge` **不存在**（S）

全仓 `grep electronBridge`（`packages/` + `apps/`，含 `.ts/.tsx/.js`）：**0 命中**。DSH 的桌面探测写法是：
- `'dshDesktop' in globalThis` — `packages/client/ui-settings-account/src/client/index.ts:48`、`packages/client/ui-chat/src/client/apply.ts:172`
- 更严格的协议版本 + 字段探测 — `packages/client/ui-sidebar-browser/src/client/index.ts:69-72`

Web 场景（普通浏览器访问 `http://127.0.0.1:3080`）下 preload 根本不会执行 → `'dshDesktop' in globalThis === false` → **侧栏只能承载我们自己的 canvas（screencast）**。桌面场景但非主帧/非 `dsh-app:` 协议时，preload 暴露的是**光杆** `{protocolVersion: 1}`（`preload-app.ts:128`），`.browser` 为 `undefined`，同样落 Web 分支。

### 6.2 官方双后端分发模板（S，逐行摘出，可直接照抄）

```
ui-sidebar-browser/src/client/index.ts
  :40   export const inject = ['slots','locale','sidebarRight','sidebarRightTabs']      ← 公共，无平台字段
  :67   const store = createBrowserStore()                                              ← 两个后端共享持久层
  :69-72 carrier = (globalThis).dshDesktop; desktop = carrier?.protocolVersion === 1 ? carrier.browser : undefined
  :74   ctx.sidebarRightTabs.register({ ...browserDefinition(t), keepMounted: desktop !== undefined })
              ↑ 只有桌面分支才保活 body（webview 的 guest 值得留；iframe 不值得）
  :75-96 installFrames(scope, factory)   ← 两分支共用的注册体，差别只在 factory
  :97   if (desktop === undefined) installFrames(ctx, () => createIframePage)
  :98-101 else ctx.inject(['workspaces'], (scope) => installFrames(scope, sessionId =>
            options => createElectronPage(options, desktop, signal => browserWorkspace(scope.workspaces.list, sessionId, signal))))
              ↑ 桌面分支多依赖一个 workspaces 服务（partition 身份），用 ctx.inject 延迟取
```

三个"装配文件"分别对应两后端（S）：
- 共同声明：`definition.tsx:15-26`（`BROWSER_ID`/`BROWSER_KIND`、`multiple:true`、`priority:'builtin'`、guide 条目）——**无平台分支**。
- Web 组装：`pages.ts:11-19`（`IframePresentation` + `IframeImpl`，事件回环 loaded/failed/remounted）。
- 桌面组装：`electron/pages.ts:14-22`（`ElectronWebviewPresentation` + `ElectronWebViewImpl`，事件回环 mounted/unmounted）。
- 桌面专属身份解析：`electron/workspace.ts:11-32`（等 `workspaces` phase==='ready'，再取 `cwd:<path>`）。
- 共同消费方：`view/BrowserBody.tsx:35-38`（props = `PropsRuntime<'sidebar.right.pane.tab'> & PropsStore<BrowserStore> & PropsLocale & InjectFace<BrowserInjected>`）、`:62-70`（`mount({tabId, signal, viewportId, applicationOrigin, initial, initialUrl, openTab})`）、`:117`（`<div id={viewportId}>` 就是两个后端共用的宿主容器）。
- Web 分支的 `applicationOrigin: window.location.origin`（`:64`）会被 `parseBrowserAddress` 用来**拒绝打开 DSH 自己**（`url.ts:34-41`，`reason:'application-origin'`）——这个防回环纪律我们也该抄。

**结论**：我们要做的「原生 webview 后端 + screencast 后端 + 同一侧栏面板分发」，官方已经给了一份逐行可用的模板；差异仅是——把 `IframeImpl` 换成 `ScreencastFrameImpl`（本插件已有全部素材），把 `ElectronWebViewImpl` 换成带控制面的 `GuestWebviewImpl`。

---

## 7. 问题 6：现有浮动窗 client 的可复用面 / overlay 专属面

### 7.1 可直接复用为侧栏 body（S）

| 能力 | 位置（`packages/client/index.js`） | 备注 |
|---|---|---|
| WS 协议常量与编解码 | `:8`（`WS_PATH='/agent-browser/ws'`）、`:449`（`validateHostEnvelope`）、`:462`（`inputEnvelope`）、`:473`（`viewerHello`）、`:760`（`frameAck`）、`:691`（`parseHostMessage`）、`:706`（`revealHello`）、`:710`（`applyReveal`）、`:714`（`connectRevealListener`） | 与宿主 `packages/host/src/protocol.js:4` 同名常量，两腿一致 |
| JPEG 帧解码 | `:1098`（`decodeJpeg`，`createImageBitmap` + objectURL 回退） | body 无关 |
| canvas 渲染 | `:1058`（`drawScene`：DPR 适配 + `--dsw-alias-bg-base`/`--dsw-alias-state-business-primary` 主题取色）、`:1015`（`drawCursor`）、`:1194-1196`（rAF 合帧）、`:1204`（ripple 动画） | 主题 token 与 DSH 一致，侧栏里也好看 |
| 帧↔页面坐标映射 | `:561`（`contentRect` 等比装箱）、`:573`（`viewportSize`）、`:580`（`toPagePoint`） | **侧栏同样要等比装箱，纯复用** |
| 输入语义层 | `:594`（`modifierMask`）、`:601`（`pointerButton`）、`:607`（`shouldSendText`）、`:612`（`keyPayload`）、`:622`（`mousePayload`）、`:636`（`wheelPayload`）、`:647`（`textChunks`，12k chars/48KB 切片）、`:671`（`normalizeHttpUrl`）、`:687`（`cursorKind`） | 与"怎么显示"无关，两后端通用 |
| 合帧/节流 | `:477`（`createRafCoalescer`，pointermove 与 geometry 提交都用它） | 复用 |
| 快照文本层 | `:420`（`boundedAxText`）、`:438`（`accessibleSummary`） | 侧栏状态条/无障碍播报复用 |
| 多窗口 store | `:810`（`createWindowStore`：按 sessionId 分格 + `subscribe` + `dispose` + `open/close/toggleMinimize/setActive/setStatus/setControl/setDialog/setHistory/setTitle`） | **store 骨架可复用**，只需把 `geometry/minimized` 相关 action 摘掉 |
| 焦点/可见性节律 | `:1186`（`viewerActive = !minimized && documentVisible`）、`:1465-1473`（`ResizeObserver` 触发重绘）、`:134-135`（`documentVisible` 变化重发 hello 当 keyframe 请求） | 侧栏里的等价信号是 `tab.visible`（`contract/slots.ts:203`）——逻辑换个来源即可 |

### 7.2 overlay 专属（侧栏里应删除或由框架接管）

| 专属物 | 位置 | 侧栏里的替代 |
|---|---|---|
| `MIN_WINDOW`/`MAX_WINDOW`/`CASCADE_OFFSET` | `:10`/`:11`/`:13` | 无（pane 尺寸由 `ctx.layout` 与 dockkit 决定，`columns.ts:8,56-63`） |
| `clampGeometry` / `defaultGeometry` / `cascadeGeometry` / `resizeGeometry` | `:524-534` / `:380-390` / `:392-406` / `:536-559` | 无 |
| 拖拽与八向缩放 | `:1644-1687`（`beginResize`/`moveResize`/`endResize`、drag ref）、`:1856-1868`（`ResizeHandles` 渲染 8 个把手） | 无（侧栏自带 split/float/dock：`service.ts:763/784/796`） |
| 浮动窗持久化 | `:764`（`sanitizeStoredWindow`）、`:785`/`:791`（load/save `localStorage`）、`:826`（`loadWindowState ?? cascadeGeometry(...)`） | 换成框架 Session 级 store（模板：`ui-sidebar-browser/src/client/browser/store.ts:20-35`） |
| `minimized` / 标题栏 / zIndex / 定位 style | `:1146`、`:1301`、`:1723-1734`（`left/top/width/height`、`zIndex: active?1002:1000`）、`:285`（minimized CSS） | 无 |
| `shell.overlay` 挂载 + `conversation.composer.dock` 按钮 + reveal listener | `:1921-1927` / `:1928-1934` / `:1935-1940` | 换成 `sidebarRightTabs.register` + `sidebar.right.pane.tab`（+ `.title`）|
| `browserViewport()`（`window.innerWidth/innerHeight`） | `:797-805` | 换成 body 容器尺寸 |
| 全局 CSS 字符串注入 `<style data-dsh-agent-browser-style>` | `:119-360`（含 `:119` `transform: translateX(-50%)` 之类的居中把手）、`:1902-1912`（`installStyles`） | 建议改 CSS module（DSH 侧栏包全用 `*.module.css`，例：`ElectronWebviewPresentation.ts:4`） |

**复用比**：按函数计，输入/协议/渲染三层约 **25 个纯函数几乎原样可用**；overlay 专属集中在**几何 5 个 + 存储 3 个 + 组件 3 个 + 交互 2 组**，是干净可切的。真正要新写的只有：`SidebarBody`（工具条 + viewport 容器 + `mount/unmount` 契约）与 `GuestFrame implements BrowserFrame`（把 `ScreencastFrameImpl` / `GuestWebviewImpl` 两个后端塞进 `BrowserFrame` 接口）。

---

## 8. 问题 7：Electron 44.7.0 `WebviewTag` 能力清单核对

依据：`apps/desktop/node_modules/electron/electron.d.ts`（**27624 行**，`package.json` version = **44.7.0**，与 `apps/desktop/package.json` `"electron": "^44.7.0"` 对上一档）。`interface WebviewTag` 唯一声明 @ `20063`（无声明合并），闭合 @ `20717`。

### 8.1 任务书点名的每一项（存在性 + 行号）

| 成员 | 判定 | 行号 | 备注 |
|---|---|---|---|
| `getWebContentsId(): number` | ✅ 存在 | **20385** | 只给数字，换不到对象 |
| `getWebContents()` | ❌ **不存在** | — | 全文无此成员 |
| `executeJavaScript(code, userGesture?): Promise<any>` | ✅ 存在 | **20362** | `userGesture=true` 可绕"需用户手势"闸门（注释 20358-20360） |
| `executeJavaScriptInIsolatedWorld` | ❌ WebviewTag 上**不存在** | — | 仅 `WebContents` @18304、`WebFrame` @19106 |
| `send` / `sendToFrame` | ✅✅ | **20544 / 20558** | 宿主→guest 通道；guest 侧需 `ipcRenderer`（DSH 已禁 preload → **对我们不可用**） |
| `sendInputEvent(event)` | ✅ 存在 | **20550** | 见 §5.3 的 12 型收窄 + 需窗口 focused |
| `insertCSS` / `removeInsertedCSS` | ✅✅ | **20417 / 20516** | 无 options（WebContents 版 @18459 才有） |
| `insertText(text)` | ✅ | **20421** | 等价 `Input.insertText` |
| `capturePage(rect?)` | ✅ 存在 | **20325** | **无 `opts.stayHidden`**（那是 WebContents 版 @18197）；可见区域 only |
| `printToPDF(options)` | ✅ | **20497** | 返回 `Uint8Array`（WebContents 版 @18631 返回 `Buffer`） |
| `zoom.setVisualZoomLevelLimits` | ❌ **无 `zoom` 命名空间** | — | `setVisualZoomLevelLimits(min,max)` 是**平铺方法** @**20570** |
| `setZoomLevel` / `getZoomLevel` / `setZoomFactor` / `getZoomFactor` | ✅✅✅✅ | **20586 / 20393 / 20575 / 20389** | |
| `findInPage` / `stopFindInPage` | ✅✅ | **20369 / 20600** | `found-in-page` 事件 @20143 |
| `clearHistory` / `canGoBack` / `goBack` | ✅✅✅ | **20333 / 20310 / 20397** | DSH 已在用 `clearHistory`（`ElectronWebViewImpl.ts:214`） |
| `setAudioMutedState` | ❌ **不存在** | — | 真名是 `setAudioMuted(muted)` @**20562**（另有 `isAudioMuted` @20437） |
| `copy/paste/cut/undo/redo/selectAll/delete` | ✅ 全部存在 | **20341 / 20483 / 20345 / 20604 / 20501 / 20349 / 20536** | 另 `pasteAndMatchStyle` 20487、`replace` 20520、`unselect` 20608、`centerSelection` 20329、`adjustSelection` 20306 |
| `openDevTools/closeDevTools/isDevToolsOpened/isDevToolsFocused/inspectElement` | ✅✅✅✅✅ | **20479 / 20337 / 20453 / 20449 / 20425** | ⚠️ `Debugger` 注释 @7578-7579：**guest 上开 DevTools 会终止调试会话** |
| `setDeviceMetricsOverride` / `clearDeviceMetricsOverride` | ❌ **两个名字全文 0 命中** | — | 最近的是 `WebContents.enable/disableDeviceEmulation` @18280/18271（main-only） |
| `getPreloadScripts` | ❌ WebviewTag 上不存在 | — | 仅 `Session.getPreloadScripts` @13381 |
| `downloadURL` / `getUserAgent` / `setUserAgent` / `stop` / `reload` / `isLoading` / `isCrashed` / `print` / `showDefinitionForSelection` | ✅ | 20353 / 20381 / 20362 后 20665 组 / 20596 / 20505 / 20457 / 20441 / 20491 / 20592 | |
| **任何名字带 `debugger`/`cdp`/`protocol` 的方法** | ❌ **一个都没有** | — | 20063-20717 区间扫描只命中 2 行注释正文（20472、20673） |

DOM 属性面：`allowpopups`(20615) `disableblinkfeatures`(20621) `disablewebsecurity`(20628) `enableblinkfeatures`(20634) `httpreferrer`(20638) `nodeintegration`(20645) `nodeintegrationinsubframes`(20652) `partition`(20665) `plugins`(20670) `preload`(20681) `src`(20691) `useragent`(20697) `webpreferences`(20716)。
**但**：`webpreferences` 护栏 @20709-20715 明写——宿主一旦开了 `contextIsolation`/`sandbox` 等任一项，guest 就继承该更严值、对应条目被忽略；加之 DSH 在 `will-attach-webview` 里删空重写（`browser-guests.ts:82-91`），**宿主 renderer 既升不了 guest 的权，也降不了**。
事件面（`addEventListener` 重载 @20072-20297）：`load-commit`(20072) `did-finish-load`(20078) `did-fail-load`(20084) `did-frame-finish-load`(20089) `did-start-loading`(20094) `did-stop-loading`(20099) `did-attach`(20104) `dom-ready`(20109) `page-title-updated`(20115) `page-favicon-updated`(20121) `enter/leave-html-full-screen`(20125/20130) `console-message`(20138) `found-in-page`(20143) `will-navigate`(20158) `will-frame-navigate`(20174) `did-start-navigation`(20180) `did-redirect-navigation`(20186) `did-navigate`(20195) `did-frame-navigate`(20204) `did-navigate-in-page`(20213) `close`(20221) **`ipc-message`(20233)** `render-process-gone`(20239) `destroyed`(20244) `media-*`(20249/20254) `did-change-theme-color`(20260) `update-target-url`(20265) `devtools-*`(20267/20272/20277/20282/20287) `context-menu`(20292)。DSH 只监听了其中 10 个（`ElectronWebViewImpl.ts:159-186`），**`context-menu`(20292) 与 `console-message`(20138) 是我们可白捡的**。

### 8.2 renderer 侧直接控制 guest 的极限（一句话）

（重话轻说：`<webview>` 给 renderer 的是"一个页面能对自己做的一切"；CDP 要的是"一个旁观者对页面做的一切"。前者的票面上，印不着后者那个座位。）

**极限 = 「JS 世界 + 12 类原生输入 + 可见区像素」**：可在 guest 里执行任意 JS（含 `userGesture`）、注 CSS、发鼠标/滚轮/键盘/字符事件（trusted，但要求窗口 focused）、拿可见区截图（PNG/JPEG/PDF）、页内查找、历史/缩放/编辑命令；
**做不到 = 「旁观者视角的一切」**：AX 全树、DOMSnapshot、Network 拦截/改写、设备与视口仿真、isolated world、权限/cookies/webRequest/协议注册、多 target session、连续 screencast、DevTools 共存。

---

## 9. 推荐集成架构

```
                         DSH Client（同一份代码，两个后端）
   ┌──────────────────────────────────────────────────────────────────────┐
   │ ui 洞：sidebar.right.pane.tab  (key = 我们的 BROWSER_ID)              │
   │   body: AgentBrowserBody ── viewport <div id={viewportId}>            │
   │                                   │                                   │
   │   分发（抄 ui-sidebar-browser/src/client/index.ts:69-101）             │
   │   window.dshDesktop?.protocolVersion===1 && .browser ? ── 是 ─┐       │
   │                                        └── 否 ──┐             │       │
   └─────────────────────────────────────────────────┼─────────────┼───────┘
                                                     ▼             ▼
                       ┌────────────────────────────────┐  ┌──────────────────────────────┐
                       │ 后端 A：Native（Electron/桌面壳）│  │ 后端 B：Screencast（Web/无壳） │
                       │ GuestWebviewImpl                │  │ ScreencastFrameImpl          │
                       │  · dshDesktop.browser.acquire() │  │  · ctx.connection             │
                       │  · <webview partition lease>    │  │    .openWebSocket(WS_PATH)    │
                       │  · 用户看到的就是真页面           │  │  · canvas drawScene()         │
                       │  · 控制腿（择一，见下）           │  │  · 现有 25 个纯函数原样搬       │
                       └───────────┬────────────────────┘  └───────────────┬──────────────┘
                                   │ 腿 A1（不改壳）                        │ 全部
                                   │ webview.executeJavaScript /           │
                                   │   sendInputEvent / capturePage /      │
                                   │   insertCSS                           │
                                   │ 腿 A2（改壳后）                        │
                                   │ window.dshDesktop.browser             │
                                   │   .sendCommand(lease,method,params)   │
                                   ▼                                       ▼
                    ┌───────────────────────────────┐        ┌──────────────────────────────┐
                    │ Electron Main（apps/desktop）   │        │ DSH Host（Node 子进程）        │
                    │  仅 A2 需要新增：                │        │  AgentBrowserService          │
                    │   · leases.get(lease).guest     │        │   · per-Session 页面/Target    │
                    │     .debugger.sendCommand(...)  │        │   · CDP pipe + 方法白名单      │
                    │   · 白名单 + assertProductSender │        │   · 审批 / origin policy      │
                    └───────────────────────────────┘        │   · ctx.tools.register(...)   │
                                   ▲                          └───────────────┬──────────────┘
                                   │        同一条已鉴权 WS（agent 控制面）      │
                                   └──────────────────────────────────────────┘
                                              renderer 当 CDP 中继（A2）
```

**控制腿怎么选（这是需要维护者拍板的地方，先给完整推理）**

| 方案 | 改动 | 能力 | 版本风险 | 我的判断 |
|---|---|---|---|---|
| **A1 纯插件（零改壳）** | 只动插件 | DOM 快照靠 `executeJavaScript` 自造、trusted 输入（需 focused）、`capturePage` 截图；**无 AX 全树 / 无 DOMSnapshot / 无 Network** | 无 | ✅ **该先做**：它今天就能跑，并直接给出「用户正在看的那个页面」的真实体验 |
| **A2 renderer 中继 + 壳开一条 IPC** | 插件 + `apps/desktop` **4 个文件**（`ipc.ts`/`browser-guests.ts`/`main.ts`/`preload-browser.ts`）≈60 行 | 全 CDP 白名单，Codex 同款 | 低：旧壳上 `ipcRenderer.invoke` 报 "No handler registered" → **软失败可回退 A1** | ✅ **这是终态** |
| B 扩子进程 IPC 让 Host 直连主进程 | `host-process.ts:28-47,64-111` + `apps/desktop-host/src/index.ts:70-126` 双侧同改 | 同 A2，省两跳 | **高**：`host-process.ts:241-245` 对未知 type 直接 `child.kill('SIGTERM')`；新旧壳/Host 错配 = DSH 桌面整个崩 | ❌ **不推荐** |
| C 给 Electron 开 `--remote-debugging-port` | 5 行 | 全 CDP | 机器级后门；同机任意进程可连；DSH 鉴权 cookie 就在同一 target 里 | ❌ **不该做** |
| **C-dev 复用官方开发态调试口**（新发现） | **0 行**（`scripts/dev.ts:87` 已经带着 `--remote-debugging-port`） | 全 CDP（含 guest target） | **仅开发构建**；打包壳无此口（`src/` 内 `appendSwitch` 0 命中） | ✅ **改壳决策前先跑它**：零改动即可验证「CDP 打到 webview guest 到底能不能达到 Codex 同款手感」，用实测替我现在的静态推断背书 |
| D 继续外部 Chromium（现状） | 0 | 全 CDP | 无 | ⚠️ 只作为 Web 后端（后端 B）存在，**不能**满足「共用同一页面」 |

---

## 10. 最小改动清单

### 10.1 「插件内可完成」（不碰 `$DSH_SRC` 任何文件）

1. **注册侧栏 tab 类型**：新增 `packages/client/sidebar/definition.js`——`ctx.sidebarRightTabs.register({ id:'codex-for-dsh-agent-browser', kind:'agent-browser', multiple:true, priority:'extension', title, guide:[…] })`。`kind` 自取新名，**先用 `agent-browser`，不要抢 `browser`**（`extension` band 能盖 builtin：`tab-registry.ts:41-44,181-183,291-296`，但那会让官方 browser tab 语义分裂，留作后手开关）。
2. **注册 body/title**：`ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({name, key:BROWSER_ID, store, inject}, AgentBrowserBody))` + `.title`（模板 `ui-sidebar-browser/src/client/index.ts:82-104`）。
3. **注入 `params` 类型**：`declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' { interface SidebarRightTabParamsMap { 'agent-browser': { url?: string; leaseHint?: string } } }`（模板 `ui-sidebar-browser/src/client/index.ts:32-37`）。
4. **双后端分发**：照抄 `ui-sidebar-browser/src/client/index.ts:69-72,97-101`；`keepMounted` 只在桌面分支开。
5. **后端 B（screencast）实现 `BrowserFrame`**：把现有 WS 状态机塞进 `loadUrl/goBack/goForward/reload/dispose`（`BrowserFrame.ts:30-42`），复用 §7.1 的 25 个纯函数。
6. **后端 A（native guest）实现 `BrowserFrame` + `BrowserPresentation`**：`acquire → createElement('webview') → 挂事件 → loadURL → release`，直接改自 `ElectronWebViewImpl.ts:144-188` / `ElectronWebviewPresentation.ts:52-73`；额外保留 `data-sidebar-browser-frame="webview"` + `name=lease` 两个属性，白拿 DSH 的键盘归属（`preload-app.ts:47-51`）。
7. **A1 控制腿**：`webview.executeJavaScript` 造 DOM 快照与点击/填充；`sendInputEvent` 发 trusted 输入；`capturePage` 出图；全部经插件已有的 WS 交给 Host 的 `ctx.tools`，工具契约不变。
8. **agent 主动开 tab**：`ctx.sidebarRight.openTabIn(sessionId,'agent-browser',{params:{url}})`，照抄 terminal 的自动开 tab 模式（`ui-sidebar-terminal/src/client/index.ts:103-112`）。
9. **保留浮动窗作为第三个呈现形态**（`shell.overlay` 不删），侧栏不可用时回落。
10. **持久化**：自带 `persist: 'dsh.agent-browser-sidebar.v1'` 的 Session 级 store（模板 `ui-sidebar-browser/src/client/browser/store.ts:20-35`）。

### 10.2 「必须改桌面壳」（A2 终态，additive）

| # | 文件 | 函数 / 位置 | 加什么 | 鉴权 |
|---|---|---|---|---|
| 1（**可选，纯类型**） | `packages/client/ui-sidebar-browser/src/types.ts` | `DesktopBrowserBridge`（`:19-27`） | 可选方法 `debugger?: { attach(lease,protocol?):Promise<void>; detach(lease):Promise<void>; sendCommand(lease,method,params?,sessionId?):Promise<unknown>; onEvent(cb):()=>void }` —— **用可选字段，旧壳读到 undefined 自动落回 A1**。**这一行不必真改官方包**：运行时是 JS，我们插件里 `declare module` 增补即可获得类型；只有想把这条通道贡献回上游时才改这个文件 | 类型层 |
| 2 | `apps/desktop/src/ipc.ts` | `DESKTOP_IPC`（`:12-47`） | `browserDebugAttach / browserDebugDetach / browserDebugCommand`（+ 事件 `browserDebugEvent`） | 常量表 |
| 3 | `apps/desktop/src/browser-guests.ts` | 新增类方法 `debugCommand(owner, lease, method, params, sessionId)`；复用 `leases.get(...)`（`:52`）与 `lease.guest`（`:106`） | **方法前缀白名单**：`Input.dispatch*`、`Page.captureScreenshot`、`Page.navigate`、`DOMSnapshot.captureSnapshot`、`Accessibility.getFullAXTree`、`Runtime.evaluate`、`Log.enable`（+ 明确禁 `Network.*`、`Emulation.*`、`Target.*`、`Debugger.*`、`Page.printToPDF`）；首次 `attach` 时订阅 `debugger.on('message')` 并按 lease 分线（仿 `preload-browser.ts:9-18`）；`release()`(:49-63) 里先 `detach` | 现成 `lease.owner === owner`（`:54`）+ 复用 `acquire` 发的 lease，**无需新增身份体系** |
| 4 | `apps/desktop/src/main.ts` | `ipcMain.handle` 注册区（紧邻 `:837-844`） | 三条 `ipcMain.handle(DESKTOP_IPC.browserDebug*, (e, lease, ...) => { assertProductSender(e); return browserGuests.debugCommand(e.sender, ...) })` | `assertProductSender`（`:508-515`，内含 `assertDesktopSender` `ipc.ts:121-128` 协议+hostname 双检） |
| 5 | `apps/desktop/src/preload-browser.ts` | `createDesktopBrowserBridge()`（`:7-32`） | 按 `#1` 的可选字段包一层 `ipcRenderer.invoke` + 事件分线，**不暴露任何 Electron 对象**（保持 `:1` 注释的承诺） | sender 检查在主进程侧 |

**为什么这个改动面能收得住**：它复用 DSH 已有的**全部**安全前提——guest 早已被 `will-attach-webview` 锁死（`browser-guests.ts:82-91`）、partition 隔离与网络政策已就位（`:141-153`）、popup/导航白名单已就位（`:111-125`）、lease 身份已就位。新增的只是"在主进程里对**已被这张租约管住的那个 guest** 发**白名单内**的 CDP 命令"。
**它牺牲的东西必须如实告诉用户**：`apps/desktop/README.md:148` 那条"renderer 拿不到原始 Electron IPC"的边界承诺会打折（renderer 能拿到白名单内的 CDP），并且 `Debugger` 注释 @7578-7579 警告——**guest 上一旦手动打开 DevTools，调试会话就被终止**，agent 会突然失去控制。这两条建议直接写进改壳的 PR 说明。

---

## 11. 风险与未验证项

| 项 | 等级 | 说明 |
|---|---|---|
| `webview.capturePage()` 返回的 `NativeImage` 能否在**沙箱 + contextIsolation 的主世界**里被插件调 `toDataURL()` | **U** | `nativeImage` 在 `Electron.Common` @25426 有导出，但我们的 JS 没有 `require`；contextBridge 代理值跨界语义需实测。**回退**：`executeJavaScript` 里走 canvas/`drawWindow`（不可靠）或直接走 A2 的 `Page.captureScreenshot`。这是决定 A1 体验上限的第一号待验项。 |
| `sendInputEvent` 要求窗口 focused（`electron.d.ts:18704` 注释） | **S(限制本身)/I(后果)** | agent 在用户切走后输入可能被丢；需实测焦点丢失时的错误语义。这是"用户与 agent 抢同一页"的真实代价。 |
| `Debugger` 与 DevTools 互斥（@7578-7579：webContents 关闭或**其上开了 DevTools** 即终止调试会话） | **S** | A2 下若用户自己开 guest DevTools，agent 控制立刻断；需重连策略。 |
| 子进程 IPC 扩类型的版本雷 | **S** | `host-process.ts:241-245`：未知消息 → `fail()` + `SIGTERM` Host。**所以 §9 方案 B 一律否掉**；任何需要新增 child 消息的改动，必须由用户亲手重启并双端同版本，不接受热装。 |
| guest 不能访问 DSH Host 地址 | **S** | `browser-guests.ts:147-153,163-169`：`isApplicationHost` 一律 cancel → **注入 guest 的驱动脚本不可回连我们的 WS**，反馈只能走 `executeJavaScript` 返回值。 |
| partition 只增不减、进程生命周期常驻 | **S** | `browser-guests.ts:33-38` 的 `partitions` map 永不回收；多 workspace 长期使用会积累 `dsh-sidebar-browser-*` session 目录。需向维护者确认是否接受（不改壳无法治）。 |
| `register` 冲突面 | **S** | `tab-registry.ts:256-262`：同 `id` 重复、同 `kind` 非 `extension↔builtin` 配对、`fallback` 撞车都 **throw**。若官方 browser tab 将来加第二个 builtin，我们的 `extension` 会把它整个盖掉——抢 `browser` kind 要留开关。 |
| `service.ts:854-864` `require()` 无 Session 时 throw | **S** | `openTab/close/split/toggleExpanded` 在无 on-screen Session 时会抛；插件调用必须包 try，或用 `openTabIn/closeIn`（`:416/428`，静默 no-op）。 |
| 持久化 layout 的 schema 严校验 | **S** | `persistence.ts:14-56`：引用不一致就整块丢弃并 `clearSidebarLayout`。我们若把 agent 状态塞进 layout（不该做）会被连带清掉——状态一律进自己的 `persist` 命名空间。 |
| 「外部包能否真的装进浏览器图」是静态推出，非运行时验证 | **X→U** | 依据 `modules/src/index.ts:916` + `manifest.ts:173-193` + `assembled-boot.ts:105-118`，且本插件已实际以同形态挂载浮动窗（`packages/client/index.js:1943-1952`）。**侧栏那条洞尚未真跑过一次。** |
| 读工具的行内遮蔽伪影 | **S** | 本机 `read` 工具会把源码里部分 `=== '...'` 片段渲染成 `____FGS_MASK_N__` 占位（命中例：`apps/desktop/src/browser-guests.ts:159`、`apps/desktop/src/preload-platform-account.ts:21`）。已用 `od -c` 对 159 行逐字节复核，源码原文是 `return ['http:', 'https:'].includes(url.protocol) && url.username` + 三个等号 + ` '' && url.password` + 三个等号 + ` ''`（即 `url.username` 与 `url.password` 都必须为空串；引号内的空字符串在伪影里被吞掉了）。**结论：这是显示层伪影，不是源码内容；本报告引用的行号均为真实行号，涉及该模式的引文已按字节级原义书写。** |
| 本次为纯静态勘察 | **U** | 未装插件、未启 Electron、未开任何 guest。§10.1 第 1-4 条的最小 PoC 是唯一能把 X 转成 S 的手段。 |

---

## 12. 调研复盘登记（失误如实记录）

1. 一开始把「真 CDP」与「能控制 guest」当成同一件事，差点直接给出「必须改壳」四个字——是核对 `WebviewTag` 全量方法（`electron.d.ts:20063-20717`）才发现**存在一个零改壳的可用子集**。教训：先数清 API 面，再谈要不要改宿主。
2. 「谁替 agent 发 CDP 命令」这个问题（Host 进程 ↔ Electron 进程）不在任务书七问里，但它是方案 B 的**崩机风险**来源（`host-process.ts:241-245`）。教训：接驳面调研必须把控制面的**进程边界**画完，不能只画功能边界。
3. `electronBridge` 这个名字来自任务书，DSH 里根本不存在（0 命中）。按字面去找过、也如实记成"不存在"，没有擅自替换成 `dshDesktop` 而不说明。
