# Prior-art and license record

Scope: P1 clean-room MV3 extension in this package.

The prior-art pass below was performed during the architecture review (the review document itself is maintained outside this product repo, see the root README's Method & provenance). This package does not copy code from any candidate.

| Candidate | License | Maintenance evidence | Reusable design point | Risk | Decision |
|---|---|---|---|---|---|
| [microsoft/playwright](https://github.com/microsoft/playwright/tree/main/packages/extension) | Apache-2.0 | Architecture review read the active `0.6.0` manifest and README | User-selected tab, single-client ownership, token rotation, background operation | `<all_urls>` + `tabs` + `tabGroups`; different transport | **Reimplement**. No source copied; permissions and protocol are narrower here. |
| [ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) | Apache-2.0 | Architecture review recorded active upstream | CDP facade and error taxonomy | External service/telemetry and a different attach model | **Reimplement**. Only the conceptual separation of observation and actions is used. |
| [mdn/webextensions-examples native messaging](https://github.com/mdn/webextensions-examples/tree/main/native-messaging) | MPL-2.0 | Architecture review read the standard example | Native messaging manifest and 4-byte framing | Example is not a production host and has no peer auth, lease, or approval model | **Reimplement**. No MPL file is included. |
| [openai/codex](https://github.com/openai/codex/tree/78c290807ce710180111df227df3b7a4fe845452) | Apache-2.0 for the referenced CLI/protocol | Architecture review pinned a commit | Origin policy and confirmation metadata semantics | Browser extension/native host are not in the referenced open-source tree; sample extension has no relicensing grant | **Design reference only**. No sample ID, native host name, proprietary protocol value, or code is reused. |

## Decision

**Reimplement** the extension runtime from the public Chromium extension APIs and the DSH architecture contract. The implementation is intentionally small enough to audit and does not add a framework or third-party runtime dependency.

Rejected alternatives:

- Playwright extension: its permission set and transport are broader than P1 and would pull in an unrelated runtime.
- chrome-devtools-mcp: it is a server facade, not a real-profile MV3 extension, and would add an external process boundary.
- MDN native messaging example: it demonstrates framing only and cannot enforce owner-only peer auth, leases, approvals, or crash detach.

No GPL/AGPL or unlicensed code is included.

## Contracts vendor record

`src/vendor/contracts/*.js` is a generated, byte-identical copy of the browser-safe build at `packages/contracts/dist/*.js`. It is produced only by `npm run sync:contracts`; the consistency test fails if any vendored file drifts. This is packaging of the project's own contracts, not third-party code and not a hand-maintained constant mirror.
