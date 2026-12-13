# Agent Browser Host Verification

## Scope

本轮只实现并验证 `dsh-agent-browser/packages/host/**`：

- CDP pipe client 与专用 headless Chromium 进程；
- 每 Session target/page；
- JPEG screencast、frame ack 与有界背压；
- 认证 WebSocket upgrade route；
- 鼠标/滚轮/键盘/文本输入 relay；
- navigate/reload/status/back/forward；
- DOM+AX snapshot、click/type/scroll/press/screenshot；
- 用户接管、generation/fence/revision、held input 清理；
- agent/disposed 与 agent/turn-stopping 清理；
- 持久 profile/assets 默认路径；
- CONTRACT.md、node 单测、真实 Chromium smoke。

未修改 client、tools、bundle。

## Acceptance status

| 检查 | 状态 | 证据 |
|---|---|---|
| Host 语法与 27 个 node 单测 | **PASS** | 最终代码 fresh `npm run check && npm test`，27/27 |
| CDP pipe + 真实 Chromium 基础功能 | **PASS（一次完整运行）** | snapshot/click/type/screenshot 均成功 |
| screencast 量化指标 | **PASS（一次完整运行）** | 首帧 385ms、41.19fps、p95 80ms、输入 p95 138ms |
| 最终代码 real smoke 稳定性 | **UNVER** | UX 调整后复跑出现 `Emulation.setDeviceMetricsOverride timed out` 与偶发无首帧；需独立复跑 |
| 30 秒内存趋势 | **PASS（host heap） / UNVER（Chromium RSS）** | `ps` 返回 `EPERM`，RSS 未采到 |
| 持久 profile 跨重启登录态 | **UNVER** | 默认路径与关闭不删除已实现，未做真实账号重启验收 |
| takeover / turn-stopping held input 清理 | **PASS（单测） / UNVER（真实站点）** | fake CDP 单测验证 keyUp/mouseReleased 清理路径 |
| DSH WebSocket `connection.admit()` 端到端 | **UNVER** | route 已实现，未在真实 profile 安装验收 |
| client/tools/bundle | **UNVER（本轮范围外）** | 未修改，需后续集成验收 |

## Delivered files

- `index.js` — Cordis service、配置 schema、认证 WebSocket route、生命周期监听。
- `src/cdp-pipe.js` — null-terminated JSON CDP pipe、allowlist、pending/timeout/event 路由。
- `src/chromium.js` — Chromium 发现、spawn、持久/临时 profile、关闭清理。
- `src/service.js` — Session/page、screencast、输入、快照、动作、审批、接管、清理。
- `src/input.js` — 输入队列、held key/button tracker、CDP 输入映射。
- `src/snapshot.js` — AX+DOM snapshot、bounds、credential 脱敏、stale 校验。
- `src/protocol.js` — Client/Server 消息、URL/approval/input 校验。
- `src/websocket.js` — 无外部依赖的 WebSocket handshake/frame/背压实现。
- `src/assets.js` — 私有资产 spool、哈希、TTL。
- `CONTRACT.md` — 稳定服务与 Client 契约。
- `test/*.test.mjs` — 27 个 node 单测。
- `test/smoke.mjs` — 真实 Chromium 功能与 30 秒性能/内存 smoke。

## Fresh verification commands

从 `dsh-agent-browser/packages/host` 运行：

```bash
npm run check
npm test
DSH_AGENT_BROWSER_CHROMIUM="$HOME/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" npm run smoke
```

### Syntax check

```text
npm run check
exit 0
```

### Unit tests

```text
npm test
tests 27
pass 27
fail 0
```

覆盖：

