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

The 0.2.16 runtime implements the cross-module contract in [`docs/AB-020-CONTRACTS.md`](docs/AB-020-CONTRACTS.md), including per-Session windows/processes, the model-invocable skill, the per-Session egress proxy, the WebRTC/WebTransport script guard, firewall-driven ServiceWorker policy, and the per-Session gid + setgid launcher + pf process firewall. See [`docs/AB-020-ACCEPTANCE.md`](docs/AB-020-ACCEPTANCE.md) for the acceptance matrix.

## Use

Open a DSH Session and click **打开 Agent Browser**. Enter an HTTP(S) address, or ask the agent to use `agent_browser_open`. The model loads [`skills/agent-browser/SKILL.md`](skills/agent-browser/SKILL.md) and follows `status → open when needed → snapshot → action → fresh snapshot`. Temporary screenshots use `persist:false`; if `read_image` or `vision_describe` is available the agent reads the path before `expiresAt`. If the reader is absent or returns unavailable/service-not-ready, the agent does not retry it or substitute `screen_ocr`/`terminal`/`read_page`; it uses `persist:true` only when visual inspection is essential, disclosing the durable attachment. Direct canvas input hands control to the user; **恢复 Agent 控制** returns control to the agent. Takeover ends the agent turn and invalidates snapshots and origin approvals, so continuation begins with `agent_browser_status` and a fresh snapshot.

## Live frames (0.2.13)

Before a click, the target is scrolled into view and its center is measured again, so an offscreen element is not clicked at a stale position (pinned by `packages/host/test/contract-020.test.mjs`). Timeout timers on in-flight CDP commands and on navigation waits stay **ref’d**: an unref’d timer is that call’s only resolution source, so an otherwise idle process could drain the event loop and exit — or hang — before a timeout is honestly reported. Every cleanup pass consults **one** process-identity authority (an injected inspector is not silently swapped for the ambient `/bin/ps` when escalating SIGTERM → SIGKILL).

`agent_browser_screenshot({livePreview:true})` returns the current screencast frame. The Host starts the stream on demand, waits up to `liveFrameWaitMs` (default 250 ms), and fails with `NO_LIVE_SCREENCAST_FRAME` if no fresh frame arrives; it never substitutes a static capture. Check `agent_browser_status` → `capabilities.livePreview` for `{available, reason, frameAgeMs}` before requesting it. Ordinary screenshots remain fresh static captures.

Concurrent navigation waits now settle independently: a terminal event is attributed to `target`, `other`, or `unknown`; an event from another navigation leaves that wait pending for its own timeout instead of resolving it early. Before a click, the target is scrolled into view and its center is measured again, so an offscreen element is not clicked at a stale position. Hit-testing for overlay coverage is a separate, not-yet-shipped hardening option; this release does not add it to the CDP allowlist.

## Page-sweep reduction, snapshot cost and difference lines (0.2.16)

A snapshot is both the model’s picture of the page *and* its set of action handles, so the Host now cleans the accessibility tree before it asks for geometry — the same gate shapes as the upstream in-app browser, adapted to CDP, and never applied where the studied predicate is still unproved. Four stages run, in the order the declared pipeline states them: nameless disabled leaves get pruned, single-item groups get replaced by their only child, redundant same-role levels get flattened, adjacent text-only siblings get merged into one line. The other five stages of the nine-stage sweep (title association, selectable-ancestor promotion, non-descriptive pruning, repetitive static text, links to markdown) are declared-but-inert in `packages/host/src/sweep.js`, each with the specific missing piece of evidence written next to it, and `reduction.runOrder` reports what actually ran.

**Three tightening rules, added after an independent review of an earlier draft of this port.** Each one *gives back* part of the saving, because the thing it protects is worth more than the tokens:

- **A flattened child must be as nameless as its parent.** Rule 5 used to compare only the parent, so `<ul aria-label="Cart items"><ul>…</ul></table>` collapsed and the label vanished from the picture; a focusable child collapsed too, taking its action handle with it. Now every merged child is re-checked for descriptiveness, interactivity, focus and focusability, and any hit leaves that branch alone.
- **A link is never in the delete set.** Rule 3 prunes “disabled + nameless + leaf”, but `<a>` has no native `disabled`: an `aria-disabled` link is advisory and **still clickable in the Web**. Links are excluded at marking time, and anything carrying `aria-disabled` without a native `disabled` is rescued once DOM attributes arrive. A real `<button disabled>` is still pruned — the tightening is not a blanket exemption.
- **Merging is all-or-nothing per run, and “unknown” counts as hidden.** Real Chromium reports a StaticText’s `#text` node with `attributes: null`, so its visibility cannot be established from the DOM. Such a member is not merged, the whole run stays un-merged, the member returns to the linear per-node filter, and the decision is counted in `reduction.unmergedTextRuns` instead of silently shrinking the page. Consequence, stated plainly: on real pages rule 8 now rarely merges at all.

Three read-only blocks make the cost visible instead of inferred: `truncation` (which ceiling was reached, and where the dropped nodes went), `reduction` (whether the sweep ran, why not, per-stage counts, `runOrder`), and `difference` (what changed since the previous snapshot of the same attachment: lines, `added`/`removed`/`updated`, `budget`, `baseSnapshotId`). An empty diff is a valid answer (`available:true, reason:'unchanged'`); a diff too large to reconcile is **refused, not truncated** — the caller gets the full `nodes` again. Because ids are positional, a sibling reorder or a page scroll is `changed`, never `unchanged`: `unchanged` now guarantees same elements, same order, same geometry. `removed` entries carry a **readable identity** (role + name + geometry as seen in `baseSnapshotId`), never a live handle; `added`/`updated` carry ids valid in **this** snapshot only.

