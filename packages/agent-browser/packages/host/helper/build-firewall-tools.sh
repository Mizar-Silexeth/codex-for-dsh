#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd -P)"
DEFAULT_OUTPUT="$ROOT/build/firewall-tools"
UID_VALUE=""
GID_VALUE=""
ALLOWLIST_PATH=""
OUTPUT_DIR="$DEFAULT_OUTPUT"
STAGING=""
BACKUP_LAUNCHER=""
BACKUP_GIDCHECK=""
INSTALLED_LAUNCHER=0
INSTALLED_GIDCHECK=0

usage() {
  cat >&2 <<'EOF'
usage: build-firewall-tools.sh --uid <uid> --gid <gid> --allowlist <absolute-path> [--output-dir <dir>]
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --uid)
      [ "$#" -ge 2 ] || { usage; exit 64; }
      [ -z "$UID_VALUE" ] || { usage; exit 64; }
      UID_VALUE="$2"
      shift 2
      ;;
    --gid)
      [ "$#" -ge 2 ] || { usage; exit 64; }
      [ -z "$GID_VALUE" ] || { usage; exit 64; }
      GID_VALUE="$2"
      shift 2
      ;;
    --allowlist)
      [ "$#" -ge 2 ] || { usage; exit 64; }
      [ -z "$ALLOWLIST_PATH" ] || { usage; exit 64; }
      ALLOWLIST_PATH="$2"
      shift 2
      ;;
    --output-dir)
      [ "$#" -ge 2 ] || { usage; exit 64; }
      OUTPUT_DIR="$2"
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      usage
      exit 64
      ;;
  esac
done

case "$UID_VALUE" in
  ''|*[!0-9]*) usage; exit 64 ;;
esac
case "$GID_VALUE" in
  ''|*[!0-9]*) usage; exit 64 ;;
esac
if [ "$UID_VALUE" -eq 0 ] || [ "$GID_VALUE" -eq 0 ]; then
  echo "refusing root uid or gid" >&2
  exit 64
fi
if [ "$UID_VALUE" -gt 2147483647 ] || [ "$GID_VALUE" -gt 4294967295 ]; then
  echo "uid or gid is out of range" >&2
  exit 64
