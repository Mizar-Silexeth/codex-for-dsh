# P1 DSH Cordis Provider Verification

## Scope

This package implements the native `browserUse` provider described by the root README and architecture sections 12–18. All provider writes are confined to `packages/provider/**`.

Delivered surfaces:

- exclusive `browserUse` registration through `BrowserUseProviderName('dsh-browser-extension')`;
- lazy per-live-Agent `SessionResources<BrowserSession>` acquisition;
- framed Unix-socket host transport with strict envelope and method-level contract validation, handshake, heartbeat, reconnect, and no side-effect replay;
- tools: `browser_status`, `browser_tabs_list`, `browser_tab_claim`, `browser_tab_release`, `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_scroll`, `browser_screenshot`;
- exact-origin preflight, one-shot DSH approval grants (`tabs.claim` inline grant or `policy.grantOnce` before navigation), lease/fence checks, canonical `tabs.act` snapshot binding, credential redaction;
- screenshot asset hash/size/type verification and import through `ctx.attachments.saveImage()`;
- static security guidance plus bounded dynamic runtime context;
- teardown order: stop tool admission → close Session resources → release the `browserUse` slot.

High-risk capabilities are hard-disabled by schema in P1: raw CDP, arbitrary evaluation, uploads, downloads, full tab enumeration, tab groups, asset export, and telemetry.

## DSH 0.2.2-rc.5 source checks

| Concern | Verified source | Implementation consequence |
|---|---|---|
| `browserUse` is a single exclusive slot | `packages/browser-use/browser-use/src/index.ts:15-45` | Registration is yielded first and released last; a second provider fails. |
| `SessionResources` owns one resource per exact live Agent and serializes operations | `packages/experimental/browser-use-runtime/src/index.ts:55-195` | Provider uses `SessionResources.run()` and never preconnects on Agent creation. |
| Tool policy order is pre-execute → approval → guard → dispatch → post-execute | `packages/core/tools/src/pipeline.ts:191-230` | Origin/lease preflight runs in `tools/pre-execute`; a monotonic guard rejects missing or unapproved plans. |
| Approval outcomes are `allowed-once`, `rejected`, `cancelled`, `unavailable`; missing channels fail closed | `packages/core/tools/src/pipeline.ts:428-480` and `packages/interaction/user-approval/src/index.ts:224-260` | Only `allowed-once` mints a grant; every other outcome never reaches the host. |
| Prompt sections and dynamic contexts are registry contributions | `packages/core/system-prompt/src/index.ts:477-529` | Provider registers one static safety section and one bounded runtime context. |
| Image attachments are durable refs, not paths/base64 | `packages/attachment/attachment/src/index.ts:178-186` and `packages/attachment/attachment/src/types.ts:10-32,126-133` | Screenshot bytes are verified, saved once, and returned as `ImageAttachmentRef`; no host path or base64 enters tool output. |

## Prior-art pass

| Candidate | License | Maintenance / size evidence | Borrow decision |
|---|---|---|---|
| DSH Stagehand native provider | MIT | Local 0.2.2-rc.5 source; native provider and lifecycle tests | Adapt only the lifecycle shape: lazy `SessionResources`, child tool scope, slot released after cleanup. No Stagehand code or dependency is copied. |
| Playwright MCP provider / `@playwright/mcp` | Apache-2.0 | npm `@playwright/mcp` 0.0.86 at review time | Reject as the P1 backend: it is MCP/process oriented and does not provide this project's exact-origin, tab-lease, one-shot approval, and attachment contract. |
| Chrome DevTools MCP | Apache-2.0 | npm `chrome-devtools-mcp` 1.14.0 at review time | Reject as a dependency: raw CDP is explicitly default-off here, and its tool surface is broader than P1. |
| MDN native-messaging example | Documentation example | Official MDN WebExtensions example | Reference for native framing only; protocol and policy are reimplemented against local contracts. |

Decision: **reimplement** the provider transport and policy adapter. The DSH lifecycle pattern is adapted, while the browser control protocol remains clean-room and contract-driven.