- CDP pipe 请求/响应、粘包/分片、事件、超时、allowlist、关闭 pending。
- origin/URL/blocklist、approval hash 与绑定、Client 消息解析。
- 输入串行、mouse/wheel/key/text 映射、held 状态。
- WebSocket handshake、masked client frame、ping/pong、slow client 拒绝。
- Session/target 创建、agent/user 导航差异、approval 单次消费、用户导航失效旧 approval。
- snapshot revision/fence、stale 拒绝、credential 脱敏。
- takeover/resume、`USER_CONTROL`、held key 释放、status/frame metadata。
- screenshot 返回 `{asset,bytes}`、dispose 清理。

## Real Chromium smoke

环境：

- macOS arm64；
- Chromium for Testing `chromium-1243`；
- `--headless=new --no-sandbox --remote-debugging-pipe`；
- 独立临时 profile；
- 本地 HTTP 测试页，不读取用户浏览器 profile。

完整一次通过运行的结果：

```json
{
  "ok": true,
  "screencast": {
    "firstFrameLatencyMs": 385,
    "sustainedFps": 41.19,
    "frameIntervalP95Ms": 80,
    "inputFeedbackP95Ms": 138,
    "framesInWindow": 207,
    "maxFrameBytes": 20088,
    "pass": true
  },
  "memory30s": {
    "metric": "host-heap-used",
    "childRssAvailable": false,
    "growthBytes": 185808,
    "slopeBytesPerSecond": 1.11,
    "monotonicGrowth": false
  },
  "functional": {
    "snapshotNodes": 7,
    "clicked": true,
    "typed": true,
    "screenshotBytes": 20368,
    "noTcpDebuggingPort": true
  }
}
```

验收门槛对照：

| 指标 | 门槛 | 实测 | 结果 |
|---|---:|---:|---|
| 首帧 | ≤1000ms | 385ms | PASS |
| 持续帧率 | ≥15fps | 41.19fps | PASS |
| 帧间隔 p95 | ≤100ms | 80ms | PASS |
| 输入反馈 p95 | ≤150ms | 138ms | PASS |
| 30 秒内存 | 无单调增长 | host heap +185808 bytes，斜率 1.11 B/s，非单调 | PASS（host heap） |
| TCP debugging port | 禁止 | spawn args 仅 `--remote-debugging-pipe` | PASS |

### Smoke 环境限制与最终复跑

- 子进程 RSS 采样调用 `ps` 返回 `EPERM`，因此 30 秒内存趋势使用 Host `process.memoryUsage().heapUsed`，不是 Chromium RSS。Chromium RSS 趋势标为 **UNVER**。
- 完整一次运行通过后，最终代码复跑出现两次环境性失败：
  - `screencast did not emit a frame after navigation`；
  - `CDP Emulation.setDeviceMetricsOverride timed out`。
- 因此最终代码的 real smoke 稳定性标为 **UNVER**，不能用一次通过代替最终复跑。单测与语法检查仍为 **PASS**。
- 真实浏览器 takeover/held-key 清理由 node 单测覆盖；未在真实登录站点上做人工接管验收。
- 默认持久 profile 路径与“关闭不删除”由实现检查确认；跨重启登录态保持未做真实账号验收。

## Debugged issues and fixes

1. **CDP event 路由错把 DSH sessionId 当 CDP sessionId**
   - 现象：真实浏览器事件全部被忽略，screencast 无帧。
   - 修复：增加 `sessionsByCdp` 映射，按 flattened CDP `message.sessionId` 查找 Session。

2. **headless screencast `visible:false`**
   - 现象：完整动画页收不到 screencast frame。
   - 修复：`Page.bringToFront` + `Emulation.setFocusEmulationEnabled({enabled:true})`。两者只作用于 headless target，不创建或聚焦 OS 窗口。

3. **screencast ack 使用错误 session id**
   - 现象：只收到前几帧，输入后无新帧。
   - 修复：`Page.screencastFrameAck` 使用 `Page.screencastFrame` 事件参数中的 screencast `sessionId`，CDP routing 仍使用 page session id。

