# Agent Browser Client Contract v1

## Deliverable and ModuleLoader format

- ESM source and pure-logic test entry: `packages/client/index.js`.
- Self-contained classic-script ModuleLoader artifact: `packages/client/client.js`.
- The bundle must load `client.js` (or copy it to the package-root `client.js`). It registers:

```js
window.__ModuleLoader__.load({
  id: 'codex-for-dsh-agent-browser',
  factory(require) {
    const React = require('react')
    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) { /* registers the two slots below */ },
    }
  },
})
```

No Harness Client package is imported. React is the only ModuleLoader dependency.

## Slots

| Slot | Entry id | Purpose |
|---|---|---|
| `shell.overlay` | `agent-browser.launcher` | Root-scoped fallback launcher at bottom-right for blank/new-session and other non-composer variants. Hidden when no Session is available or the selected Session window is already open. |
| `shell.overlay` | `agent-browser.window` | Root-scoped floating, draggable/resizable Agent Browser window. The host overlay layer is click-through; the window opts back into pointer events. |
| `conversation.composer.dock` | `agent-browser.toggle` | Session-scoped open/minimize/restore button. |
| `main` | not used | `main` is a keyed single-occupant panel seat; registering there would shadow the Conversation. |

Client slot inspection timed out in this environment, so the slot shapes were verified from DSH 0.2.2-rc.5 source: `shell.overlay` is `list/root`, `conversation.composer.dock` is `list/session`, and `main` is keyed/root with `conversation` already occupied.

## WebSocket

- Path: `/agent-browser/ws`
- Opener: `ctx.connection.openWebSocket('/agent-browser/ws')`
- Transport: text JSON, same-origin authenticated carrier.
- One socket per visible Session window. Minimizing closes the UI socket; restoring reconnects. The Host page remains alive for the Agent.
- The Client reconnects with bounded exponential backoff (250 ms to 5 s) while the window is visible.

### Client → Host

```json
{"type":"hello","sessionId":"session-1"}
{"type":"navigate","url":"https://example.com/"}
{"type":"reload"}
{"type":"back","sessionId":"session-1"}
{"type":"forward","sessionId":"session-1"}
{"type":"takeControl","sessionId":"session-1"}
{"type":"resumeAgent","sessionId":"session-1"}
{"type":"frameAck","sessionId":"session-1","frameId":"frame-42"}
{"type":"input","event":{"kind":"mouse","action":"press","x":100,"y":50,"button":"left","clickCount":1,"modifiers":0}}
{"type":"input","event":{"kind":"key","action":"down","key":"Enter","code":"Enter","modifiers":0}}
{"type":"input","event":{"kind":"text","text":"hello"}}
```

Rules:

- `hello` is sent once per socket immediately after `open`.
- The WebSocket is bound to one Session by `hello`; subsequent navigation/reload/input messages omit `sessionId`. Host treats WebSocket navigation as user navigation. The Client never renders an approval dialog; Agent navigation approval remains Host-owned.
- The first real mouse/key/text input sends `takeControl`. Host then rejects Agent input until the user clicks **Resume agent**, which sends `resumeAgent`.
- `back`/`forward` are best-effort. If unsupported, Host returns `error` with `operation:"back"|"forward"` and code `UNSUPPORTED`, `NOT_SUPPORTED`, or `METHOD_NOT_FOUND`; the Client then disables that button.
- `frameAck` is sent after the frame is drawn or after a decode attempt fails, preventing a decode error from permanently stalling screencast backpressure. `frameId` is echoed when supplied.
- Input is serialized by the Host. The Client does not implement its own CDP queue.

### Host → Client

```json
{"type":"status","sessionId":"session-1","url":"https://example.com/","title":"Example","ready":true,"control":"agent","capabilities":{"back":true,"forward":true}}
{"type":"frame","sessionId":"session-1","frameId":"frame-42","mime":"image/jpeg","data":"...","metadata":{"viewport":{"width":1280,"height":800},"cursor":"pointer"}}
{"type":"error","sessionId":"session-1","code":"APPROVAL_REQUIRED","message":"Waiting for approval","operation":"navigate"}
```

`status.ready=false` with code `APPROVAL_REQUIRED` or `NAVIGATION_APPROVAL` is shown as a non-modal “Waiting for approval” banner. Other errors use `role="alert"`.

## Input events

### Mouse

```json
{"kind":"mouse","action":"press|release|move","x":0,"y":0,"button":"left|middle|right|none","clickCount":1,"modifiers":0}
{"kind":"wheel","x":0,"y":0,"deltaX":0,"deltaY":0,"modifiers":0}
```

- `x/y` are CSS pixels in the Host viewport, not canvas pixels.
- Letterboxing is removed before mapping coordinates.
- Wheel is a separate event kind; the Host decides CDP normalization.

### Key

```json
{"kind":"key","action":"down|up","key":"a","code":"KeyA","modifiers":4}
```

CDP modifier bits: Alt=1, Ctrl=2, Meta=4, Shift=8.

- Printable characters without Ctrl/Meta/Alt are sent as `text`, not as raw key events, avoiding duplicate insertion.
- Non-printable keys and shortcuts use `key`.
- IME composition is buffered locally and emitted exactly once as `text` on `compositionend`.
- Paste is emitted as `text`.

### Text

```json
{"kind":"text","text":"literal text"}
```

The Host should use `Input.insertText` or an equivalent CDP text path. No file upload, drop, arbitrary JavaScript, cookie, download, or raw-CDP message is exposed by this Client.

## User takeover

- Host `status.control` is `agent` or `user`.
- The first real press, drag/move-with-buttons, wheel, key, IME composition, input, or paste sends `takeControl` and immediately shows **You have control / Resume agent**.
- **Resume agent** sends `resumeAgent`; Host resumes Agent input admission.
- Hover-only pointer movement does not take control.

## Frame metadata

Required for correct input mapping:

```json
{"viewport":{"width":1280,"height":800}}
```

Accepted fallbacks, in order: `metadata.viewport.width/height`, `metadata.width/height`, `metadata.deviceWidth/deviceHeight`, then the previous frame size or 1280×800.

Optional `metadata.cursor` values: `default`, `pointer`, `text`, `crosshair`, `move`, `not-allowed`. The Client always draws a local cursor because CDP screencast normally omits it. Unknown values fall back to an arrow.

## Local UI state

Persisted under `dsh.agent-browser.window.v1.<sessionId>`:

```json
{"x":120,"y":80,"width":900,"height":620,"minimized":false}
```

Only geometry and minimized state are stored. URL, title, JPEG data, page content, cookies, and credentials are never persisted by the Client. Storage failure degrades to in-memory state.

## Visual and accessibility constraints

- All UI colors, borders, surfaces and focus rings use `--dsw-alias-*` / `--dsw-*` tokens.
- Canvas artwork may use token-resolved colors with minimal fallback values.
- No `document.body` writes, no iframe, no remote runtime, no Harness Client package import.
- Controls are native buttons/inputs with labels, focus-visible rings, disabled states and status/alert roles.