**Turning it all off really means off.** `snapshotReduction:false` **and** `differenceLines:false` together emit none of the three blocks and reproduce the pre-sweep capture byte for byte (measured: nodes array 10,693 B vs 10,693 B, CDP round trips 167 vs 167, three keys absent). Switching off only one keeps that one’s accounting alive, which is why a half-off capture is *not* the old shape. `truncated` itself always stays — it predates this feature.

Measured by `node scripts/measure-snapshot-sweep.mjs` on a synthetic-but-realistic page in headless Chromium (130 AX nodes; raw output in `docs/evidence-swift-sweep-measure.json`): nodes **81 → 53 (−35 %)**, per-snapshot JSON **11,737 → 8,524 B (−27 %)**, CDP round trips **167 → 111 (−33 %)**, visible text characters **242 → 242 (0)**. The three blocks cost **805 B** per snapshot. Numbers are lower than the first draft advertised (−44 % / −36 %), and deliberately so: the difference is exactly the part of the saving that an independent review showed to be over-deletion and an injection vector. See `docs/SWIFT-PORT-20261213.md` and `docs/SWIFT-FIX-20261214.md`.

**Experimental, off by default:** the byte-based gate and delta delivery. `differenceGate` decides the *judgement source*, `deltaDelivery` decides whether the Host may send a skeleton plus diff lines instead of the full node set — and `deltaDelivery` ships `false`. Replacing `nodes` with a delta presumes **cross-snapshot stable element identity**, which this project does not have yet (node ids are positional per snapshot; the request for stable ids is the frozen `a09` / `b01` / `b02` rods). Until that exists, a delivery-side delta would hand the model ids pointing at different elements: a correct-looking instruction acting on the wrong node. `differenceGate:'shadow'` exists to measure the byte gate against the shipped count gate without changing any verdict; switching the default is a separate, deliberate decision.

**Host/tools cross-version policy.** The snapshot contract is validated with `exactKeys`, so an **older tools build (13-key whitelist) against a newer host (16-key output) fails loudly** with `Unknown field: truncation` — by design. There is no runtime back-compat shim and there will not be one: silently ignoring unknown fields is how contract drift turns into invisible breakage. The pairing rule is therefore *same commit, both bundles*, enforced on both sides by the `exported-artifact` rods asserting the **same** version floor.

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
- `snapshotReduction` (default `true`): the accessibility sweep. `false` = linear pre-0.2.16 filtering.
- `differenceLines` (default `true`): whether a snapshot reports its diff against the previous one; `false` yields `difference.reason:'disabled'` rather than pretending there was no baseline. Both `snapshotReduction:false` **and** `differenceLines:false` remove the three blocks entirely.
- `differenceLineBudget` (default `32`, range `[1, 200]`): how many changed entries a diff may carry before the Host refuses to send a fragment and sends the full snapshot instead. **This is a DSH-side engineering value**: the upstream threshold is still an open question and is deliberately not copied as a number.
- `differenceGate` (`count` | `byte` | `shadow`, default `count`): the source of the diff verdict. `byte` requires saving at least `differenceFloorBytes` **and** keeping the delta under `differenceRatioNumerator/Denominator` of the full render; `shadow` records both ledgers while leaving every verdict on `count`.
- `differenceFloorBytes` (default `1000`), `differenceRatioNumerator` (default `7`), `differenceRatioDenominator` (default `10`): the byte gate’s two legs. These come from this project’s own measurement ledger (`source:'internal-ledger'`), not from the reference product — the reference side never published a threshold, and labeling borrowed constants as reference-calibrated would be an unsupportable claim.
- `deltaDelivery` (default `false`): experimental. When enabled the Host may answer with a skeleton plus `difference` lines instead of the full node set. It stays off because a delta requires cross-snapshot stable element ids, which do not exist here yet; `difference` remains advisory.
- `approvalTtlMs`, `snapshotTtlMs`, `requestTimeoutMs`, `maxScreenshotBytes`: existing bounded lifetime and size controls.

## Network egress boundary

With `egressProxy: true`, each Session launches a localhost HTTP/CONNECT proxy and Chromium is forced through it. HTTP(S) and WebSocket requests are checked against blocked/private/DSH origin policy and DNS-pinned before the upstream connection; real Chromium tests prove a private WebSocket is blocked before the server sees a connection. This is not a TLS MITM proxy. `blockWebRtcScripts` (default `true`) installs a pre-document/worker guard for `RTCPeerConnection`, `webkitRTCPeerConnection`, and `WebTransport`; real STUN testing produced 0 packets with the guard and 3 in the disabled control. `serviceWorkerPolicy='auto'` allows ServiceWorkers when the process firewall is enforced and blocks them otherwise. Status reports `webrtcPolicy='script-blocked'` and the actual `firewallPolicy`/`serviceWorkerPolicy`. These are layered ordinary-web-content boundaries; the process firewall is the hard network boundary.

## Skill and evals

The canonical skill is [`skills/agent-browser/SKILL.md`](skills/agent-browser/SKILL.md); [`docs/SKILL.md`](docs/SKILL.md) is the human-facing index. Routing and behavior evals live under [`skills/agent-browser/evals/`](skills/agent-browser/evals/). Run the deterministic routing check from the repository root:

```bash
skill-eval --root skills --cases skills/agent-browser/evals/cases.json
```

See [`packages/host/VERIFICATION.md`](packages/host/VERIFICATION.md), [`packages/client/VERIFICATION.md`](packages/client/VERIFICATION.md), and [`packages/tools/VERIFICATION.md`](packages/tools/VERIFICATION.md) for evidence and remaining limits.
