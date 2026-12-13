# Native host P1 verification

Verified at: `2026-12-04T04:49:08+08:00`

Environment:

- macOS `Darwin 27.2.0`, `arm64`
- `rustc 1.100.1 (20ddd0171 2026-11-25)`
- `cargo 1.100.1 (3acc79c0c 2026-11-05)`
- Working directory: `packages/native-host`

## Commands run

```bash
cargo fmt --all
cargo clippy --all-targets --offline -- -D warnings
cargo check --all-targets --offline
cargo test --offline
```

All four commands exited `0`.

## Results

- `cargo fmt --all`: completed; no diff remained.
- `cargo clippy --all-targets --offline -- -D warnings`: clean, no warnings.
- `cargo check --all-targets --offline`: clean.
- `cargo test --offline`:
  - 28 unit tests passed, 0 failed.
  - 14 CLI peer-authorization/wrapper tests passed, 0 failed.
  - 8 daemon integration tests passed, 0 failed.
  - 0 doc-test failures.

Total: **49 tests passed**.

## Covered evidence

- uint32 LE framing: fragmentation, coalescing, oversized-frame rejection, clean EOF vs truncated header/body, repeated `EAGAIN`/`EINTR` during a 512 KiB frame, and total frame-read timeout.
- Strict JSON: duplicate keys, invalid Unicode/surrogates, invalid numbers, round-trip losslessness.
- Crypto: SHA-256 known vectors, base64/base64url round trips, constant-time secret comparison.
- Peer identity: current executable/parent resolution; macOS `LOCAL_PEERCRED`, `LOCAL_PEERPID`, and `LOCAL_PEERTOKEN`; Linux `SO_PEERCRED` compile path.
- Native-client authorization: the default same-directory `dsh-browser-native-client` is admitted without a test bypass; a different copied client binary is rejected with `PEER_UNAUTHORIZED`; `--native-client-path` authorizes the selected file; a matching `--native-client-sha256` pin is accepted and a mismatched pin prevents daemon startup.
- Negative control: restoring the old `same_file(peer_exe, current_exe)` comparison makes `default_native_client_path_authorizes_real_client` fail with `PEER_UNAUTHORIZED`; restoring the fix makes it pass again.
- Socket/capability permissions: runtime dir `0700`, socket `0600`, capability file `0600`.
- Authentication: wrong Chromium capability and wrong DSH bootstrap secret are rejected.
- Test-only peer bypass: default CLI rejects an unverified Chromium peer; `--allow-unverified-test-peers` and `DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS=1` each allow the same test peer while capability authentication remains required.
- Native-client bypass: default rejects a non-browser parent; flag/env skip only `verify_browser_parent`; a non-private capability file still fails with `AUTH_FAILED`.
- Wrapper regression: a shell wrapper using `exec` into the native client completes Chromium hello with capability injection and test bypass enabled.
- Deadline compatibility: host-initiated `policy.get` omits the optional `deadlineMs` while retaining a local 2-second timeout; methods that do not require `deadlineMs` also omit it on the extension leg.
- E2E diagnostics: `DSH_BROWSER_DEBUG_E2E=1` logs frame method/id, parse/validation outcomes, daemon asset processing, response writes, stdout writes/flushes, and disconnect reasons without logging tokens or frame bodies.
- Handshake/heartbeat: welcome payload and empty `system.ping`/`system.pong` contract payloads.
- Dynamic policy version: host refreshes `policy.get` before DSH welcome, grants, claims, and lease-bound commands; `policy.changed` advances the host version; stale leases fail with `POLICY_VERSION_MISMATCH`; new welcome/grant/lease use version 2 after simulated extension revocation.
- `policy.grantOnce`: validates and forwards the final `ApprovalGrant` shape (identity, origin, capabilities, action hash, nonce, TTL, policyVersion); the extension remains the authority that converts it to an `OriginGrant` and returns `{grantId, consumed}`.
- Router/forwarding: canonical `tabs.act` and `tabs.snapshot` requests are normalized and forwarded; credential node values/attributes are redacted again at the host boundary.
- Approval authority: valid single-use approval is consumed; replay is rejected with `APPROVAL_REPLAYED`; consumption is journaled to a private file.
- Deadline/cancellation: expired pending call returns `TIMEOUT`; explicit cancel returns `CANCELLED` without replay. The integration test accepts either response arrival order because the worker cancellation and the cancel acknowledgement are concurrent.
- Default deny: `cdp.send` returns `CDP_DENIED`.
- Asset spool: private permissions, SHA-256, MIME mismatch rejection, non-contiguous chunk rejection, TTL cleanup, and `assets.finish` returns `{asset: AssetRef}`.

## Intentionally not claimed

This package verification does not include code signing/notarization, Windows named-pipe behavior, or screen capture. The separate real Chromium extension E2E is documented in `tests/e2e/VERIFICATION.md`.
