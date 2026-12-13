# P1 MV3 extension verification

Verified at: 2026-12-01 09:55:57 CST

## Scope

Only `packages/extension/**` was created or modified. No Git operation was performed.

## Implemented

- MV3 manifest with minimal permissions and no static `content_scripts`.
- Module service worker with native messaging, heartbeat, exponential reconnect, and crash detach.
- Dynamic ISOLATED-world content script with closed-shadow stop overlay, visible DOM snapshot, focus lock, selection capture, and stale-instance destruction.
- Side panel for connection status, shared tabs, share/capture/stop controls, and prompt submission.
- Exact HTTP(S) origin policy, deny precedence, redirect-hop checks, tab lease/fence validation, and one-time policy-grant consumption.
- CDP attach/detach with an internal method allowlist; raw CDP and arbitrary JavaScript remain denied.
- Visible DOM + ARIA snapshot with credential redaction and node/character budgets.
- Click, type, scroll, and screenshot actions; screenshots are spooled through native-host `assets.begin/chunk/finish`.
- Default denial of raw CDP, arbitrary JS, upload, download, full tab enumeration, and asset export.

## Commands and fresh results

### Contracts sync

```bash
npm run sync:contracts
```

Result: `synced 9 browser contract modules from packages/contracts/dist`.

The vendored files are generated from the browser-safe contracts entry and are checked byte-for-byte by the test suite.

### Syntax, manifest, and tests

```bash
npm run verify
```

Fresh result:

```text
node --check: 31 files OK
manifest/security invariants: OK
tests 41
pass 41
fail 0
```

Coverage includes origin normalization and exact matching, deny precedence, redirect chains, lease fence/expiry/state transitions, snapshot credential redaction and budgets, strict envelopes, approval action hashes and replay protection, contracts response shapes, raw-CDP denial, heartbeat timeout/backoff, manifest permissions, vendor consistency, and sample-ID/native-host-name exclusion.

### Module import smoke

```bash
node --input-type=module -e "await import('./src/native-client.js'); await import('./src/cdp-broker.js'); await import('./src/constants.js'); console.log('module import smoke: OK')"
```

Result: `module import smoke: OK`.

### Service-worker module graph link

A cycle-aware `vm.SourceTextModule` linker loaded the service worker and all relative imports without executing Chrome APIs.

Result: `service-worker link smoke: OK (21 modules)`.

## Security checks performed

- `manifest.content_scripts` is empty.
- `manifest.web_accessible_resources` is empty.
- Manifest does not request `tabs`, `cookies`, `history`, `bookmarks`, `downloads`, `tabGroups`, `management`, or `webNavigation`.
- Source scan found no `Runtime.evaluate`, `DOM.setFileInputFiles`, download-behavior APIs, cookie APIs, or full-tab enumeration calls.
- Source scan found no sample extension ID, sample native host name, or sample socket name. The only occurrences are negative assertions in the security test.
- Native host name is `dev.dsh.browserbridge`; no sample identity is reused.

## Not claimed

- This package verification did not launch a browser; the separate real Chromium E2E is documented in `tests/e2e/VERIFICATION.md`.
- Screenshot pixel comparison and DSH provider tool-pipeline integration with real Chromium remain outside this package verification.
- Cross-origin OOPIF attachment is intentionally outside this P1 implementation; only the authorized main frame is injected and controlled.
