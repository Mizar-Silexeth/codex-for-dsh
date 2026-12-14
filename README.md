# codex-for-dsh

Codex-grade browser and computer-use capabilities for [DeepSeek Harness](https://www.npmjs.com/package/deepseek-harness) (DSH): a real in-app browser in the sidebar, a Codex-style computer-use facade, and a clean-room bridge to your own logged-in Chrome — **three opt-in DSH bundles, one monorepo, zero OpenAI code**.

[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.2.2-informational)](https://www.npmjs.com/package/deepseek-harness)

| Agent Browser — agent and user share one real page | Browser Bridge — the console you drive yourself |
|---|---|
| ![agent browser](docs/assets/preview-agent-browser.png) | ![browser bridge console](docs/assets/preview-browser-bridge.png) |

*Real captures. Left: the Agent Browser surface in its detached presentation, rendering a local test page out of a dedicated profile — the input box holds what the agent typed, and the frame shows it. Right: the Browser Bridge side panel at its real 520 px width in the offline state (leases 0, shared 0, policy v1), rendered from the shipped MV3 assets; the board is empty by design — nothing is shared until you press **分享当前标签**. Computer Use has no panel to photograph, so that slot stays empty rather than padded: its contract is the tool output documented in `packages/computer-use/README.md`.*

> **What this is not.** No ChatGPT/Codex binaries, no bundled Chromium repackaging, no telemetry, no remote code. The behavior and safety semantics were informed by a source-level study of how Codex's in-app browser works; **every line of code here is self-written and contains no proprietary source** (see [Method & provenance](#method--provenance)).

## What you get

### 1 · Agent Browser — `packages/agent-browser`
The headline piece: a dedicated, non-focus-stealing **real Chromium page rendered inside DSH's right sidebar**. Agent and user operate the *same* page; control transfers are explicit and revocable.

- 9 agent tools: `agent_browser_open / status / snapshot / click / type / scroll / press / screenshot / request_takeover`
- Real rendering via CDP **pipe** (no TCP debug port, no OS window, no iframe hacks — sites that forbid framing still work)
- On-demand live frames (`agent_browser_screenshot({livePreview:true})`) with explicit no-frame failure, independent navigation-wait settlement, and offscreen-click scrolling
- Six-field snapshot identity (`snapshotId/sessionId/targetId/generation/revision/fence`) — any staleness fails closed instead of clicking the wrong element
- Codex-parity behaviors: handoff reasons, pre-click offscreen scrolling, buttons-bitmap input, snapshot credential redaction, 501-row truncation defense
- Security layers: exact-origin approvals, private-network block + DNS pinning, per-Session egress proxy, WebRTC script guard, ServiceWorker policy, and a root-managed per-Session process firewall that is **on by default** (`firewallMode: required`; gid + setgid launcher + pf anchor — see the configuration note below for the no-root `best-effort` mode)
- 578 unit/contract tests across this bundle (410 Host, 109 client, 59 tools), including firewall and setgid-launcher tests; `model-invocable skill` with routing evals

### 2 · Codex-style Computer Use — `packages/computer-use`
One call returns **AX state + screenshot + semantic diff + facade-local usage**, over the platform-native accessibility bridge; plus a lazy Playwright-MCP provider (idle reclamation, host-wide cap) and monotonic guards that deny unsafe browser escape hatches. PTC sessions only, consent-gated, nothing leaves your machine.

### 3 · Browser Bridge — `packages/browser-bridge`
Clean-room MV3 extension + Rust native host + DSH provider: **share a real tab of your own logged-in browser** with an agent under strict policy — session-scoped tab leases, one-shot approvals, heartbeat/reconnect, crash detach. Raw CDP, arbitrary JS, uploads/downloads and full tab enumeration are hard-off by default.

## What's new in 0.2.17

- **Snapshot ids address elements, not slots** — a node keeps its id across snapshots of the same document, so inserting a node no longer renumbers everything after it and a `difference.removed` line can finally name the thing it removed. Identity is scoped to (attachment, target, document): a reload or navigation opens a new namespace, numbers are never reused, and if the id table has to restart that tick ships the full snapshot instead of a diff. The handle format is unchanged and CDP's internal backend node id stays unexposed. `stableNodeIds:false` returns to positional ids verbatim. Measured cost: about 20 B per snapshot; the advertised sweep saving moved −3,213 B → −3,211 B. See `packages/agent-browser/docs/SYNC-ID-20261214.md`.
- **A failed macOS launch now says why** — the sandbox helper's stage log is snapshotted *before* its runtime directory is cleaned, and attached at all five transport-death exits, so the intermittent `CDP pipe closed` with `details: {}` reports what the helper actually logged. Diagnostics only: the underlying cause is still open, and the Linux `stderrTail` path is unchanged. See `packages/agent-browser/docs/AB7-PORT-20261214.md`.
- **Origin shadow accounting (off by default)** — `originShadowRecord:true` records, per action, that the page had moved to an unapproved origin, without blocking anything. It exists so the enforcement question can be settled with a week of real counts instead of an argument; the record is a 9-key whitelist carrying no URL path, page text or model input. See `packages/agent-browser/docs/ORIGIN-C-20261214.md`.
- **Delta delivery still ships closed** — the identity prerequisite above removes the *correctness* objection, not the economics question: how much a skeleton-plus-diff actually saves on real DSH pages is still unmeasured, so `deltaDelivery:false` and `differenceGate:'count'` are unchanged.

## What's new in 0.2.16

- **Page-sweep reduction** — the accessibility tree is now cleaned before geometry is fetched (four proved stages of the studied nine-stage sweep: disabled-leaf pruning, single-child group collapse, same-role flattening, adjacent text merge). Measured on a real Chromium page: nodes −35%, snapshot JSON −27%, CDP round trips −33%, zero visible characters lost. The five stages whose studied predicate is not yet proved ship inert, each annotated with the exact missing evidence, and `reduction.runOrder` reports what actually ran.
- **Independent-review tightenings** — flattening re-checks every child (a labelled group is never collapsed into a nameless blob); links are never in the delete set (`aria-disabled` is advisory on the Web, unlike native `disabled`); text merging is all-or-nothing per run and an unverifiable member counts as hidden (closing a hidden-text injection vector). These rules give back part of the saving; the invariants are worth more than the tokens.
- **Snapshot cost is now visible, not inferred** — three read-only blocks: `truncation` (which ceiling hit, where dropped nodes went), `reduction` (per-stage counts, run order), `difference` (added/removed/updated lines against the same attachment's previous snapshot, with readable identity on removals). A too-large diff is refused, not truncated; `unchanged` now guarantees same elements, same order, same geometry.
- **Kill switches that mean it** — `snapshotReduction:false` plus `differenceLines:false` emits none of the new blocks and reproduces the pre-sweep capture byte for byte (measured, not asserted).
- **Delta delivery ships off by default** — the byte gate and skeleton-delta path exist, are shadow-measurable, and stay closed until cross-snapshot stable element identity lands: sending a delta with positional ids would point the model at the wrong element.
- **Lifecycle determinism and launch forensics** — process-identity test fixtures can no longer name a pid they did not create (this removed a kernel-dependent flake that could also signal foreign process groups), helper termination asks one identity authority per cleanup, and a failed launch now carries the helper's own stage log instead of `details: {}`.

Overlay hit-testing remains **not** claimed: detecting an element covering the target requires a separate CDP capability and remains a tracked hardening item.

## Quick start

**From source (works today — no published Release required):**

```bash
# 1. Build a bundle tarball from this checkout (Node >= 20; the Agent Browser
#    Host needs >= 24.9, matching a real DSH install).
git clone https://github.com/Mizar-Silexeth/codex-for-dsh && cd codex-for-dsh
npm install --ignore-scripts && npm run build
npm pack --workspace codex-for-dsh-agent-browser   # -> codex-for-dsh-agent-browser-<ver>.tgz
# (repeat for dsh-codex-computer-use / dsh-browser-bridge-bundle as needed)

# 2. Install whichever capability you want (opt-in, default off) into an
#    already-running DSH profile:
dsh plugin --profile web add ./codex-for-dsh-agent-browser-<ver>.tgz
```

**From a Release** ([v0.2.17](https://github.com/Mizar-Silexeth/codex-for-dsh/releases/tag/v0.2.17) contains the three tarballs + `SHA256SUMS.txt`):

```bash
# download the .tgz files from the latest Release, verify, then:
shasum -a 256 -c SHA256SUMS.txt
dsh plugin --profile web add ./codex-for-dsh-agent-browser-<ver>.tgz
dsh plugin --profile web add ./dsh-codex-computer-use-<ver>.tgz
dsh plugin --profile web add ./dsh-browser-bridge-bundle-<ver>.tgz
```

No pnpm, no rebuild of DSH required. Enable/disable per profile in **Plugins**; each bundle ships its own `cordis.patch.yml` and registers nothing until enabled.

- **Agent Browser 0.2.16** keeps the 0.2.13 capabilities (on-demand live screencast frames through `agent_browser_screenshot({livePreview:true})`, independently settling navigation waits, offscreen targets scrolled into view before their center is measured) and adds the page-sweep reduction with its cost-visibility blocks described in *What's new*.
- **Agent Browser** needs a Chromium/Edge binary (auto-detected; override with `chromiumPath`). The default `firewallMode: required` is the strongest setting and needs the root-managed per-Session firewall — run `packages/agent-browser/scripts/install-firewall.sh` once (sudo) to install it (see [`packages/agent-browser/docs/firewall-install.md`](packages/agent-browser/docs/firewall-install.md)). On a host without that root setup, set `config: firewallMode: best-effort` to run the sidebar browser without root (it keeps every non-kernel layer — origin approvals, private-network block, egress proxy, WebRTC/ServiceWorker guards — and just reports `firewallPolicy='UNVER'` instead of `enforced`).
- **Computer Use** needs macOS Accessibility + Screen Recording grants for the helper (guided on first use).
- **Browser Bridge** needs the extension + native host installed (`installer/`, docs in `packages/browser-bridge/README.md`).

## Configuration highlights

Every default is fail-closed; the full reference lives in each package's README. The knobs that matter most:

| Bundle | Key | Default | Effect |
|---|---|---|---|
| agent-browser | `navigationPolicy` | `policy` | session approval policy decides per-origin prompts (`ask-always` to prompt every origin) |
| agent-browser | `firewallMode` | `required` | default = strongest: refuses to launch without the root firewall (see [`packages/agent-browser/docs/firewall-install.md`](packages/agent-browser/docs/firewall-install.md)); choose `best-effort` on a no-root host (runs without sudo, reports `firewallPolicy='UNVER'`), or `off` to disable the process firewall entirely |
| agent-browser | `blockPrivateNetwork` / `egressProxy` | `true` / `true` | loopback/private/link-local blocked; all page egress through a per-Session proxy with DNS pinning |
| agent-browser | `approvalLifetime` | `session` | origin approvals auto-invalidate on takeover, navigation, crash |
| computer-use | (guard) | always on | `browser_run_code_unsafe` / `browser_file_upload` denied, no config re-enables them |
| browser-bridge | raw CDP / uploads / downloads / tab-group enumeration | hard-off | not exposed as config at all |

## Method & provenance

The UI behavior, tool contract, and safety model of the sidebar browser were **reverse-studied** from Codex's packaged web bundles at the interface level: protocol shapes, lifecycle states, input semantics, snapshot pipelines. That study produced judgments, test oracles, and documentation — never code. No byte of any third-party bundle is present in this repository or in its git history; what the study left behind here is a set of conclusions, restated as our own specifications.

What lives **in** this repository:

- **Behavior specifications** — prose stating properties *we* require of *our* code, with the tests that check them (`packages/agent-browser/docs/CODEX_IAB_PARITY.md` is written that way).
- **Self-verifiable evidence** — unit/contract tests, `npm run check` artifact checks, and isolation-environment acceptance reports that any reader can reproduce locally.

What lives **outside** it, deliberately: the study's evidence chain — sample identifiers, per-line anchors into third-party bundles, reconstruction intermediates. No document here cites a third-party filename, line number, or minified identifier; you will not find that mapping in this repo, because we do not publish it. That separation is the reason "no proprietary source" is a checkable claim rather than a slogan: everything needed to *use* and *verify* the product is in-repo, and everything that only documents *how a competitor's internals look* is not.

Attributions: `ax-diff` adapts an MIT-licensed internal component (see `packages/computer-use/THIRD_PARTY_NOTICES.md`); `@playwright/mcp` is used as an external dependency with a documented `--no-sandbox` host workaround.

## Privacy

Zero telemetry, zero background traffic. Screenshots are temporary session assets by default (`persist: false`); URLs are redacted of query/fragment in agent-visible snapshots unless explicitly requested; credential-bearing fields are scrubbed from snapshots by pattern + value scan; the browser profile is dedicated and never reads yours.

## Development

```bash
git clone https://github.com/Mizar-Silexeth/codex-for-dsh && cd codex-for-dsh
npm install            # workspaces link the three bundles and fetch DSH peers from npmjs
npm run build          # tools tsc + esbuild bundles for Host and tools artifacts
npm test               # 723 unit + contract tests (578 agent-browser, 29 computer-use, 116 browser-bridge); real-browser E2E runs when Chromium is present, otherwise prints an explicit skip reason
npm run check          # artifact + bundle metadata checks (run after build)
```

Requires **Node ≥ 24.9** for the Agent Browser Host (its `engines` field is the binding constraint) and ≥ 20 for the other two bundles. DSH host packages are declared as **peer dependencies**, so any compatible DSH install satisfies them and nothing pins a private registry — the published `@deepseek-ai/*` packages on npmjs are what `npm install` pulls.

Three suites only run when a real DSH host is present, and they **skip with a printed reason** instead of faking green:

| Suite | Needs | Behaviour without it |
|---|---|---|
| `packages/computer-use/tests/codex-cua-integration.test.mjs` | `DSH_INSTALL_DIR` pointing at a DSH install/checkout (`apps/cli/package.json`) | `skip: requires a DSH install…` |
| `packages/agent-browser/packages/client/tests/multi-session.e2e.test.mjs` | `DSH_CHECKOUT`/`DSH_AGENT_BROWSER_DSH_ROOT` (React 18 UMD ships inside DSH) + a Chromium-family browser | `skip: React 18 UMD bundles not found…` |
| `packages/browser-bridge` `npm run test:e2e*` | a DSH checkout (`DSH_ROOT`) plus the built Rust native host | prints `SKIP: …` and exits 0 |

## Repository layout

```
packages/
  agent-browser/     # sidebar In-App Browser (host + client + tools + skill)
                     #   docs/ → ARCHITECTURE, AB-020-CONTRACTS/ACCEPTANCE, firewall-install, research
  computer-use/      # Codex-style CUA facade + lazy playwright provider + guards (docs/)
  browser-bridge/    # MV3 extension + Rust native host + DSH provider + installer (docs/)
docs/                # README preview assets only (docs/assets/); per-bundle docs are in each package
```

## License

Apache-2.0 — see [LICENSE](LICENSE). Contributions are accepted under the same license (Apache-2.0 §5).
