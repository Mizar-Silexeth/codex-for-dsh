#!/bin/sh
# Fixture launcher: intentionally does not change gid. Positive fixture slots use
# the caller's real gid; the reverse sample expects a different gid and must fail.
if [ "${1:-}" = "--helper-pid" ]; then
  shift 2
fi
exec "$@"