fi
case "$ALLOWLIST_PATH" in
  /*) ;;
  *) echo "allowlist path must be absolute" >&2; exit 64 ;;
esac
if [ -z "$OUTPUT_DIR" ]; then
  echo "output directory must not be empty" >&2
  exit 64
fi

mkdir -p "$OUTPUT_DIR"
OUTPUT_DIR="$(cd "$OUTPUT_DIR" && pwd -P)"
LAUNCHER="$OUTPUT_DIR/chromium-launcher"
GIDCHECK="$OUTPUT_DIR/gidcheck"
QUARANTINE="$OUTPUT_DIR/quarantine"

case "$LAUNCHER" in
  "$OUTPUT_DIR/chromium-launcher") ;;
  *) echo "refusing unexpected launcher target: $LAUNCHER" >&2; exit 64 ;;
esac
case "$GIDCHECK" in
  "$OUTPUT_DIR/gidcheck") ;;
  *) echo "refusing unexpected gidcheck target: $GIDCHECK" >&2; exit 64 ;;
esac

cleanup_failure() {
  local status=$?
  trap - ERR
  if [ -n "$STAGING" ] && [ -d "$STAGING" ]; then
    case "$STAGING" in
      "$OUTPUT_DIR"/.staging.*)
        rm -f "$STAGING/chromium-launcher" "$STAGING/gidcheck"
        rmdir "$STAGING" 2>/dev/null || true
        ;;
      *) echo "refusing unexpected staging path: $STAGING" >&2 ;;
    esac
  fi
  if [ "$INSTALLED_LAUNCHER" -eq 1 ]; then
    case "$LAUNCHER" in
      "$OUTPUT_DIR/chromium-launcher") rm -f "$LAUNCHER" ;;
      *) echo "refusing unexpected launcher cleanup path: $LAUNCHER" >&2 ;;
    esac
  fi
  if [ "$INSTALLED_GIDCHECK" -eq 1 ]; then
    case "$GIDCHECK" in
      "$OUTPUT_DIR/gidcheck") rm -f "$GIDCHECK" ;;
      *) echo "refusing unexpected gidcheck cleanup path: $GIDCHECK" >&2 ;;
    esac
  fi
  if [ -n "$BACKUP_LAUNCHER" ] && [ -e "$BACKUP_LAUNCHER" ] && [ ! -e "$LAUNCHER" ]; then
    case "$BACKUP_LAUNCHER" in
      "$QUARANTINE"/chromium-launcher.*) mv "$BACKUP_LAUNCHER" "$LAUNCHER" ;;
      *) echo "refusing unexpected launcher restore path: $BACKUP_LAUNCHER" >&2 ;;
    esac
  fi
  if [ -n "$BACKUP_GIDCHECK" ] && [ -e "$BACKUP_GIDCHECK" ] && [ ! -e "$GIDCHECK" ]; then
    case "$BACKUP_GIDCHECK" in
      "$QUARANTINE"/gidcheck.*) mv "$BACKUP_GIDCHECK" "$GIDCHECK" ;;
      *) echo "refusing unexpected gidcheck restore path: $BACKUP_GIDCHECK" >&2 ;;
    esac
  fi
  exit "$status"
}
trap cleanup_failure ERR

STAGING="$(mktemp -d "$OUTPUT_DIR/.staging.XXXXXX")"
STAGED_LAUNCHER="$STAGING/chromium-launcher"
STAGED_GIDCHECK="$STAGING/gidcheck"

COMMON_FLAGS=(
  -std=c11
  -mmacosx-version-min=13.0
  -Wall
  -Wextra
  -Werror
  -O2
  -fstack-protector-strong
  -D_FORTIFY_SOURCE=2
)

/usr/bin/clang \
  "${COMMON_FLAGS[@]}" \
  -DEXPECTED_UID="$UID_VALUE" \
  -DEXPECTED_GID="$GID_VALUE" \
  "-DCHROMIUM_ALLOWLIST_PATH=\"$ALLOWLIST_PATH\"" \
  -o "$STAGED_LAUNCHER" \
  "$ROOT/setgid-chromium.c"

/usr/bin/clang \
  "${COMMON_FLAGS[@]}" \
  -o "$STAGED_GIDCHECK" \
  "$ROOT/gidcheck.c"

chmod 755 "$STAGED_LAUNCHER" "$STAGED_GIDCHECK"
/usr/bin/codesign --force --sign - --timestamp=none "$STAGED_LAUNCHER"
/usr/bin/codesign --force --sign - --timestamp=none "$STAGED_GIDCHECK"
/usr/bin/codesign --verify --strict "$STAGED_LAUNCHER"
/usr/bin/codesign --verify --strict "$STAGED_GIDCHECK"

if [ -e "$LAUNCHER" ]; then
  mkdir -p "$QUARANTINE"
  BACKUP_LAUNCHER="$QUARANTINE/chromium-launcher.$(date +%Y%m%d-%H%M%S).$$"
  case "$BACKUP_LAUNCHER" in
    "$QUARANTINE"/chromium-launcher.*) mv "$LAUNCHER" "$BACKUP_LAUNCHER" ;;
    *) echo "refusing unexpected launcher backup path: $BACKUP_LAUNCHER" >&2; exit 64 ;;
  esac
fi
if [ -e "$GIDCHECK" ]; then
  mkdir -p "$QUARANTINE"
  BACKUP_GIDCHECK="$QUARANTINE/gidcheck.$(date +%Y%m%d-%H%M%S).$$"
  case "$BACKUP_GIDCHECK" in
    "$QUARANTINE"/gidcheck.*) mv "$GIDCHECK" "$BACKUP_GIDCHECK" ;;
    *) echo "refusing unexpected gidcheck backup path: $BACKUP_GIDCHECK" >&2; exit 64 ;;
  esac
fi

mv "$STAGED_LAUNCHER" "$LAUNCHER"
INSTALLED_LAUNCHER=1
mv "$STAGED_GIDCHECK" "$GIDCHECK"
INSTALLED_GIDCHECK=1
rmdir "$STAGING"
STAGING=""

/usr/bin/shasum -a 256 "$LAUNCHER" "$GIDCHECK"
echo "built: $LAUNCHER"
echo "built: $GIDCHECK"
if [ -n "$BACKUP_LAUNCHER" ]; then echo "previous launcher: $BACKUP_LAUNCHER"; fi
if [ -n "$BACKUP_GIDCHECK" ]; then echo "previous gidcheck: $BACKUP_GIDCHECK"; fi
