# DSH Browser Bridge P1 Verification

Date: 2026-12-03 (updated)

## Result

P1 implementation passes all local unit/integration checks and the real isolated Chromium provider toolchain E2E. The provider now runs without a heartbeat shim at 50ms/200ms, and a 141KB screenshot verifies the native-host large-frame write path. Code signing/notarization and production activation remain separate gates.

| Surface | Command | Result |
|---|---|---|
| Contracts | `npm test` | 74/74 passed |
| Contracts typecheck | `npm run check` | exit 0 |
| Browser contracts | `npm run check:browser` | exit 0 |
| Browser contracts build | `npm run build:browser` | exit 0; no Node Buffer/node: imports |
| Provider | `npm test` | 14/14 passed |
| Provider typecheck | `npm run check` | exit 0 |
| Installer | `npm test` | 22/22 passed |
| Root suite | `npm test` | 110/110 passed |
| Root typecheck | `npm run check` | exit 0 |
| MV3 extension | `npm --prefix packages/extension run verify` | 41/41 passed; 31 files syntax-checked |
| Native host | `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` | 44/44 passed |
| Real provider Chromium E2E | `DSH_BROWSER_E2E_NO_HEARTBEAT_SHIM=1 NODE_OPTIONS='--import=tsx/esm' node ../../tests/e2e/independent-process.mjs tests/real-chromium.e2e.mjs` (from `packages/provider`) | PASS: sandbox enabled; no `--no-sandbox`; status/tabs/claim/navigate/snapshot/click/type/screenshot/release; 141,041-byte PNG; no transport shim |
| Chromium sandbox negative control | `npm run test:e2e:negative-control` | PASS: direct sandboxed launch fails as expected; independent sandboxed launch passes; unsandboxed launch is rejected |

## Delivered P1 capabilities

- Clean-room MV3 extension with minimal permissions and dynamic ISOLATED-world content script.
- Native messaging + owner-only Unix socket daemon with capability/bootstrap secret and peer authentication.
- DSH native `browserUse` provider with lazy SessionResources, exact-origin preflight, one-shot approval, tab lease/fence, heartbeat/reconnect, and attachment import.
- Tools: status, tabs list/claim/release, navigate, snapshot, click/type/scroll, screenshot.
- Default denial: raw CDP, arbitrary JavaScript, uploads, downloads, full tab enumeration, tab groups, asset export, telemetry.
- Installer with user-level per-browser manifests, signed-host admission, ownership-checked uninstall, atomic write/rollback, and dry-run/check modes.

## Evidence

- `packages/contracts/VERIFICATION.md`
- `packages/provider/VERIFICATION.md`
- `packages/extension/VERIFICATION.md`
- `packages/native-host/VERIFICATION.md`
- `installer/VERIFICATION.md`
- `tests/e2e/VERIFICATION.md`

## Not yet verified

- macOS code signing/notarization of the DSH native host.
- Windows named-pipe transport.
- Multi-browser runtime behavior beyond manifest/path tests.
- Production activation in the shared DSH profile.
