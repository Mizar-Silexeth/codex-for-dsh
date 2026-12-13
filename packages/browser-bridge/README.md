# DSH Browser Bridge

Clean-room Chromium extension + native host + DSH provider. The capability and security model is specified in this repo by `packages/contracts/` (wire contract + policy) and `packages/extension/PRIOR_ART.md`; the upstream study that motivated it is kept outside the product repo (see the root README's Method & provenance).

This project does **not** reuse OpenAI/ChatGPT extension IDs, native host names, or unlicensed extension code.

## P1 scope

- Manifest V3 extension with dynamic ISOLATED-world content script.
- Native messaging + owner-only local socket daemon.
- DSH `browserUse` provider with Session-owned resources.
- Tools: status, tabs list/claim/release, navigate, snapshot, click/type/scroll, screenshot.
- Exact origin policy, one-shot approval, tab lease, heartbeat/reconnect, crash detach.
- Screenshot assets imported as DSH attachments.

Default off: raw CDP, arbitrary JavaScript, uploads, downloads, full tab enumeration, tab groups, persistent remote content.

## Layout

- `packages/contracts` — protocol, framing, policy, lease, approval types and tests.
- `packages/native-host` — Rust daemon + native messaging client.
- `packages/extension` — MV3 service worker, content script, side panel.
- `packages/provider` — DSH Cordis provider and tools.
- `installer` — per-browser native messaging manifest and install helpers.
- `bundle` — self-contained DSH bundle manifest, patch, display metadata, and built provider entry.

## Install as a DSH bundle

Build and inspect the bundle, then install the local directory through DSH's official plugin command:

```bash
npm --workspace dsh-browser-bridge-bundle run build
npm --workspace dsh-browser-bridge-bundle run check
dsh plugin --profile <isolated-profile> add --offline --ignore-scripts ./bundle
```

The bundle inserts only the Browser Bridge provider and expects the host profile to already provide `@deepseek-ai/dsh-browser-use`. It deliberately does not insert a registry row, so profiles that already own the service do not fail with duplicate registration. The provider row is `enabled: false` by default, so installation alone does not occupy the `browserUse` slot or register browser tools. Enable it only after the extension and native host are installed:

```yaml
- id: browser-bridge-provider
  name: 'dsh-browser-bridge-bundle'
  config:
    enabled: true
    runtimeDir: /absolute/path/to/runtime
```

The bundle builds the TypeScript provider and local contracts into `bundle/lib/provider.js`; DSH-supplied `@deepseek-ai/*` packages remain external and resolve from the host installation.

## Local-only ad-hoc trust

Production native-host admission is unchanged: it requires a trusted release manifest, exact host path and SHA-256, Developer ID Team ID, and notarization.

For an isolated local test only, the installer also accepts `--local-only-trust` (alias `--ad-hoc`). This mode verifies a real macOS ad-hoc signature, rejects unsigned binaries and Developer ID signatures, and cannot be combined with `--release-manifest` or `--allow-unsigned-test-host`.

```bash
/usr/bin/codesign --force --sign - /absolute/path/to/dsh-browser-native-client
node installer/native-messaging.mjs install \
  --browser chrome \
  --extension-id <32-character-id> \
  --host-path /absolute/path/to/dsh-browser-native-client \
  --local-only-trust
```

For a locally built identity, start the daemon with `--native-client-path <client>` and `--native-client-sha256 <hash>`. The default client path is the sibling `dsh-browser-native-client`; no test-peer bypass is needed. Capability files, tokens, bootstrap secrets, origin policy, approvals, leases, and fences remain enforced. Never use local-only trust for production installation or distribution.

## Isolated bundle E2E

```bash
npm run test:e2e
npm run test:e2e:negative-control
npm run test:e2e:bundle
```

The E2E creates temporary DSH/browser state, installs the bundle offline into an isolated profile, boots the provider, verifies the `browserUse` slot and all ten tools, ad-hoc signs temporary native binaries, installs native messaging manifests through the local-only trust path, and runs the real Chromium provider flow. Chromium starts with its sandbox enabled and the observed command line is rejected if it contains `--no-sandbox` or `--disable-setuid-sandbox`. The macOS wrapper starts the test process through LaunchServices so the outer tool Seatbelt does not block Chromium's own sandbox. It does not touch the production profile or restart DSH.
