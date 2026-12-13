# Agent Browser Tools Verification

## Scope

This package implements the independent `agent_browser_*` DSH tool namespace for the visible in-app browser. It does **not** call `browserUse.register()`, does not replace Playwright/DevTools providers, and writes only under `packages/tools/**`.

Delivered tools:

- `agent_browser_status`
- `agent_browser_open`
- `agent_browser_snapshot`
- `agent_browser_click`
- `agent_browser_type`
- `agent_browser_scroll`
- `agent_browser_press`
- `agent_browser_screenshot`
- `agent_browser_request_takeover`

The package emits plain ESM JavaScript to `dist/index.js` while retaining TypeScript source under `src/`.

## Host contract

`src/host-contract.ts` defines the narrow same-process `AgentBrowser` service used by the tools:

- `status(agent)`
- `open(agent, { url?, approval? })`
- `snapshot(agent)`
- `click/type/scroll/press(agent, snapshot-bound input)`
- `screenshot(agent, optional snapshot binding)` returning `{ asset, bytes? }`
- optional `readAsset(asset)` for asset-only screenshot responses
- `requestUserTakeover(agent, { reason })`
- `disposeSession(sessionId)`

Navigation approval proof shape:

```ts
{
  approvalRequestId: string
  sessionId: string
  origin: string
  actionHash: string // sha256:<64 lowercase hex>
  nonce: string // 32-byte base64url
  expiresAt: number
  singleUse: true
}
```

The Host remains responsible for live-Agent checks, CDP allowlisting, HTTP(S) and DSH application-origin enforcement, proof validation/consumption, and final revision/fence checks.

## DSH 0.2.2-rc.5 source checks

| Concern | Verified source | Implementation consequence |
|---|---|---|
| Tool registration and mandatory output contract | `packages/core/tools/src/index.ts:121-153` | Every tool declares a JSON output schema and pure renderer. |
| Pre-execute → approval → guard → dispatch order | `packages/core/tools/src/pipeline.ts:191-230,428-480` | Navigation asks through the standard approval seam; the guard rejects missing plans, while the pipeline denies rejected/cancelled/unavailable approval before dispatch. |
| Approval outcomes fail closed | `packages/interaction/user-approval/src/index.ts:224-260` | Only `allowed-once` permits Host navigation. |
| Agent lifecycle events | `packages/core/agent/src/runtime-types.ts:275-300,401-418` | `agent/turn-stopping` clears snapshots; `agent/disposed` disposes the Host Session. |
| Prompt section registration | `packages/core/system-prompt/src/index.ts:477-494` | Static guidance explains the visible in-app browser vs existing Playwright/headless tools. |
| Durable image attachments | `packages/attachment/attachment/src/index.ts:178-186` and `types.ts:126-133` | Screenshot bytes are validated and passed to `ctx.attachments.saveImage()`. |

## Security and lifecycle invariants

- Navigation accepts HTTP(S) only, rejects credentials, and applies configured exact-origin blocks before approval.
- DSH approval is requested once per Session and origin. The Host receives a short-lived, single-use proof only for the first approved navigation.
- Approval reasons contain the origin but omit URL path, query, fragment, and input text.
- Snapshots bind `snapshotId`, `revision`, and `fence`; wrong or expired identities fail before Host dispatch.
- Click/type require a current non-credential node. Credential names/values are defensively redacted.
- Click/type/scroll/press clear the cached snapshot unless the Host returns a replacement snapshot.
- Turn end clears temporary snapshot/plan state but preserves Session origin approvals and the visible page.
- Agent disposal and provider unload dispose Host Session state.
- `agent_browser_request_takeover` accepts only `authentication`, `captcha`, `user_requested`, or `other`; it calls the Host, clears snapshots and Session origin approvals, and invokes `exec.concludeTurn()` after success.
- Screenshot assets validate MIME, byte length, expiry, and SHA-256 before attachment import. Asset names are reduced to a sanitized leaf name; base64 and host paths are never returned.
- Page content is untrusted and is never injected into the system prompt.

## Prior-art decision

The repository's existing `docs/research/prior-art.md` records the overall IAB/DSH/Playwright/CDP research. For this package:

| Candidate | License | Decision | Reason |
|---|---|---|---|
| DSH Stagehand native provider | MIT | Adapt lifecycle shape only | Reuse the idea of scoped tool registration and deterministic cleanup; no Stagehand code or dependency is copied. |
| Playwright MCP | Apache-2.0 | Reject as a dependency | This namespace must coexist with existing Playwright tools and control a Host-owned visible page, not launch a separate MCP browser. |
| Chrome DevTools MCP | Apache-2.0 | Reject as a dependency | Raw CDP is Host-owned and intentionally not exposed to the model. |

Decision: **reimplement** the thin DSH tool/policy adapter against the narrow Host service contract.

## Isolated tests

`tests/integration.test.ts` uses real DSH Cordis `ToolsService`, `SystemPrompt`, approval pipeline, and a fake in-process Host AgentBrowser service. It does not launch Chromium, a model, a browser profile, a window, or a network connection.

Coverage:

