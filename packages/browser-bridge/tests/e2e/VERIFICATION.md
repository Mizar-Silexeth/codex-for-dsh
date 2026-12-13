# Real Chromium E2E Verification

Date: 2026-12-04 (updated)

## Result

**PASS** — real DSH provider toolchain against real native host, real MV3 extension, and isolated headless Chromium, with no heartbeat transport shim.

## Native client authorization closure — 2026-12-04

The direct real-Chromium E2E now runs without `--allow-unverified-test-peers` and without `DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS=1`.

Observed evidence:

- `npm run test:e2e`: **PASS**. The daemon admitted the default same-directory `dsh-browser-native-client`; Chromium's real parent process was accepted after adding the official `Google Chrome for Testing` executable name to the existing browser allowlist.
- Flow: status/tabs/claim/navigate/snapshot/click/type/screenshot/release all passed; Chromium sandbox remained enabled and the command line contained no `--no-sandbox`.
- Snapshot: 12 nodes.
- Screenshot: 17,148-byte JPEG; SHA-256 `96ef7f5ba503541a779b233f65adfd05b7c92a66dfb6a63577560116f0107d7b`.
- Native-host suite: 49 tests passed; `cargo fmt --all -- --check` and `cargo clippy --all-targets --offline -- -D warnings` passed.
- Negative control: restoring the old `same_file(peer_exe, current_exe)` comparison made the correct-client authorization test fail with `PEER_UNAUTHORIZED`; restoring the fix made it pass again. A different copied client binary is rejected.

## Chromium sandbox closure — 2026-12-03

The earlier E2E explicitly passed `--no-sandbox`, so it did not prove Chromium sandbox startup. Running the same Playwright launch with `chromiumSandbox: true` under the workspace-write tool sandbox reproduces:

```text
sandbox initialization failed: Operation not permitted
Failed to initialize sandbox.
Received signal 11 SEGV_ACCERR
```

The E2E now:

1. removes `--no-sandbox`;
2. sets `chromiumSandbox: true`;
3. reads the real browser command line through CDP and rejects `--no-sandbox` / `--disable-setuid-sandbox`;
4. runs through `tests/e2e/independent-process.mjs`, which uses a temporary LaunchServices helper to start the test process outside the Host Seatbelt parent chain while leaving Chromium's own sandbox enabled.

Observed results:

| Command | Result |
|---|---|
| `npm run test:e2e` | PASS (2026-12-04): default native client admitted with no test-peer bypass; 12 snapshot nodes; 17,148-byte JPEG; SHA-256 `96ef7f5ba503541a779b233f65adfd05b7c92a66dfb6a63577560116f0107d7b`; sandbox enabled; no `--no-sandbox`. |
| Provider E2E through independent-process wrapper | PASS: 13 snapshot nodes; 141,041-byte PNG; SHA-256 `e5b74c79d5e7efe2ad8d95f4917079b124651edc67fb6639fd743d41fcc336d0`; release leaves tab open and zero leases. |
| `npm run test:e2e:negative-control` | PASS: direct sandboxed launch fails with the expected sandbox error; independent sandboxed launch passes with a clean command line; deliberately unsandboxed launch is rejected by the guard. |
| `npm run test:e2e:bundle` | PASS: isolated DSH profile install, provider boot, native-manifest admission, and the same sandboxed Chromium full chain. |

No production profile was touched and DSH was not restarted.

## Commands

From `packages/provider`:

```bash
DSH_BROWSER_E2E_NO_HEARTBEAT_SHIM=1 \
NODE_OPTIONS='--import=tsx/esm' \
node ../../tests/e2e/independent-process.mjs tests/real-chromium.e2e.mjs
```

From the Browser Bridge root:

```bash
npm run test:e2e
npm run test:e2e:negative-control
npm run test:e2e:bundle
```

From `packages/native-host`:

```bash
cargo test
cargo fmt --check
cargo clippy --all-targets -- -D warnings
```

## Verified flow

1. Extension service worker starts and completes native handshake.
2. User shares the active test tab.
3. DSH provider authenticates with the daemon bootstrap secret.
4. `browser_status` and `browser_tabs_list` return the shared tab.
5. `browser_tab_claim` consumes a one-shot approval and creates a fenced lease.
6. `browser_navigate` changes the page and raises the fence.
7. `browser_snapshot` returns DOM + AX nodes.
8. `browser_click` changes the real page state.
9. `browser_type` writes real text into the page input.
10. `browser_screenshot` returns a 141,041-byte PNG; bytes and SHA-256 match the imported attachment.
11. `browser_tab_release` releases the lease without closing the user tab; active leases return to zero.

## Heartbeat and large-frame regressions

- Provider runs with `heartbeatIntervalMs: 50` and `heartbeatTimeoutMs: 200`.
- Native host `system.ping` notifications are answered with `system.pong`.
- Ping/pong notifications and successful ping/pong responses refresh `lastPongAt`.
- No transport shim is present.
- Native host `write_frame` survives partial writes, `WouldBlock`, and `Interrupted` with a 30-second total deadline.
- The 141 KB screenshot exercises the large-frame path that previously failed with `Resource temporarily unavailable`.

## Test-only relaxations

The direct `npm run test:e2e` run uses no native host/client peer bypass. Its only relaxation is a temporary extension copy that removes the sidepanel `sender.tab` check because automation opens the sidepanel as a tab.

The provider/bundle fixture in `packages/provider/tests/real-chromium.e2e.mjs` now uses the real native-client path/SHA-256 authorization in local-only-trust mode. The 2026-12-04 installed-bundle rerun reports `unverifiedPeerBypass:false`.

Capability/bootstrap authentication, origin policy, approval, lease/fence, payload validation, and production source files remain unchanged.

## Installed bundle E2E

Date: 2026-12-03

Command from the Browser Bridge root:

```bash
npm run test:e2e:bundle
```

Result: **PASS**.

The installed-bundle E2E additionally verifies:

1. A temporary DSH home and custom SDK profile are created; the production profile is untouched.
2. `dsh plugin --profile browser-bridge-e2e add --offline --ignore-scripts ./bundle` installs and selects `dsh-browser-bridge-bundle`.
3. The bundle patch inserts only the disabled provider; the isolated test overlay separately provides the `browserUse` registry and enables the provider.
4. A boot probe observes `browserUse.providerName === 'dsh-browser-extension'` and all ten `browser_*` tools.
5. Temporary native host/client binaries are ad-hoc signed.
6. Native messaging manifests are installed through `--local-only-trust` admission for Chrome and Chromium; the already-admitted bytes are copied to Playwright's Chrome-for-Testing and profile-local lookup paths.
7. The bundled provider runs the real Chromium flow: status, shared-tab list, one-shot approval, claim, navigate, snapshot, click, type, 141,041-byte screenshot, and release.
8. External DNS is blocked, the browser is headless, and the heartbeat has no transport shim.

The E2E prints the isolated profile path, installed provider module, boot evidence, native manifest mode, Chromium version, extension id, lease/snapshot/asset identifiers, and remaining production gates. Temporary DSH and browser state is removed afterward.

The 2026-12-04 installed-bundle rerun is PASS with `unverifiedPeerBypass:false`, Chromium sandbox enabled, no `--no-sandbox`, and the 141,041-byte screenshot path intact.

## Remaining gates

- macOS native host signing/notarization.
- Windows named-pipe transport.
- Multi-browser runtime behavior beyond this isolated Chromium.
- Production activation in the shared DSH profile.
