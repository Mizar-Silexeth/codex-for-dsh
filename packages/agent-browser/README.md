# DSH Agent Browser

Codex-style in-app browser for DSH: a floating, non-stealing window that renders a real dedicated Chromium page through CDP screencast and relays trusted input. The agent and the user operate the same page.

## Non-negotiable properties

- No OS browser window and no remote debugging TCP port.
- Real Chromium rendering, not an iframe; sites that forbid framing still work.
- User and agent share one page per DSH Session.
- Agent tools, approval, origin policy, snapshots, screenshots, and lifecycle are complete.
- Existing `browserUse` providers are not replaced; this plugin owns a separate `agent_browser_*` tool namespace.
- Dedicated local profile; no reading of the user's Chrome profile or cookies.

## Layout

- `packages/host` — CDP pipe client, browser process, per-Session pages, screencast/input service, WebSocket route.
- `packages/client` — floating window UI source and self-contained ModuleLoader artifact.
- `packages/tools` — agent tools, approval policy, and plain-JS `dist` output.
- `bundle metadata` — root `package.json`, `cordis.patch.yml`, locales, icon, and detail document.
- `tests` — CDP, protocol, UI contract, and real-browser E2E.
- `skills/agent-browser` — model-invocable browser skill, routing evals, and behavior scenarios.

## Status

The 0.2.13 runtime implements the cross-module contract in [`docs/AB-020-CONTRACTS.md`](docs/AB-020-CONTRACTS.md), including per-Session windows/processes, the model-invocable skill, the per-Session egress proxy, the WebRTC/WebTransport script guard, firewall-driven ServiceWorker policy, and the per-Session gid + setgid launcher + pf process firewall. See [`docs/AB-020-ACCEPTANCE.md`](docs/AB-020-ACCEPTANCE.md) for the acceptance matrix.

## Use

Open a DSH Session and click **打开 Agent Browser**. Enter an HTTP(S) address, or ask the agent to use `agent_browser_open`. The model loads [`skills/agent-browser/SKILL.md`](skills/agent-browser/SKILL.md) and follows `status → open when needed → snapshot → action → fresh snapshot`. Temporary screenshots use `persist:false`; if `read_image` or `vision_describe` is available the agent reads the path before `expiresAt`. If the reader is absent or returns unavailable/service-not-ready, the agent does not retry it or substitute `screen_ocr`/`terminal`/`read_page`; it uses `persist:true` only when visual inspection is essential, disclosing the durable attachment. Direct canvas input hands control to the user; **恢复 Agent 控制** returns control to the agent. Takeover ends the agent turn and invalidates snapshots and origin approvals, so continuation begins with `agent_browser_status` and a fresh snapshot.

## Live frames (0.2.13)

`agent_browser_screenshot({livePreview:true})` returns the current screencast frame. The Host starts the stream on demand, waits up to `liveFrameWaitMs` (default 250 ms), and fails with `NO_LIVE_SCREENCAST_FRAME` if no fresh frame arrives; it never substitutes a static capture. Check `agent_browser_status` → `capabilities.livePreview` for `{available, reason, frameAgeMs}` before requesting it. Ordinary screenshots remain fresh static captures.

Concurrent navigation waits now settle independently: a terminal event is attributed to `target`, `other`, or `unknown`; an event from another navigation leaves that wait pending for its own timeout instead of resolving it early. Before a click, the target is scrolled into view and its center is measured again, so an offscreen element is not clicked at a stale position. Hit-testing for overlay coverage is a separate, not-yet-shipped hardening option; this release does not add it to the CDP allowlist.

## Configuration

