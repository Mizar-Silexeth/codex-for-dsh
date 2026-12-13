# Agent Browser

Agent Browser runs a dedicated Chromium page inside DSH — either as a **right-Sidebar tab** or as a **floating window**. It is a streamed browser surface, not an iframe: real sites render normally, the page does not take over an OS window, and the user and agent operate the same live page.

## Use

1. Open a Session.
2. Click **Open Agent Browser** below the composer. The browser lands in the right Sidebar by default; the floating window stays available for a second surface.
3. Enter an HTTP(S) address, or ask the agent to navigate.
4. Interact directly with the page in the canvas. The agent can inspect and operate the same page through `agent_browser_*` tools.

The Sidebar tab and the floating window are two presentations of **one Session, one page, one connection**: opening both never splits state, and the page keeps running while you hide either surface (frames pause only when nobody is watching).

Navigation and agent interaction use DSH's approval flow. The browser uses a dedicated local profile; it does not read your existing Chrome profile or cookies.

### In the Desktop shell (native webview backend, planned)

In the DSH desktop application the Sidebar can host a real embedded web page instead of a streamed canvas, matching how the Codex desktop browser works. This backend needs a small shell-side extension and is gated on configuration; until then the Sidebar shows the streamed surface.

## Safety and limitations

- No remote debugging TCP port is opened.
- Raw CDP, arbitrary JavaScript, cookie extraction, file access, downloads, and uploads are not exposed in P1.
- The current harness requires Chromium's `--no-sandbox` flag because sandbox initialization is denied by the host environment. This is explicit in configuration and should be revisited for production.
- Existing Playwright and Chrome DevTools providers remain available for headless or attach workflows; Agent Browser does not replace them.