1. nine independent tools, empty `browserUse` slot, and prompt guidance;
2. status dispatch;
3. one approval per Session/origin and single-use proof fields;
4. rejected/cancelled/unavailable approval fail closed;
5. snapshotId/revision/fence binding and stale-state clearing;
6. credential-node rejection and no input-text echo;
7. scroll/press snapshot binding;
8. screenshot asset verification and attachment import without base64/path leakage;
9. asset-only screenshot fallback through `readAsset`;
10. turn-end cleanup with Session approval retention;
11. agent disposal and replacement-Agent reapproval;
12. provider-unload Host cleanup;
13. blocked origins and absence of high-risk tools;
14. takeover reason validation, Host handoff, turn conclusion, and snapshot/approval invalidation.

## Verification commands

```bash
npm run check
npm test
npm run build
node -e "import('./dist/index.js').then(m => console.log(m.name, m.inject.join(',')))"
npm audit --json
```

Final results:

- `npm run check` — exit 0.
- `npm test` — 17/17 passed.
- `npm run build` — exit 0; emits `dist/index.js` and declarations.
- Plain JS import smoke test — exit 0; exports `apply` and injects `agentBrowser,agents,tools,systemPrompt`.
- `npm audit --json` — 0 vulnerabilities.

## Live DSH verification (2026-12-02)

A fresh normal DSH Session exercised the installed bundle against a real local HTTP page:

- `agent_browser_status` accepts Host `control`, `generation`, and `targetId`.
- `agent_browser_snapshot` returned the same page title/nodes shown in the floating window.
- `agent_browser_click` and `agent_browser_type` changed the shared page; stale snapshot identity after click was correctly rejected until a fresh snapshot.
- During user takeover, Agent click failed closed with `The user currently controls this page; resume the agent first`; after `恢复 Agent 控制`, click succeeded.
- `agent_browser_open` requested DSH approval; after `允许一次`, navigation to `/page2` succeeded and returned `approval: approved-once`.
- `agent_browser_screenshot` with a fresh snapshot binding imported a JPEG attachment and verified asset byte length/SHA-256.

Approval compatibility notes:

- Tools and Host now share the exact `agent-browser.navigate\0<sessionId>\0<origin>` SHA-256 preimage.
- The standard Tools pipeline is authoritative for approval outcome; the plugin guard no longer depends on waterfall listener ordering.

## Known limits

- Tests use a fake Host service; real Chromium/CDP/screencast behavior belongs to the Host E2E gate.
- The Host must independently block the DSH application origin and enforce proof consumption; tools additionally support configured exact-origin blocks.
- P1 intentionally exposes no cookie, storage, arbitrary JavaScript, file, download, upload, or raw-CDP tool.

## 2026-12-04 AB-1/AB-7/AB-8/AB-9 verification

Bundle version: `0.1.3`.

| Check | Result | Evidence |
|---|---|---|
| Tools typecheck | PASS | `npm --prefix packages/tools run check`, exit 0 |
| Exact Tools test command | PASS | 28/28 |
| AB-1 post-commit failures | PASS | malformed Host response, `concludeTurn` throw, and result serialization failure all return audited `control=user` errors with no rollback and no `concludesTurn` |
| AB-7 approval single-flight | PASS | concurrent same-origin opens invoke the approval channel once; only the owner sends the single-use token; rejection gives Host open count 0 |
| AB-8 reveal | PASS | successful open calls `Host.reveal`; rejected navigation does not |
| AB-9 identity/turn invalidation | PASS | six-field snapshot binding; cross-Session replay rejected before Host; preflighted old-turn plan and late old-turn snapshot cannot execute/repopulate state |
| Production Tools export | PASS | imported `dist/index-final.js` and exercised malformed-takeover audit behavior |

Final SHA-256:

```text
16145690f7e46f278a6de74c8070af6047d7b77806753b9e5710b298a01ec448  packages/tools/dist/index-final.js
```

## 2026-12-08 proactive-tool verification (0.1.11)

| Check | Result | Evidence |
|---|---|---|
| User-requested URL approval bypass | PASS | current-turn user message with explicit URL + navigation/task intent calls `Host.navigateUser`; DSH approval calls = 0; result `approval=user-requested` |
| Host contract proxy | PASS | `createHostContract` forwards `navigateUser(agent,url,signal)`; plugin contract regression covers the method |
| Pasted third-party content negative control | PASS | URL in pasted article without navigation intent still takes the normal approval path |
| Existing one-shot approval | PASS | non-user-requested origin still asks once and sends a single-use proof |
| Deferred advanced tools | PASS (safe default) | 9 tools registered and immediately callable; `deferAdvancedTools=false` by default. Negative live probe showed the existing prefix-guard dispatcher rejects newly deferred tools, so shipping deferral would break advanced actions. |
| Snapshot + screenshot one-call observation | PASS | `includeScreenshot=true` returns AX/DOM snapshot plus image attachment; Host snapshot/screenshot each called once |
| Tools regression | PASS | 31/31 |
| Client regression | PASS | 21/21 |
| Host regression | PASS | 79/79 |
| Static check | PASS | `npm run check` exit 0 |

The proactive guidance now covers web research, visual verification, and page inspection, not only explicit “open the browser” requests. Tool descriptions state what/when/returns/errors. Advanced tools stay immediately callable because the existing frozen-tool dispatcher cannot safely expose newly deferred tools; `deferred_tool_call` remains available for deployments with a compatible dispatcher.


