# HTTP/3 / WebTransport prior art (2026-12-09)

## Requirement words

`HTTP/3 server`, `WebTransport over HTTP/3`, `bidirectional stream echo`, `UDP datagram counting`, `short-lived ECDSA certificate`, `isolated test dependency`.

The fixture is test-only. It must run a real QUIC/HTTP/3 server on loopback, speak to the WebTransport implementation in the Host-launched Chromium, and expose packet counters without becoming a production dependency.

## Candidates

| Candidate | License | Maintenance / size | Inspected surface | Decision | Reason |
|---|---|---|---|---|---|
| [`aiortc/aioquic`](https://github.com/aiortc/aioquic) 1.9.3 | BSD-3-Clause | PyPI 1.9.3; latest commit `41bffc5` on 2026-12-06; 2,022 stars; repository about 3 MB | `tests/test_webtransport.py`, `examples/http3_server.py`, `src/aioquic/h3/connection.py`, `src/aioquic/h3/events.py`, `pyproject.toml`, `LICENSE` | **depend (test-only, locked)** | Already implements experimental WebTransport streams and datagrams; brings its own I/O model; direct dependencies are limited to `certifi`, `cryptography`, `pylsqpack`, `pyOpenSSL`, and `service-identity`; installs into a temporary virtualenv. |
| [`quic-go/webtransport-go`](https://github.com/quic-go/webtransport-go) v0.14.0 | MIT | Release 2026-11-29; latest commit 2026-12-07; 521 stars; repository about 0.6 MB | `server.go`, `example/server/main.go`, repository metadata and license | **not selected for this fixture** | Strong production-oriented implementation with an HTTP/3 server hook, but this machine has no Go toolchain. It remains the preferred alternative if the project later needs a Go-based production server. |
| [`quic-go/quic-go`](https://github.com/quic-go/quic-go) v0.66.0 | MIT | Latest commit 2026-12-07; 11,875 stars; repository about 31 MB | `http3/server.go`, `README.md`, repository metadata and license | **reject core alone** | The core provides QUIC and HTTP/3, not WebTransport. Its README points to the separate `quic-go/webtransport-go` project, so using core alone would mean reimplementing the WebTransport layer. |
| [`ngtcp2/nghttp3`](https://github.com/ngtcp2/nghttp3) v1.19.0 | MIT | Release 2026-11-02; latest commit 2026-12-08; 1,173 stars; repository about 2.3 MB | `README.rst`, repository layout, `COPYING` | **reject for this fixture** | Mature HTTP/3 and QPACK C library, but the documented extension list does not include WebTransport. It also requires a separate QUIC transport and C build, which is unnecessary for a minimal loopback fixture. |
| [`fails-components/webtransport`](https://github.com/fails-components/webtransport) 1.6.12 | BSD-3-Clause for new files; bundled modified-BSD / Apache-2.0 components | Release 2026-11-14; latest commit 2026-12-08; 246 stars; npm unpacked size about 455 KB plus about 341 KB native transport | npm metadata, `main/LICENSE`, `transports/http3-quiche/LICENSE`, `transports/http3-quiche/package.json`, repository layout | **reject for this fixture** | The HTTP/3 transport is a native libquiche addon with `cmake-js`, `node-addon-api`, `prebuild-install`, and an install-time build script. That adds a native build and bundled-license surface for a test whose only server requirement is a small echo endpoint. |

## Source-level findings

### aioquic

- `H3Connection(quic, enable_webtransport=True)` enables both WebTransport and HTTP/3 datagrams.
- `tests/test_webtransport.py` contains concrete tests for:
  - extended `CONNECT` session establishment;
  - client- and server-initiated bidirectional streams;
  - unidirectional streams;
  - HTTP/3 datagram echo semantics;
  - stream reset and fragmented-prefix handling.
- `examples/http3_server.py` contains a complete `WebTransportHandler` and `HttpServerProtocol`, including the exact event routing needed by the fixture.
- Errors are surfaced as typed protocol exceptions or connection close events; the fixture additionally records and prints any server exception instead of silently swallowing it.

### quic-go / webtransport-go

- `ConfigureHTTP3Server()` enables WebTransport settings and datagrams.
- `Server.Upgrade()` performs the extended `CONNECT` upgrade and returns a `Session`.
- The server example generates a short-lived ECDSA P-256 certificate and computes the SHA-256 certificate hash expected by `WebTransport.serverCertificateHashes`.
- This is a viable future dependency, but not the lowest-friction option in the current no-Go environment.

### nghttp3

- The README documents RFC 9114, RFC 9204, WebSocket bootstrapping, ORIGIN, and HTTP Datagrams.
- WebTransport is not listed as an implemented extension, and the examples live in the separate ngtcp2 repository.

### FAILS Node WebTransport

- The npm package declares BSD-3-Clause, but the transport bundles libquiche, BoringSSL, Abseil, zlib, and Chromium/Envoy-derived files under their respective licenses.
- The native transport package has an install-time build path. That is disproportionate for this acceptance fixture and would complicate clean teardown.

## Decision

**Depend on aioquic 1.9.3 only inside the test's temporary virtualenv.** The exact transitive versions are recorded in [`packages/host/test/quic-fixtures/requirements-quic.lock.txt`](../../packages/host/test/quic-fixtures/requirements-quic.lock.txt). No package is installed into the production profile or the repository's `node_modules`.

The choice is deliberately test-scoped: aioquic labels WebTransport experimental, while `quic-go/webtransport-go` is the stronger production candidate. The fixture exists to observe the browser/Host security boundary, not to select a production server stack.

## Certificate note

The first manual certificate was generated with the system LibreSSL and encoded explicit EC curve parameters. Chromium 158 rejected it with `DECODE_ERROR` while parsing the EC public key. The committed fixture therefore uses Python `cryptography` with `ec.SECP256R1()`, which emits the required named-curve SubjectPublicKeyInfo, sets `serverAuth`, and keeps validity to 13 days.
