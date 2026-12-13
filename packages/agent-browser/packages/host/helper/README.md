# Sandbox Chromium helper

This directory contains the independent native helper and its tests. It does not modify or integrate the Host service yet.

## Architecture

- The Host creates a fresh `0700` runtime directory and a `0600` JSON config containing a random `launchId` and token. If `os.tmpdir()` would make the AF_UNIX socket path exceed macOS's `sockaddr_un` limit, the launcher falls back to the real `/tmp` directory (`/private/tmp`) and still uses `mkdtemp` plus the same owner/token/peer-PID checks.
- LaunchServices starts a per-launch `LSUIElement` app with `open -n -g`. The tiny app stub `exec`s the native Swift helper with the config path. The stub is used because this macOS build did not forward `open --args`, `--env`, or `--stdin` to the launched process in the DSH sandbox; the final helper PID is still the LaunchServices-launched process and remains outside the Host sandbox.
- The helper validates the config, runtime directory, profile path, executable, Host PID, and Chromium argv. It rejects `--no-sandbox`, `--disable-setuid-sandbox`, and `--remote-debugging-port`.
- The helper uses `posix_spawn` with two anonymous pipes. Chromium receives the request pipe on fd3 and the response pipe on fd4, plus `--headless=new --remote-debugging-pipe`. A minimal wrapper mode of the same native binary writes `spawn.json` before `execv`-ing Chromium, so a helper crash in the spawn-to-ready window still leaves a Host-readable PID/PGID recovery record. The wrapper accepts only `--chromium-wrapper --config <path> --helper-pid <pid>`, verifies the parent PID, and executes only the validated path/argv from the config.
- The Host connects to an owner-only AF_UNIX `SOCK_STREAM` socket. The startup handshake is newline-delimited JSON and validates protocol version, launch ID, token, Host PID, and `LOCAL_PEERPID`. After the handshake, the helper is a transparent bidirectional byte pump; it does not parse or reframe NUL-delimited CDP JSON.
- Ready, spawn, socket, config, and log files are `0600`; the runtime directory is `0700`. Ready records are fresh and bind the helper PID, Chromium PID/PGID, socket path, Host PID, launch ID, token, and Chromium path.
- Normal close, Host disconnect, Chromium crash, helper SIGTERM, handshake timeout, and accept timeout all clean up the child process group and remove helper-owned runtime files. If the helper is SIGKILLed, the Host-side launcher uses the validated ready PID/PGID to terminate the Chromium process group.

## Build

```bash
bash packages/host/helper/build.sh
node packages/host/helper/self-test.mjs
node --test packages/host/test/sandbox-launch.test.mjs
```

The build compiles `main.swift` for `arm64-apple-macos13.0`, creates `build/SandboxChromiumHelper.app`, ad-hoc signs it, validates the plist/signature, and prints the executable SHA-256. Rebuilds move the previous app into `build/quarantine/` instead of overwriting it silently. `npm run build` invokes this script automatically when the executable is missing (see `scripts/helper-app.mjs`); on non-macOS platforms it is a documented no-op because the LaunchServices helper cannot run there at all.

**Binary policy (audit #5):** the built `.app` is **not committed to git** — it is a reproducible artifact of `main.swift` + `build.sh`. The directory's `.gitignore` keeps it out of the repo; the `.npmignore` in the same directory re-includes it in the packed tarball so an installed bundle still runs `firewallMode: required`. The first GitHub Release additionally attaches the built `.app` (arm64) as a release asset with its SHA-256 in `SHA256SUMS.txt`.

**Arch:** arm64-only (`-target arm64-apple-macos13.0`). Intel Macs (x86_64) are not covered by the prebuilt helper; on x86_64 the build script would need to target `x86_64-apple-macos13.0`, or the repo would need a `lipo`-universal build step — both are open follow-ups, not shipped in this release. The `.app` is ad-hoc signed (`codesign -s -`); distribution signing/notarization is deliberately out of scope for a self-built local helper.

## Launcher API

`sandbox-launch.mjs` exports:

- `launchSandboxChromium(options)` — high-level launch returning `{ context, ready, socket, dispose, close }`.
- `createLaunch(options)`, `launchHelper(context)`, `waitForReady(context)`, and `connectToHelper(context, ready)` — lower-level phases used by tests and future Host integration.
- `cleanupLaunch(context, ready)` — idempotent process-group and runtime-directory cleanup.
- `validateReady(context, ready)` and `assertSafeChromiumArgs(args)` — fail-closed validation primitives.

The returned socket is raw CDP after the startup handshake and can be passed directly to the existing `CdpPipeClient`. Socket `close`/`error` automatically starts `dispose()`; `disposeError` exposes any cleanup failure for callers that do not explicitly await `dispose()`.

## Security note

When the Host sandbox denies `/bin/ps`, cleanup cannot independently verify executable identity or process start time. It then relies on the validated `0600` control record (random launch ID/token, Host PID, Chromium path, PID/PGID) plus process-group liveness. This preserves the required no-orphan behavior in the current DSH sandbox, but a same-user PID/PGID-reuse race cannot be completely excluded without a native process-identity broker. Cross-user access is still blocked by the runtime directory/socket modes and peer UID check.

## Host integration notes

The Host integration is intentionally not part of this change. When it is added:

1. Replace direct `spawn()` in `chromium.js` with `launchSandboxChromium()`.
2. Add `--enable-automation` to the Chromium args. Chrome for Testing otherwise rejects `Browser.getBrowserCommandLine` with `Command line not returned because --enable-automation not set`.
3. Keep `Browser.getVersion` and `Browser.getBrowserCommandLine` internal startup-only checks.
4. Route socket close/helper failure to `BROWSER_CRASHED` and call `dispose()` from Host dispose.
5. Preserve persistent profiles. Ephemeral profiles should be moved to an isolation directory before cleanup.
6. Do not add a direct-spawn, TCP, or no-sandbox fallback.

## Prior-art record

- [FlutterFlow/flutter_cef PORTING.md](https://github.com/FlutterFlow/flutter_cef/blob/main/PORTING.md) documents the same macOS seam: two anonymous pipes mapped to fd3/fd4 with `posix_spawn_file_actions`, a separate CDP relay, and a native helper process. Decision: **reimplement**. The helper here is smaller, has no CEF dependency, uses a strict startup handshake, and adds launch-specific runtime isolation and lifecycle cleanup. No source code was copied.
- Chromium's `--remote-debugging-pipe` is the standard NUL-delimited CDP transport. Decision: **depend on the browser protocol**, not on a third-party relay library.
