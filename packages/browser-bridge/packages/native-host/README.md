# DSH Browser native host

P1 clean-room Rust daemon and Chromium native-messaging client for `dsh.browser/1`.

## Binaries

- `dsh-browser-host daemon --runtime-dir DIR`
  - Creates `DIR` as `0700`, `DIR/host.sock` as `0600`, and `DIR/daemon.json` as `0600`.
  - `daemon.json` contains the absolute socket path, daemon/parent PIDs, a DSH bootstrap secret, and a Chromium capability token. It is the only secret hand-off file; secrets are never printed or accepted in argv.
  - Default runtime directory: `~/.dsh/browser-extension`.
  - Chromium peers must run the exact `dsh-browser-native-client` binary beside the host executable. Override with `--native-client-path PATH`; optionally pin its bytes with `--native-client-sha256 HEX` (a `sha256:` prefix is also accepted). The host validates the configured file at startup and rechecks peer identity at hello.
  - `--allow-unverified-test-peers` or `DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS=1` is a test-only bypass for Chromium peer executable/parent checks. It defaults to false and must never be used by the production installer.
- `dsh-browser-native-client`
  - Launched by Chromium native messaging. It reads the owner-only capability file, verifies its parent is an allowed browser process, injects the capability/PID fields into the extension's first `system.hello`, and bridges framed stdio to the daemon socket.
  - The same test-only `--allow-unverified-test-peers` / `DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS=1` bypass skips only `verify_browser_parent`; capability-file/token checks remain mandatory.

## Protocol and security boundary

- uint32 little-endian length + UTF-8 JSON object; 8 MiB hard frame limit.
- Strict JSON parser rejects duplicate keys, invalid Unicode, trailing data, non-finite numbers, and integer overflow.
- Strict JSON-RPC envelopes reject unknown fields and mismatched connection identities.
- Unix peer UID/PID are checked on every accept. macOS also reads `LOCAL_PEERTOKEN`; Linux uses `SO_PEERCRED`.
- DSH connections must present the bootstrap secret and come from the daemon's recorded parent PID. Chromium connections must present the capability token, run the expected native client executable (same device/inode, plus an optional SHA-256 pin), and have an allowed browser parent.
- `system.hello` returns the welcome payload; `system.welcome`, `system.ping`/`system.pong`, and `system.goodbye` are supported. Heartbeat is 2 s with a 6 s timeout.
- Policy version is dynamic. The host refreshes `policy.get` before DSH welcome, grants, claims, and lease-bound commands, accepts monotonic `policy.changed` notifications, and rejects stale grant/lease/snapshot/action chains with `POLICY_VERSION_MISMATCH`.
- Requests have a bounded relative `deadlineMs`; pending calls fail with `TIMEOUT`, `CANCELLED`, or `CONNECTION_LOST`. Side-effecting calls are never automatically replayed.

## P1 method boundary

Forwarded to the extension:

- `browsers.list`, `tabs.list`, `tabs.claim`, `tabs.release`
- `tabs.navigate`, `tabs.snapshot`, `tabs.act`
- compatibility aliases `tabs.click`, `tabs.type`, `tabs.scroll`
- `tabs.screenshot`, `policy.get`, `policy.grantOnce`

The host normalizes the final contracts shapes at the boundary and redacts credential snapshot nodes again before returning them.

Default-denied methods include `cdp.send`, `cdp.readEvents`, arbitrary evaluation, full tab enumeration, upload, download, and asset export.

## Assets

Chromium may stage screenshot/PDF/text assets with `assets.begin` → `assets.chunk` → `assets.finish`. The spool uses `0700` directories, `0600` regular files, SHA-256, MIME sniffing, a 32 MiB limit, and a 15-minute TTL. DSH reads through `assets.read` or `assets.readChunk`; no local path is returned to the model.
