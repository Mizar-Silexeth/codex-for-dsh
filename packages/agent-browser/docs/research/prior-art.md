# Prior art and borrow decisions

| Candidate | License | What was inspected | Decision | Reason |
|---|---|---|---|---|
| OpenAI Codex IAB / Owl shell | Closed source | Local static reverse: browser-api, electron-main, compare-dsh, plugin-system | Reimplement concept only | No license to copy; use capability/security model, not code. |
| DSH Sidebar Browser | DSH source | `packages/client/ui-sidebar-browser`, Desktop `browser-guests.ts` | Adapt UI/lifecycle ideas | Existing iframe/webview is user-facing and not an automation backend; cannot provide full-site embedded control. |
| Playwright Chromium / CDP | Apache-2.0 | Local Playwright package and CDP pipe proof-of-concept | Depend on Chromium executable only; reimplement thin CDP client | Avoid dragging Playwright's full automation surface into the Host; keep a small audited pipe client. |
| Chrome DevTools Protocol | Protocol specification | `Page.startScreencast`, `Input.dispatch*`, `Accessibility`, `Target` | Depend on protocol | Standard, stable browser control surface. |
| Electron webview | Electron / BSD-style | DSH Desktop guest implementation | Reject for Web profile | Only available in Desktop; does not solve the current Web GUI. |
| WebRTC screen streaming | Various | Considered | Reject for P1 | Adds signaling, codecs, NAT, and operational complexity; CDP screencast is sufficient for a local LAN/host UI. |

## Feasibility evidence

`poc/cdp-screencast.mjs` launches Chrome for Testing with `--headless=new --no-sandbox --remote-debugging-pipe`, creates a target, starts `Page.startScreencast`, and receives a JPEG frame with viewport metadata. No TCP debugging port or OS window is used.

The sandbox flag is required in the current harness environment because Chromium sandbox initialization fails with `Operation not permitted`. Production configuration must expose this explicitly and default to the safest working mode for the host.

## Per-Session egress proxy (2026-12-09)

Requirement words: `HTTP CONNECT proxy`, `WebSocket Upgrade blocking`, `DNS pinning`, `private network policy`, `Chromium proxy-bypass-list`.

| Candidate | License | Maintenance / size | Inspected surface | Decision | Reason |
|---|---|---|---|---|---|
| `http-proxy` 1.18.1 | MIT | npm current 2026; small package | Package metadata and proxy model | Reject dependency; reimplement minimal tunnel | Full HTTP/WS server abstraction is broader than needed; does not provide DNS pinning or per-Session policy lifecycle. |
| `proxy-agent` 8.0.3 | MIT | npm current 2026; small package | Package metadata and client-agent model | Reject | Client-side agent, not a listening server for Chromium. |
| `mitmproxy` 2.1.2 | MIT | Active project; large Python stack | Package metadata and TLS-interception model | Reject | MITM is unnecessary: CONNECT host + DNS pinning is enough for private/DSH/WebSocket egress policy. |
| Node built-in `net` + `dns.lookup` | Node core | Runtime built-in | Local proof-of-concept | **Reimplement** | No new dependency; exact control over CONNECT/absolute-form parsing, DNS validation, pinned upstream address, idle timeout, and Session teardown. |

Proof-of-concept before implementation: Edge launched with `--proxy-server=127.0.0.1:<port> --proxy-bypass-list=<-loopback> --disable-quic --force-webrtc-ip-handling-policy=disable_non_proxied_udp`. A minimal Node proxy allowed the local test page and its WebSocket when policy allowed; when only the page port was allowed, the page loaded (`httpRequests=2`) but the private WebSocket was blocked before the server saw a connection (`wsConnections=0`, `blocked=1`). This is the F2P anchor for the production module. Real Chromium integration also showed that `ws://` may arrive at the proxy as CONNECT; therefore CONNECT authority policy must accept an exact allowed HTTP(S) origin on either scheme rather than assuming HTTPS only.

WebRTC boundary experiment: with the same proxy flags, a local STUN UDP server received 4 packets both with and without `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`; `--disable-features=WebRTC --disable-blink-features=WebRTC` also left the packet count unchanged. Therefore WebRTC UDP remains `UNVER`; the proxy proof covers HTTP(S) and WebSocket TCP/Upgrade, not a hard UDP firewall.

macOS seatbelt boundary experiment: a custom `sandbox-exec` profile intended to allow only `localhost:*` outbound failed with `sandbox_apply: Operation not permitted` in this Host context. Therefore a Host-level seatbelt UDP firewall cannot be added without entitlements/privilege changes; no such system change was made.

WebRTC script-guard decision: because Chromium flags and seatbelt are ineffective here, the implementation uses CDP `Page.addScriptToEvaluateOnNewDocument` for page/iframe and `Runtime.evaluate` before worker resume to replace `RTCPeerConnection`, `webkitRTCPeerConnection`, and `WebTransport` with throwing constructors. Real Chromium F2P: guarded main page + dedicated worker produced 0 STUN packets; `blockWebRtcScripts=false` control produced 3 packets. This is a verified ordinary-web-content script boundary, not a kernel/UDP firewall; status reports `webrtcPolicy='script-blocked'`.

