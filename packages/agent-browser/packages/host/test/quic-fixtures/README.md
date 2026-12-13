# QUIC / WebTransport acceptance fixtures

These files are test-only. Dependencies go into a temporary virtualenv and are removed by `webtransport-quic.test.mjs`; never install them into the production profile.

## Manual server startup

```bash
python3 -m venv /tmp/ab-quic-venv
/tmp/ab-quic-venv/bin/python -m pip install --disable-pip-version-check \
  --only-binary=:all: \
  -r packages/host/test/quic-fixtures/requirements-quic.lock.txt

/tmp/ab-quic-venv/bin/python \
  packages/host/test/quic-fixtures/make_certificate.py \
  /tmp/ab-quic-cert.pem /tmp/ab-quic-key.pem

/tmp/ab-quic-venv/bin/python \
  packages/host/test/quic-fixtures/webtransport_server.py \
  --host 127.0.0.1 --port 0 \
  --certificate /tmp/ab-quic-cert.pem \
  --private-key /tmp/ab-quic-key.pem
```

The server prints a JSON `ready` line containing the selected UDP port and URL. On `SIGINT` or `SIGTERM` it prints a JSON `stats` line and exits.

## Automated acceptance

```bash
node --test packages/host/test/webtransport-quic.test.mjs
```

If `DSH_QUIC_PYTHON` is unset, the test creates its own temporary virtualenv, installs the locked requirements, and removes it during teardown. Set `DSH_WEBTRANSPORT_FORCE_RED=1` to verify that the guard assertion fails when the guard is removed.
