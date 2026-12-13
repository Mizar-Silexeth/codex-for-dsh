# Codex 风格电脑操作组合包

这是一个可选的 DSH 组合包，复用现有能力：

- `@deepseek-ai/dsh-experimental-cua-macos`：在 PTC 会话中通过 `cua` 工具控制 macOS 原生应用。
- 薄封装 Playwright MCP：通过 `mcp__playwright-mcp__*` 工具控制无头 Chromium。针对本机进程沙箱添加 `--no-sandbox`，否则 Chromium 会崩溃。
- 单调守卫：默认拒绝 `browser_run_code_unsafe` 与 `browser_file_upload`。

它**不会**安装、提取或调用 Codex/ChatGPT，也不复制第三方桌面运行时。

## 启用

在 **Plugins** 中安装并启用本目录，然后新建会话。浏览器提供方不会接管加载前已经活动的会话。使用原生 CUA 前请把会话切到 **PTC**。

在 macOS 上，辅助功能权限必须授予由 LaunchServices 启动的 helper 应用。若 DSH 在沙箱内直接 spawn helper，responsibility 会保持在 Node 宿主，即使 helper 已有 TCC 授权，也可能一直报告 `false`。

## 使用

- 原生应用：在 PTC 中初始化 `connectCua(() => tools.cua, ...)`，先调用 `cua.getCapabilities()`，再使用 `getApp`、`getAccessibilityTree`、`getScreenshot`、`click`、`typeText` 等方法。
- Codex 风格 facade：从 `dsh-codex-computer-use/codex-cua-facade` 导入 `connectCodexCua`，调用 `getAppState('应用名', { windowId: 7 })`，一次取得 AX 状态、截图、语义 revision/diff 和 facade 本地使用统计。契约见 [`CODEX_CUA_FACADE.md`](docs/CODEX_CUA_FACADE.md)。
- 浏览器：调用 Playwright MCP 工具打开标签页、读取无障碍快照、点击、输入、导航和截图。
- **按需启动**：Session 创建时只注册工具定义，不启动 MCP 进程；第一次调用任意 `mcp__playwright-mcp__*` 工具时才启动。空闲 10 分钟自动关闭该 Session 的浏览器运行时，全宿主最多同时保留 4 个运行时。

CUA 只注册到 `ptc` 预设，与 DSH 权限页一致，也避免原始嵌套 JSON 参数在当前模型通道中被序列化成字符串。浏览器工具按 Session 隔离并由 DSH 的 browser-use runtime 串行化。

## 安全边界

- 默认无头、隔离 Chromium，不启动可见浏览器窗口。
- 不持续录屏，不提供全屏截图工具。
- CUA 保留应用同意、取消、超时、新快照检查和截图附件管线。
- CUA 默认后台观察/输入；显式 `activate`/`show` 或必须前台的应用可能改变焦点，模型应先说明。
- 已发送的输入无法撤销。
- 第一次请求移动真实系统指针需要明确批准；之后显式移动复用该决定，直到会话或 DSH 重启。
- 应用授权跨轮次、跨重启、跨停用保留。停用组合包只撤回工具，不撤销 macOS TCC 权限或已保存的应用授权。
- `browser_run_code_unsafe` 与 `browser_file_upload` 由单调守卫拒绝。

## 冲突

不要与任何其他 computer-use 或 browser-use provider 同时启用。两个注册表都是独占的，第二个 provider 会激活失败，包括 `@deepseek-ai/dsh-cua-bundle`、Cua Driver 适配器、Stagehand，以及另一套 Playwright/Chrome DevTools provider。

## 失败与恢复

- **原生 helper 准备**：源码版通常需要 Swift/Command Line Tools。本机 SwiftPM manifest 编译被 `sandbox_apply: Operation not permitted` 阻止，因此组合包直接使用已构建的签名 helper。受管 CUA provider 会优先复用已由 LaunchServices 启动的 live helper；没有 live helper 时才以 `--serve` 直接启动并管理进程与 socket 生命周期。启动要求匹配的 ready 记录与 socket；死 helper 留下的旧文件不会被误用。
- **辅助功能被拒**：沙箱内直接 spawn 会被归因到 Node 宿主，即使 helper 已有 TCC 授权。请在 DSH 沙箱外通过 LaunchServices 启动已签名 helper 应用，再重试；provider 会复用其 live ready/socket。屏幕录制权限单独报告。
- **`Target crashed`**：库存 Playwright provider 在本机没有传 `--no-sandbox`。本包已补上；若仍出现，检查浏览器 provider 行与 Chromium 安装。
- **浏览器启动失败**：DSH MCP provider 会拒绝会话创建/恢复，断线后也不会自动重试。修复后新建会话，或卸载再恢复现有会话。
- **macOS 升级后私有 SkyLight 变化**：重新验证原生输入；不要自动重放不确定的输入。

## 已知限制

- DSH 0.2.2-rc.5；原生 CUA 需要 macOS 14+。
- 浏览器仅支持 Chromium。
- 浏览器运行时在空闲 10 分钟后关闭；超过空闲时间后，下一轮浏览器调用会重新启动，页面状态不跨空闲回收保留。
- 全宿主浏览器运行时并发上限为 4；超过上限的调用会排队，并受调用超时约束。
- 原生后台输入依赖私有 SkyLight 符号，macOS 升级后需重新验证。
- facade 的 revision/diff 由实际返回的 AX 文本和窗口元数据计算，不是原生 AX revision 身份；diff 最多比较 400 行，并显式报告截断。
- 系统级最近使用与频率为 `UNVER`；只报告通过当前 facade 实例观察到的 `facade-local` 使用统计。
- 真实模型任务成功率与峰值内存尚未实测。
