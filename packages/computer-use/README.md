# Codex-style computer use bundle

This opt-in DSH bundle combines existing DSH capabilities:

- `@deepseek-ai/dsh-experimental-cua-macos` for native macOS apps through the `cua` tool in PTC sessions.
- A thin Playwright MCP provider for headless Chromium through `mcp__playwright-mcp__*` tools. It adds `--no-sandbox` because this host's process sandbox otherwise crashes Chromium.
- A monotonic guard that denies `browser_run_code_unsafe` and `browser_file_upload`.

It does **not** install, extract, or call Codex/ChatGPT. It does not copy a third-party desktop runtime.

## Enable

Install this directory as a local DSH bundle, then enable it in **Plugins**. The lazy browser provider adopts currently live Sessions as well as future ones. Switch the session to **PTC** to use native CUA.

On macOS, Accessibility must be granted to the helper application launched through LaunchServices. If DSH runs sandboxed, a direct spawn keeps responsibility on the Node host and can report `false` even when the helper already has a TCC grant.

## Use

- Native apps in PTC: initialize `connectCua(() => tools.cua, ...)`, call `cua.getCapabilities()`, then `getApp`, `getAccessibilityTree`, `getScreenshot`, `click`, `typeText`, and related methods.
- Codex-style facade: import `connectCodexCua` from `dsh-codex-computer-use/codex-cua-facade`, then call `getAppState('App Name', { windowId: 7 })` for AX state, screenshot, semantic revision/diff, and facade-local usage in one call. See [`CODEX_CUA_FACADE.md`](docs/CODEX_CUA_FACADE.md).
- Browser: call the Playwright MCP tools to open a tab, read its accessibility snapshot, click, type, navigate, and capture screenshots.
- **Lazy startup**: Session creation registers tool definitions only. The per-Session MCP process starts on the first `mcp__playwright-mcp__*` call, closes after 10 idle minutes, and is capped at 4 live runtimes host-wide.

The bundle registers CUA only for the `ptc` preset, matching DSH's permission page and avoiding raw nested-JSON tool arguments. Browser tools are Session-owned and serialized by DSH's browser-use runtime.

## Safety boundaries

- Headless, isolated Chromium by default; no visible browser window is launched.
- No continuous screen recording and no full-screen capture tool.
- CUA keeps application consent, cancellation, timeouts, fresh-snapshot checks, and durable screenshot attachments.
- CUA defaults to background observation/input. Explicit `activate`/`show`, or an application that requires foreground, can change focus; the model should explain that need first.
- Input already delivered cannot be undone.
- Moving the real system pointer requires explicit approval on the first request in a session; later explicit moves reuse that decision until the session or DSH restarts.
- Application grants survive turns, DSH restarts, and disabling the bundle. Disabling the bundle withdraws tools but does not revoke macOS TCC permissions or saved application grants.
- `browser_run_code_unsafe` and `browser_file_upload` are denied by a monotonic guard.

## Conflicts

Do not enable this bundle together with any other computer-use provider or browser-use provider. Both registries are exclusive; a second provider fails activation. This includes `@deepseek-ai/dsh-cua-bundle`, Cua Driver adapters, Stagehand, and another Playwright/Chrome DevTools provider.

## Failures and recovery

- **Native helper preparation**: source builds normally require Swift/Command Line Tools. This machine's SwiftPM manifest compilation is blocked by `sandbox_apply: Operation not permitted`, so the bundle uses the already-built signed helper. Its managed CUA provider reuses a live LaunchServices helper when present; otherwise it starts `--serve` directly and owns the process/socket lifecycle. Startup requires a matching ready record and socket; stale files from a dead helper are not used.
- **Accessibility denied**: a direct sandbox spawn is attributed to the Node host even when the helper has a TCC grant. Launch the signed helper application through LaunchServices outside the DSH sandbox, then retry; the provider will reuse its live ready/socket. Screen Recording is reported separately.
- **`Target crashed`**: the stock Playwright provider lacks `--no-sandbox` on this host. This bundle's provider adds it; if the error persists, inspect the browser provider row and Chromium installation.
- **Browser startup failure**: DSH's MCP provider rejects Session creation/resume and does not auto-retry a disconnected client. Fix the cause, then create a new Session or unload and resume the existing one.
- **Private SkyLight changes after macOS updates**: revalidate native input; do not automatically replay uncertain input.

## Known limits

- DSH 0.2.2-rc.5; macOS 14+ for native CUA.
- Chromium only for the browser provider.
- Browser runtimes close after 10 idle minutes; page state does not survive that reclamation.
- At most 4 browser runtimes may be live host-wide; additional calls queue within their timeout.
- Native background input uses private SkyLight symbols and must be revalidated after macOS updates.
- The facade's revision/diff is computed from returned AX text and window metadata; it is not a native AX revision identity. Diff input is capped at 400 lines and reports truncation.
- System-wide recent-use and frequency are `UNVER`; only usage observed through this facade instance is reported as `facade-local`.
- Real-model task success rate and peak memory are not yet measured.