## Security invariants covered by code

- `daemon.json` must be an owner-only regular file; the socket must be owner-only on POSIX.
- Bootstrap secrets, nonces, full URLs, query strings, input text, DOM, and asset bytes are never logged or placed in approval reasons.
- Every request has a relative deadline; a timeout invalidates the connection rather than risking a late side effect.
- Reconnect performs a fresh handshake and clears leases, snapshots, cached grants, and pending approval plans. Pending commands reject; commands are not replayed.
- Lease commands carry `leaseId`, monotonic `fence`, exact `origin`, and current `policyVersion`.
- Snapshot actions require a live snapshot bound to the same lease/fence/origin; credential nodes cannot be clicked or typed into.
- Approval grants bind Session, call, tab, optional lease, origin, capabilities, action hash, nonce, creation/expiry time, and policy version. The local consumer burns a grant before the host call.
- Tab enumeration returns only user-shared or Session-leased tabs and omits full URLs.
- Screenshot assets are limited to PNG/JPEG/WebP, checked against declared byte length and SHA-256, then imported as durable DSH attachments.

## Isolated integration tests

`tests/integration.test.ts` starts a temporary owner-only Unix-socket fake native host and uses real DSH Cordis `BrowserUseRegistry`, `ToolsService`, `SystemPrompt`, tool pipeline, and `SessionResources`. It does not start a real browser, model, extension, or user profile.

Coverage:

1. disabled provider registers nothing and opens no socket;
2. lazy connection, single-slot conflict, and teardown order;
3. shared-tab list/claim, snapshot binding, wrong-fence rejection, credential redaction;
4. one-shot approval field binding and action-hash agreement;
5. rejected/cancelled/unavailable approval fail closed;
6. target-origin navigation approval without query leakage and old-snapshot invalidation;
7. heartbeat reconnect, lease invalidation, and no side-effect replay;
8. screenshot verification and attachment import without base64/path leakage;
9. high-risk config rejection and absent high-risk tools;
10. per-Session serialization, cross-Session parallelism, and same-tab lease competition.

## Verification commands

```bash
npm run check --workspace dsh-browser-provider
npm run test --workspace dsh-browser-provider
```

Final results:

- `npm run check --workspace dsh-browser-provider` — exit 0.
- `npm run test --workspace dsh-browser-provider` — 12/12 passed.
- Root `npm test` — contracts 73/73, provider 12/12, installer 22/22; exit 0.
- Root `npm run check` — contracts, provider, and installer checks all exit 0.
- `npm audit --prefix packages/provider --json` — 0 vulnerabilities after overriding the transitive MCP client to 2.3.0 and Undici to 8.12.2.

## Real Chromium E2E

From `packages/provider`:

```bash
DSH_BROWSER_E2E_NO_HEARTBEAT_SHIM=1 \
NODE_OPTIONS='--import=tsx/esm' \
node ../../tests/e2e/independent-process.mjs tests/real-chromium.e2e.mjs
```

Result: **PASS**. The E2E sets `chromiumSandbox: true`, observes the real browser command line, rejects `--no-sandbox` / `--disable-setuid-sandbox`, and runs the full provider/native-host/extension flow. The independent-process wrapper is required only because the validation tool itself runs under a Seatbelt parent that otherwise prevents Chromium from initializing its own sandbox.

## Known limits

- The fake host validates provider behavior in isolation; it is not a substitute for the full Chromium extension + native daemon E2E gate.
- The provider speaks the final contracts method schemas directly (`tabs.act`, `tabs.navigate` with `targetOrigin`, `policy.grantOnce`, canonical snapshot/screenshot responses). The native host remains responsible for peer authentication and extension normalization.
- Persistent origin grants are read through `policy.get`; if a deployment lacks that method, the request fails closed rather than silently allowing the origin.
- P1 intentionally exposes no raw CDP, upload, download, full tab enumeration, tab group, arbitrary JavaScript, or asset-export tool.
