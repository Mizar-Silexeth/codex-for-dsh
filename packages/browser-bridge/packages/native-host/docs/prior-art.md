# Native host prior-art and license record

Date: 2026-12-01

Scope: P1 clean-room Rust daemon/native-messaging client for DSH Browser Bridge.

## Candidates examined

| Repo | License | Maintenance evidence | Useful source area | Risk | Decision |
|---|---|---|---|---|---|
| [mdn/webextensions-examples](https://github.com/mdn/webextensions-examples/tree/main/native-messaging) | MPL-2.0 (repository) | `main` fetched 2026-12-01 | Native messaging 4-byte framing examples | Example is not a daemon; no peer authentication, leases, deadlines, or spool | Reimplement from the public Chromium native-messaging format; copy no MPL file |
| [tokio-rs/tokio](https://github.com/tokio-rs/tokio/blob/master/tokio/src/net/unix/stream.rs) | MIT | `master` source fetched 2026-12-01 | `UnixStream`, `try_clone`, peer credential API, shutdown semantics | Async runtime and dependency tree are unnecessary for the bounded P1 host | Reimplement with `std::os::unix::net::UnixStream`; borrow only API semantics |
| [serde-rs/json](https://github.com/serde-rs/json/blob/master/src/de.rs) | MIT/Apache-2.0 | `master` source fetched 2026-12-01 | Recursion limit, strict number grammar, duplicate-key policy location | `serde_json::Value` normally keeps only the last duplicate key; protocol requires rejecting duplicates | Reimplement a small lossless JSON value/parser with explicit duplicate-key rejection |

## Decision

**Reimplement**, rather than copy or depend.

Reasons:

1. The repository's crates.io route was unavailable in this environment, while the required security property (duplicate-key rejection) needs a custom parser anyway.
2. The native host has a deliberately small synchronous/threaded scope. Adding Tokio would increase audit and supply-chain surface without improving the P1 security boundary.
3. The MDN sample is useful only as evidence of the standardized framing format. It does not contain the peer authentication, strict JSON-RPC routing, lease forwarding, heartbeat, cancellation, or asset-spool logic required here.

No upstream source file was copied. The implementation uses public platform ABI facts (Unix domain sockets, `getsockopt`, Chromium native messaging) and original code.