- `navigationPolicy` (`policy` | `ask-always`, default `policy`): `policy` lets the Session approval policy decide whether public HTTP(S) origins prompt; `ask-always` prompts per origin.
- `approvalLifetime` (`turn` | `session`, default `session`): controls how long an origin approval remains cached. User navigation, takeover/resume, crash, and dispose invalidate it.
- `allowObservationDuringUserControl` (default `false`): permits status/snapshot observation while the user controls the page; status itself remains available.
- `deferAdvancedTools` (default `false`): optional delayed loading for advanced actions. Keep it off unless the dispatcher supports newly deferred tools.
- `blockPrivateNetwork` (default `true`) and `allowedPrivateOrigins` (default `[]`): block loopback/private/link-local destinations unless explicitly allowed.
- `firewallMode` (`required` | `best-effort` | `off`, default `required`): per-Session process firewall. Each Session gets a dedicated gid, root-owned setgid Chromium launcher, fixed loopback proxy port, and a group-scoped pf anchor rule. `required` refuses to launch if the manifest, helper identity, process-tree gid, or active pf rule cannot be verified; status reports `firewallPolicy='enforced'|'UNVER'`. Threat model: ordinary web pages and compromised renderers; a fully controlled same-user native process is outside the per-slot isolation claim, while PF still restricts every slot to proxy ports.
- `egressProxy` (default `true`): per-Session localhost HTTP/CONNECT proxy for HTTP(S) and WebSocket egress policy; requires `browserProcessScope: session`. `proxyIdleTimeoutMs` (default 30000) and `proxyMaxConnections` (default 256) bound resources.
- `blockWebRtcScripts` (default `true`): installs the page/iframe/worker guard for `RTCPeerConnection`, `webkitRTCPeerConnection`, and `WebTransport`; status reports `webrtcPolicy='script-blocked'`.
- `serviceWorkerPolicy` (`auto` | `block` | `allow`, default `auto`): `auto` allows ServiceWorkers when the process firewall is enforced and blocks them otherwise; `allow` still fails closed if neither firewall nor pre-execution guard is available.
- `blockPopups` (default `true`) and `subresourcePolicy` (`block-sensitive` | `same-origin` | `allow`, default `block-sensitive`): bound popup and subresource behavior.
- `blockedOrigins`: canonical HTTP(S) origins that remain blocked for both user and agent navigation.
- `liveFrameMaxAgeMs` (default 1000) and `liveFrameWaitMs` (default 250): maximum accepted live-frame age and the on-demand first-frame wait budget. Set the wait to 0 for fail-fast behavior.
- `approvalTtlMs`, `snapshotTtlMs`, `requestTimeoutMs`, `maxScreenshotBytes`: existing bounded lifetime and size controls.

## Network egress boundary

With `egressProxy: true`, each Session launches a localhost HTTP/CONNECT proxy and Chromium is forced through it. HTTP(S) and WebSocket requests are checked against blocked/private/DSH origin policy and DNS-pinned before the upstream connection; real Chromium tests prove a private WebSocket is blocked before the server sees a connection. This is not a TLS MITM proxy. `blockWebRtcScripts` (default `true`) installs a pre-document/worker guard for `RTCPeerConnection`, `webkitRTCPeerConnection`, and `WebTransport`; real STUN testing produced 0 packets with the guard and 3 in the disabled control. `serviceWorkerPolicy='auto'` allows ServiceWorkers when the process firewall is enforced and blocks them otherwise. Status reports `webrtcPolicy='script-blocked'` and the actual `firewallPolicy`/`serviceWorkerPolicy`. These are layered ordinary-web-content boundaries; the process firewall is the hard network boundary.

## Skill and evals

The canonical skill is [`skills/agent-browser/SKILL.md`](skills/agent-browser/SKILL.md); [`docs/SKILL.md`](docs/SKILL.md) is the human-facing index. Routing and behavior evals live under [`skills/agent-browser/evals/`](skills/agent-browser/evals/). Run the deterministic routing check from the repository root:

```bash
skill-eval --root skills --cases skills/agent-browser/evals/cases.json
```

See [`packages/host/VERIFICATION.md`](packages/host/VERIFICATION.md), [`packages/client/VERIFICATION.md`](packages/client/VERIFICATION.md), and [`packages/tools/VERIFICATION.md`](packages/tools/VERIFICATION.md) for evidence and remaining limits.