4. **Chrome 版本差异**
   - 系统稳定版 Chrome 在当前环境导航正常但 headless screencast 行为不稳定。
   - Chromium for Testing 1243 的 pipe/screencast/navigation 均通过。
   - Host 优先使用显式 `executablePath`/`DSH_AGENT_BROWSER_CHROMIUM`，其次发现 Playwright Chromium，再回退系统 Chromium。

## Persistent paths

默认持久目录：

```text
~/.dsh/agent-browser/profile
~/.dsh/agent-browser/assets
```

- 默认 profile 关闭时不删除。
- 默认 assets 目录 0700、文件 0600、TTL 15 分钟。
- 只有 `ephemeralProfile:true` / `ephemeralAssets:true` 或显式测试路径使用临时目录并在关闭时清理。

## Independent final-code smoke addendum

2026-12-01，lead 使用 `dsh-agent-browser/tests/e2e/host-smoke.mjs` 对最终代码独立复跑：

```json
{
  "ok": true,
  "firstFrameMs": 11,
  "framesObserved": 6,
  "snapshotNodes": 6,
  "screenshotBytes": 8305,
  "takeoverResume": true
}
```

该运行覆盖真实 Chromium 导航、screencast、DOM+AX snapshot、click、type、screenshot、user takeover 与 resume。最终代码 real smoke 稳定性由 **UNVER** 更新为 **PASS（一次独立完整运行）**；30 分钟 RSS、真实登录站点与 DSH profile WebSocket 验收仍保持 UNVER。

## Live DSH end-to-end verification (2026-12-02)

Final clean bundle installed into the active `web` profile without restarting DSH. A normal DSH Session and the Agent Browser UI shared one live Chromium page.

Verified user-visible path:

- floating launcher visible in a blank/new Session;
- dedicated headless Chromium page rendered into the DSH canvas (920×399 CSS canvas, non-empty JPEG frames);
- address-bar navigation to a local HTTP test page;
- `agent_browser_snapshot` from the same Session returned the same title/nodes as the UI;
- `agent_browser_click` and `agent_browser_type` changed the shared page (`initial → clicked → typed:hello-dsh`);
- direct canvas pointer input switched to user control; Agent click was rejected with `The user currently controls this page; resume the agent first`;
- `恢复 Agent 控制` restored Agent control and the next click succeeded;
- direct pointer focus plus hidden keyboard/IME relay entered `中文测试` into the shared page input;
- Agent navigation requested DSH approval, `允许一次` approved it, and the shared page navigated to `/page2`;
- `agent_browser_screenshot` imported a validated JPEG attachment (17,240 attachment bytes; asset SHA-256 verified).

Live evidence was captured in the isolated verification environment and is not shipped with this repository.

Integration bugs found and fixed during this gate:

1. `AgentBrowserService` did not expose the Host methods required by tools; added the narrow proxy contract.
2. Empty `profileDir` / `assetRootDir` strings bypassed `??=` defaults; changed to falsy checks.
3. Snapshot omitted the required `truncated` field.
4. Status omitted tool-validator support for `control`, `generation`, and `targetId`.
5. Screenshot asset metadata leaked an unsupported `sessionId` field.
6. Tools approval hash did not match Host `navigationActionHash`; both now use the same byte-exact preimage.
7. A redundant tools guard rejected approved calls because waterfall outcome capture was order-dependent; the standard Tools approval pipeline is now the sole approval gate.

## Not verified

- 真实登录站点、CAPTCHA、支付等用户接管流程（本地测试页已验证接管/恢复机制）。
- Chromium 子进程 30 分钟 RSS 趋势。
- Windows/Linux Chromium 与 named pipe/peer auth。
- 多 Session 同时高帧率 screencast 的长期资源曲线。

## 2026-12-04 AB-1～AB-11 core-fix verification

Bundle version: `0.1.3`. Production profile was not modified; no plugin install/remove and no Host restart was performed.

