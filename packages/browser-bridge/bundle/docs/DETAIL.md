# Browser Bridge bundle

This bundle installs the built Browser Bridge provider into a DSH profile. It expects the host profile to already provide the shipped `@deepseek-ai/dsh-browser-use` registry and does not insert a duplicate registry row. It does not install or enable the Chromium extension, write a native messaging manifest, or start the native host.

## Default state

The inserted `browser-bridge-provider` row has `enabled: false`. Installation therefore adds the provider without occupying the `browserUse` slot or registering browser tools. Production use remains gated on all of the following:

1. A Chromium extension built with the real release identity.
2. A native host admitted by the production installer with a trusted release manifest, matching SHA-256, Developer ID Team ID, and notarization.
3. A native messaging manifest that names the real extension origin.
4. An explicit provider configuration with `enabled: true` and the runtime directory containing the native host descriptor.

## Local-only test mode

For an isolated local test, the native messaging installer accepts `--local-only-trust` (alias `--ad-hoc`). That mode verifies a real macOS ad-hoc signature and rejects unsigned binaries, Developer ID signatures, and ad-hoc signatures carrying a Team ID. It cannot be combined with `--release-manifest` or `--allow-unsigned-test-host`.

For a locally built identity, start the daemon with `--native-client-path <client>` and `--native-client-sha256 <hash>` (or place the client at the default sibling path). The local-only E2E uses this real authorization path and does not set `--allow-unverified-test-peers`. Capability-file permissions, capability tokens, bootstrap secrets, origin policy, approvals, leases, and fences remain enforced.

Local-only trust is never a production admission path.
