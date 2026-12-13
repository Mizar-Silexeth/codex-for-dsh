# Agent Browser Client Verification

日期：2026-12-02  
范围：只修改 `packages/client/**`；未修改 Host、tools、bundle 或生产 profile。

## 1. 交付物

- `packages/client/index.js`：ESM 源文件，导出协议、几何、存储与输入纯逻辑，供 Node 测试使用；浏览器加载时注册 ModuleLoader。
- `packages/client/client.js`：自包含经典脚本 ModuleLoader artifact，IIFE 包裹，无 `export`，无全局 `const/let` 冲突。
- `packages/client/CONTRACT.md`：WebSocket v1、输入、frameAck、接管控制、本地状态与安全约束。
- `packages/client/tests/client.test.mjs`：14 项纯逻辑与源码约束测试。
- `packages/client/package.json`：`check` 与 `test` 脚本。

Bundle 需要把 `packages/client/client.js` 复制为根 `client.js`，或让 ModuleLoader 直接加载该 artifact。本轮未修改根 `package.json` 或根 `client.js`。

## 2. 自动验证

```text
$ npm run check --prefix packages/client
> node --check index.js
退出 0

$ node --check packages/client/client.js
退出 0

$ npm test --prefix packages/client
tests 14
pass 14
fail 0
```

覆盖：

- HTTP(S) 地址规范化、`localhost:port`、凭据与非法 scheme 拒绝。
- canvas letterbox 与页面坐标反算。
- CDP modifier bit、mouse/key/wheel payload。
- 大文本按 12,000 字符 / 48 KiB UTF-8 分片，不拆代理对。
- 窗口默认几何、clamp、八向 resize。
- 每 Session geometry/minimized 独立存储；只持久化允许键，不存 URL、标题、帧或页面内容。
- minimize → close → open 恢复为未最小化。
- 仅保留 `conversation.composer.dock` 单一入口；`shell.overlay` 只承载浮动窗口，不再注册右下角 launcher。
- Host frame 解析与 frameAck。
- cursor metadata 白名单。
- 无 iframe、无 `document.body` 写入、无 Harness Client package import、未占用 `main`。
- 仅使用本轮确认存在的主题 token；无非法 `var(12px)` / `var(var(...))` 等 CSS。
- classic artifact 与 ESM 源完全同步。

## 3. 槽位与主题核对

Client Inspect 在本轮超时，未打开或重连页面。改为只读核对 DSH 0.2.2-rc.5 源码：

- `shell.overlay`：`list/root`，仅用于浮动窗口；宿主层默认 click-through，窗口自行恢复 pointer events。
- `conversation.composer.dock`：`list/session`，用于打开/最小化/恢复按钮。
- `main`：keyed/root，`conversation` 已占用；本插件不注册，避免遮蔽 Conversation。

主题 token 按 Host 代理确认清单使用：`--dsw-alias-bg-base/layer-1/layer-2/overlay`、`border-l1/l2`、label 与 state token；圆角使用几何值，字体使用 `inherit`，焦点环使用 `2px solid var(--dsw-alias-state-business-primary)`。

## 4. Host 协议对齐

当前 Client 发送：

- `hello {sessionId}`
- `navigate {url}`；WebSocket 导航由 Host 按 user 处理，无 Client 审批弹窗。
- `reload`
- `back/forward {sessionId}`；Host 当前 `exactKeys` 要求 `sessionId`。
- `takeControl/resumeAgent {sessionId}`
- `frameAck {sessionId,frameId}`
- `input {event}`；mouse 无 `buttons`，wheel 为独立 `kind:"wheel"`。

Host→Client 读取 `status`、`frame`、`error`，并从 `status.control` 同步 `agent/user`。

## 5. UI/UX 审阅与修复

本轮运行了一个独立 UI/UX 只读审阅子代理。其 must-fix 与处置如下：

| 审阅问题 | 处置 |
|---|---|
| artifact 未同步 | 已重建 IIFE `client.js`，测试逐字校验与源一致。 |
| CSS 非法 `var(...)` | 全部改为合法 token/字面量，并加源码回归断言。 |
| back/forward 与 Host exactKeys 不一致 | 按 Host 当前要求携带 `sessionId`。 |
| hover 不上报 | 所有 canvas pointer move 均转发；仅按下/拖拽/滚轮/键盘/文本触发接管。 |
| 断线静默丢输入 | `send` 失败时显示 offline 状态；文本发送失败保留 textarea 内容。 |
| held key/mouse 卡住 | blur、最小化、断线、关闭前发送 keyUp/mouseReleased；Host 仍应在 WS close 兜底释放。 |
| 大粘贴超过 20k/64KiB | 文本按字符与 UTF-8 字节分片。 |
| IME skipInput 吞下一次输入 | 仅跳过 composition tail（inputType 或相同 data）。 |
| 最小化后重开仍最小化 | `open` 清除 minimized 并持久化。 |
| `localhost:3000` 被误拒 | 仅把显式非 HTTP(S) `scheme://` 判为非法；host:port 补 HTTPS。 |
| frame 清除 error/approval | frame 不再覆盖 error/approval，只有显式 status 才更新。 |

Nice-to-have 已同步处理：文档协议统一、NAVIGATION_APPROVAL banner、dock 可见文案随状态变化、IIFE 避免 HMR 全局重复声明。

## 6. 真实 DSH 验收与剩余限制

2026-12-02 在正常 DSH Session 中完成真实页面验收：

- 仅保留 composer dock 单一入口；右下角 fallback launcher 已按用户要求移除。
- canvas 实际渲染 JPEG screencast；地址栏导航到本地 HTTP 页面。
- 同一 Session 的 `agent_browser_snapshot` 读到与 UI 相同的标题和节点。
- 直接 canvas pointer 输入触发 user takeover；Agent 输入被拒绝；`恢复 Agent 控制` 后恢复。
- 直接 pointer 聚焦页面输入框后，隐藏键盘 textbox 输入 `中文测试`，Agent snapshot 读到相同值。
- 窗口 geometry/minimize/close/open、截图与审批导航均在真实 GUI 通过。

剩余限制：

- 真实登录站点、CAPTCHA、支付流程未验证。
- 长期高帧率、多 Session 并发资源曲线未验证。
- Host `metadata.cursor` 仍为帧序号数字，Client 安全回退为箭头。
- Host `error.operation` 仍未携带，历史不支持时的精确按钮禁用继续依赖后续 Host 字段。

## 2026-12-04 AB-4/AB-8 verification

Bundle version: `0.1.3`.

| Check | Result | Evidence |
|---|---|---|
| Client syntax | PASS | `npm --prefix packages/client run check`, exit 0 |
| Exact Client test command | PASS | 17/17 |
| AB-4 pointer semantics | PASS | hover sends `button:none/buttons:0`; press/drag/release preserve pressed-button bitmask; real headless Chromium `PointerEvent` fixture passes |
| AB-8 notification listener | PASS | `hello(receiveFrames:false)` stays lightweight; matching reveal calls `store.open`; other Session reveal ignored |
| AB-8 isolated E2E | PASS | root `client.js` artifact opens `AgentBrowserWindow`; `window.open=0`, `focus=0`, frontmost ASN unchanged |
| Classic artifact sync | PASS | root `client.js` is byte-identical to `packages/client/client.js` and matches ESM source transform |

Final SHA-256:

```text
d47febca51d0ed0218f8792ba3c97e4bd5bb97d8d15f74c03eb882fa0deb2ae9  client.js
d47febca51d0ed0218f8792ba3c97e4bd5bb97d8d15f74c03eb882fa0deb2ae9  packages/client/client.js
```