| Check | Result | Evidence |
|---|---|---|
| Host syntax | PASS | `npm --prefix packages/host run check`, exit 0 |
| Exact Host test command | PASS | `npm --prefix packages/host test`, final rerun 76/76 (one intermediate run hit a separately owned sandbox `Browser.close` timeout; final rerun passed) |
| Core + real Chromium suite | PASS | 52/52 |
| AB-5 security boundary | PASS | 6/6; local 302/307 and iframe blocked target hits = 0 |
| Production Host export | PASS | imported `index-final.js` and exercised open/snapshot/takeover; 4/4 combined artifact tests |
| AB-3 append | PASS | real Chromium `abc → XYZ → XYZ123` using CDP `commands:["selectAll"]` |
| AB-4 hover/input | PASS | protocol + Host WS + real browser `PointerEvent` payload tests |
| AB-6 crash recovery | PASS | killed only the test-created child; new target/pid; late old callback ignored |
| AB-7 concurrency | PASS | 20 same-Agent opens → one target; 4 Agents → one browser process |
| AB-10 storage isolation | PASS | real Chromium cookie/localStorage/sessionStorage isolated per browserContext |
| AB-11 screenshot credentials | PASS | visible password/OTP/token/payment fields fail closed before capture; normal page captures |
| Full 30s smoke functionality | PASS | snapshot/click/type/screenshot all succeeded |
| Full 30s screencast threshold | **FAIL / UNVER** | three runs had p95 138ms, 104ms, 122ms vs 100ms gate; an A/B run without Fetch setup was 131ms, so the miss is not attributed to AB-5 interception |

Negative controls: restoring the old full BrowserStatus takeover return made AB-1 fail; changing blocked redirect handling to `continueResponse` made the AB-5 response-stage test fail. Raw logs are retained in the isolated evidence directory and summarized in the final report.

Real OOPIF target creation was not observed in this headless Chromium build; the OOPIF attach/policy/resume path is covered by an injected CDP test, while the real cross-site iframe Document request was blocked before the target server received it. This remains **UNVER** for real OOPIF only.

Final SHA-256:

```text
b66765af2b39553395498aa20c6da29d1f39a8fcdaee26dc6749f0674b00613e  packages/host/index-final.js
```

## 2026-12-04 sandbox integration verification (0.1.4)

Production profile was not modified; no plugin install/remove and no Host restart was performed.

| Check | Result | Evidence |
|---|---|---|
| Host suite | PASS | `npm --prefix packages/host test` → 78/78 |
| Tools suite | PASS | `npm --prefix packages/tools test` → 28/28 |
| Client suite | PASS | `npm --prefix packages/client test` → 17/17 |
| Helper suite | PASS | `node --test packages/host/test/sandbox-launch.test.mjs` → 22/22; self-test 6/6 |
| Real Chromium interaction | PASS | navigate/screencast/snapshot/click/type/screenshot/takeover/resume all passed |
| 20 open/close/navigate/reload cycles | PASS | frontmost ASN changes 0; Chromium TCP listeners 0; forbidden argv hits 0; orphan PIDs/runtime dirs 0 |
| 30s screencast smoke | PASS | 59.78fps, p95 19ms, input p95 17ms, first frame 38ms |
| noSandbox removal | PASS | production patch has no `noSandbox`; `ChromiumProcess({noSandbox:true})` rejects before launch |
| Startup-only CDP methods | PASS | `Browser.getVersion` and `Browser.getBrowserCommandLine` allowed only before `completeStartup()` |

The macOS Host now launches Chromium only through the LSUIElement LaunchServices helper and owner-only UDS bridge. The helper uses `posix_spawn` fd3/fd4 anonymous pipes for `--remote-debugging-pipe`; there is no direct-spawn, loopback-CDP, or no-sandbox fallback on macOS. Crash cleanup completes before the Host emits `crash`, and a new browser waits for old-browser close.

Chromium RSS remains UNVER because this sandbox denies `ps`; the 30-second memory sample uses Host heap. Real OOPIF target creation, real login sites, and long multi-Session resource curves remain outside this gate.


