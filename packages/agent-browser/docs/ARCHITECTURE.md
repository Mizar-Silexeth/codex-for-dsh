# Architecture

## Why a streamed browser surface

DSH Web already ships an iframe sidebar browser and Desktop has a sandboxed webview guest. Neither is an agent-controllable browser backend, and iframe embedding fails on many real sites. A dedicated headless Chromium controlled over `--remote-debugging-pipe`, with `Page.startScreencast` frames rendered into a DSH canvas, provides:

- full site compatibility without framing;
- no OS window or screen focus theft;
- one shared live page for user and agent;
- trusted CDP input and snapshots;
- no open TCP debugging port.

## Components

```text
DSH Client floating window
  ├─ canvas: JPEG screencast frames
  ├─ toolbar: navigation / address / reload / detach
  └─ input relay: mouse / wheel / key / composition
        │ authenticated same-origin WebSocket
        ▼
Host AgentBrowser service
  ├─ per-Session page/target map
  ├─ CDP pipe client + method allowlist
  ├─ screencast broadcaster + frame ack
  ├─ snapshot / click / type / scroll / press / screenshot
  ├─ approval + origin policy
  └─ agent/disposed cleanup
        │ null-terminated JSON over fd 3/4
        ▼
Dedicated headless Chromium + persistent local profile
```

## Protocol

Client → Host:

```json
{"type":"hello","sessionId":"..."}
{"type":"navigate","url":"https://example.com"}
{"type":"reload"}
{"type":"input","event":{"kind":"mouse","action":"press","x":100,"y":50,"button":"left","clickCount":1}}
{"type":"input","event":{"kind":"key","action":"down","key":"A","code":"KeyA","modifiers":2}}
{"type":"input","event":{"kind":"text","text":"hello"}}
```

Host → Client:

```json
{"type":"status","sessionId":"...","url":"...","title":"...","ready":true}
{"type":"frame","sessionId":"...","mime":"image/jpeg","data":"...","metadata":{}}
{"type":"error","sessionId":"...","code":"...","message":"..."}
```

## Security boundary

- The WebSocket upgrade uses `connection.admit()`; unauthenticated sockets are rejected.
- `sessionId` must name a live agent.
- CDP runs over inherited file descriptors, not a listening port.
- The Host exposes only allowlisted CDP methods.
- Navigation is restricted to HTTP(S), blocks credentials and the DSH application origin, and asks DSH approval once per session/origin.
- No cookie, storage, arbitrary evaluation, file, download, or raw-CDP tool is exposed in P1.
- User input is real input to the dedicated page; page content is untrusted and never enters system instructions directly.

## Conflict policy

The plugin does not call `browserUse.register()`. Existing Playwright/DevTools providers keep working. The agent receives a prompt section that prefers `agent_browser_*` when the user asks for a visible in-app browser and reserves existing browser tools for headless/attach workflows.
