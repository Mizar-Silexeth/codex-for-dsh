#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd -P)"
BUILD="$ROOT/build"
TARGET="$BUILD/SandboxChromiumHelper.app"
SOURCE="$ROOT/main.swift"
PLIST="$ROOT/Info.plist"
STAGING=""
BACKUP=""

case "$TARGET" in
  "$BUILD/SandboxChromiumHelper.app") ;;
  *) echo "refusing unexpected build target: $TARGET" >&2; exit 64 ;;
esac

cleanup_failure() {
  local status=$?
  trap - ERR
  if [ -n "$STAGING" ] && [ -d "$STAGING" ]; then
    mkdir -p "$BUILD/quarantine"
    local failed="$BUILD/quarantine/failed-staging.$(date +%Y%m%d-%H%M%S).$$"
    case "$failed" in
      "$BUILD/quarantine"/failed-staging.*) mv "$STAGING" "$failed" ;;
      *) echo "refusing unexpected failed-staging path: $failed" >&2 ;;
    esac
  fi
  if [ -n "$BACKUP" ] && [ -d "$BACKUP" ] && [ ! -e "$TARGET" ]; then
    case "$BACKUP" in
      "$BUILD/quarantine"/SandboxChromiumHelper.app.*) mv "$BACKUP" "$TARGET" ;;
      *) echo "refusing unexpected restore path: $BACKUP" >&2 ;;
    esac
  fi
  exit "$status"
}
trap cleanup_failure ERR

mkdir -p "$BUILD"
STAGING="$(mktemp -d "$BUILD/.staging.XXXXXX")"
APP="$STAGING/SandboxChromiumHelper.app"
mkdir -p "$APP/Contents/MacOS"
cp "$PLIST" "$APP/Contents/Info.plist"

swiftc \
  -O \
  -whole-module-optimization \
  -target arm64-apple-macos13.0 \
  -o "$APP/Contents/MacOS/SandboxChromiumHelper" \
  "$SOURCE"

chmod 755 "$APP/Contents/MacOS/SandboxChromiumHelper"
codesign --force --sign - --timestamp=none "$APP"
plutil -lint "$APP/Contents/Info.plist"
codesign --verify --strict "$APP"

if [ -e "$TARGET" ]; then
  QUARANTINE="$BUILD/quarantine"
  mkdir -p "$QUARANTINE"
  BACKUP="$QUARANTINE/SandboxChromiumHelper.app.$(date +%Y%m%d-%H%M%S).$$"
  case "$BACKUP" in
    "$QUARANTINE"/SandboxChromiumHelper.app.*) ;;
    *) echo "refusing unexpected quarantine target: $BACKUP" >&2; exit 64 ;;
  esac
  mv "$TARGET" "$BACKUP"
  echo "previous app moved to: $BACKUP"
fi

if ! mv "$APP" "$TARGET"; then
  if [ -n "$BACKUP" ] && [ -d "$BACKUP" ]; then
    case "$BACKUP" in
      "$BUILD/quarantine"/SandboxChromiumHelper.app.*) mv "$BACKUP" "$TARGET" ;;
      *) echo "refusing unexpected restore path: $BACKUP" >&2 ;;
    esac
  fi
  exit 1
fi
rmdir "$STAGING"
BACKUP=""
STAGING=""
shasum -a 256 "$TARGET/Contents/MacOS/SandboxChromiumHelper"
echo "built: $TARGET"
