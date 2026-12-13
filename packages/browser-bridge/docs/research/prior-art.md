# Prior-art review — Browser Bridge DSH bundle

## Requirement words

- DSH Cordis bundle manifest and patch
- local directory plugin installation
- macOS ad-hoc code signature admission
- production Developer ID and notarization gate

## Local candidates reviewed

1. DSH `dsh-doc` Host bundle template — installed source at `packages/preset/agent-preset/skills/dsh-doc/templates/decoration` and `references/host-plugin.md`.
   - License: part of the installed DSH source; used as documentation, no source copied.
   - Reusable point: `dsh.bundle.patch`, exported locale/icon resources, `files`, and insert-row patch shape.
   - Risk: template is documentation, not a runtime dependency.
2. DSH official `@deepseek-ai/dsh-cua-bundle` — installed source at `packages/experimental/cua-bundle`.
   - License: MIT.
   - Reusable point: bundle package metadata plus `cordis.patch.yml` rows for a registry and optional provider.
   - Risk: CUA has a different native lifecycle; only composition shape is adapted.
3. DSH CUA source signing — installed source at `packages/experimental/cua-macos/src/native-build.ts` and `src/index.ts`.
   - License: MIT.
   - Reusable point: explicit `ad-hoc` source-signing mode separated from release signing.
   - Risk: CUA signs an app bundle; Browser Bridge needs native-messaging host admission, so the implementation is not copied.

## Decision

**Adapt** the DSH bundle manifest/patch/resource conventions and **reimplement** the Browser Bridge local-only admission path. No third-party runtime code is copied. The bundle uses the already-installed `esbuild` from the provider workspace to produce a self-contained ESM provider entry while leaving DSH-supplied `@deepseek-ai/*` packages external.

## Rejected alternatives

- Depending on a separate provider package through a local `file:` link: pnpm links the bundle back to the source directory, so the provider dependency is not resolvable from that source path in an isolated profile.
- Loading provider TypeScript directly: source DSH can transpile it, but a packed bundle should not depend on the host's TypeScript loader.
- Reusing the unsigned shell-host bypass for ad-hoc trust: it is broader than required and does not prove a valid ad-hoc signature.

## Release tooling prior-art review (task-16)

Requirement words: `macOS Developer ID signing notarization stapler release manifest`, `Chromium extension stable identity public key`, `native messaging release automation`.

| Candidate | License evidence | Useful source area | Risk | Decision |
|---|---|---|---|---|
| [Apple — Notarizing macOS software before distribution](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution) | Apple documentation; no code copied | `notarytool submit`, `stapler staple`, `stapler validate`, Gatekeeper assessment | Apple service and credential availability are external prerequisites | **Adapt the documented workflow** into the local release script |
| [electron/notarize](https://github.com/electron/notarize) | Package metadata/source fetch attempted 2026-12-03; npm proxy returned `ECONNREFUSED`, so license/source were not verified in this environment | Candidate for notarytool argument handling only | Unverified license/source cannot pass the copy gate; adds a dependency for a thin CLI wrapper | **Reimplement** the small `notarytool` invocation; copy no source |
| Existing DSH CUA signing source already reviewed above | MIT | Separation of local ad-hoc signing from release signing | CUA signs an app bundle, not this native-messaging admission path | **Adapt the separation**, reimplement Browser Bridge release orchestration |

Decision: **reimplement** the release orchestrator with Node built-ins and Apple's installed CLIs. No third-party release source is copied and no new runtime dependency is added. The script keeps credential values out of argv/reports, signs inside-out, requires notarization acceptance before stapling, verifies the stapled app with `spctl`, and records artifact/source hashes in `release-audit.json`.
