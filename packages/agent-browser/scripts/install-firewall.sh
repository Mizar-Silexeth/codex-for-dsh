#!/bin/bash
set -euo pipefail
umask 077

if ((EUID == 0)); then
  export PATH='/usr/bin:/bin:/usr/sbin:/sbin'
  unset BASH_ENV ENV CDPATH PYTHONPATH PYTHONHOME TMPDIR TMP TEMP
fi

DRY_RUN=0
SLOTS=16
GID_BASE=42000
PORT_BASE=43120
USER_NAME="${SUDO_USER:-$(id -un)}"
CHROMIUM_PATH=''
BACKUP_DIR=''
REINSTALLING=0
SUDOERS_EXISTED=0
ORIGINAL_ARGS=("$@")
SOURCE_ROOT_OVERRIDE=''
for ((arg_index = 0; arg_index < ${#ORIGINAL_ARGS[@]}; arg_index++)); do
  if [[ "${ORIGINAL_ARGS[$arg_index]}" == '--source-root' ]]; then
    ((arg_index + 1 < ${#ORIGINAL_ARGS[@]})) || { echo '--source-root requires a value' >&2; exit 64; }
    SOURCE_ROOT_OVERRIDE="${ORIGINAL_ARGS[$((arg_index + 1))]}"
  fi
done

readonly INSTALL_ROOT='/usr/local/libexec/dsh-agent-browser'
readonly SUDOERS_FILE='/etc/sudoers.d/dsh-agent-browser'
readonly RECEIPT_FILE="$INSTALL_ROOT/install-receipt.json"
readonly ATTESTATION_FILE="$INSTALL_ROOT/root-canary-attestation.json"
readonly CHROMIUM_IDENTITY="$INSTALL_ROOT/chromium-identity.json"
readonly ANCHOR='com.apple/dsh-agent-browser'
readonly PFCTL='/sbin/pfctl'
readonly MAIN_RULES_FILE='/etc/pf.conf'
readonly MANAGED_BEGIN='# BEGIN DSH AGENT BROWSER MANAGED ANCHOR'
readonly MANAGED_END='# END DSH AGENT BROWSER MANAGED ANCHOR'
readonly MANAGED_LINE='load anchor "com.apple/dsh-agent-browser" from "/usr/local/libexec/dsh-agent-browser/pf-rules.conf"'

usage() {
  cat <<'EOF'
Usage: install-firewall.sh --chromium <absolute-path> [--dry-run] [--slots N] [--gid-base N] [--port-base N] [--user NAME] [--source-root DIR]

Defaults: --slots 16 --gid-base 42000 --port-base 43120 --user <invoking user>
Dry-run renders and validates the plan without writing system state.
EOF
}

die() {
  printf 'error: %s\n' "$*" >&2
  if [[ -n "${BACKUP_DIR:-}" ]]; then
    printf 'Installation backup: %s\n' "$BACKUP_DIR" >&2
  fi
  exit 1
}

need_command() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

is_uint() {
  [[ "${1:-}" =~ ^[1-9][0-9]*$ ]]
}

slot_id() {
  printf 'ab-%02d' "$1"
}

group_name() {
  printf 'dsh-ab-%02d' "$1"
}

while (($# > 0)); do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --slots)
      (($# >= 2)) || die '--slots requires a value'
      SLOTS="$2"
      shift 2
      ;;
    --gid-base)
      (($# >= 2)) || die '--gid-base requires a value'
      GID_BASE="$2"
      shift 2
      ;;
    --port-base)
      (($# >= 2)) || die '--port-base requires a value'
      PORT_BASE="$2"
      shift 2
      ;;
    --user)
      (($# >= 2)) || die '--user requires a value'
      USER_NAME="$2"
      shift 2
      ;;
    --chromium)
      (($# >= 2)) || die '--chromium requires a value'
      CHROMIUM_PATH="$2"
      shift 2
      ;;
    --source-root)
      (($# >= 2)) || die '--source-root requires a value'
      [[ "$2" == /* ]] || die '--source-root must be an absolute path'
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "unknown argument: $1"
      ;;
  esac
done

FORWARD_ARGS=()
for ((arg_index = 0; arg_index < ${#ORIGINAL_ARGS[@]}; arg_index++)); do
  if [[ "${ORIGINAL_ARGS[$arg_index]}" == '--source-root' ]]; then
    arg_index=$((arg_index + 1))
    continue
  fi
  FORWARD_ARGS+=("${ORIGINAL_ARGS[$arg_index]}")
done

is_uint "$SLOTS" || die 'slots must be an unsigned integer'
is_uint "$GID_BASE" || die 'gid-base must be an unsigned integer'
is_uint "$PORT_BASE" || die 'port-base must be an unsigned integer'
((${#SLOTS} <= 2)) || die 'slots value is too large'
((${#GID_BASE} <= 10)) || die 'gid-base value is too large'
((${#PORT_BASE} <= 5)) || die 'port-base value is too large'
[[ "$USER_NAME" =~ ^[A-Za-z_][A-Za-z0-9_-]*$ ]] || die "unsafe user name: $USER_NAME"
[[ "$CHROMIUM_PATH" == /* ]] || die '--chromium must be an absolute path'
[[ "$CHROMIUM_PATH" != *$'\n'* && "$CHROMIUM_PATH" != *$'\r'* && "$CHROMIUM_PATH" != *$'\t'* ]] \
  || die '--chromium contains an unsafe character'
((SLOTS >= 1 && SLOTS <= 64)) || die 'slots must be between 1 and 64'
((GID_BASE >= 1 && GID_BASE <= 2147483647)) || die 'gid-base is outside the supported range'
((PORT_BASE >= 1024 && PORT_BASE <= 65535)) || die 'port-base must be between 1024 and 65535'
((PORT_BASE + SLOTS - 1 <= 65535)) || die 'port range overflows the TCP port space'
((GID_BASE + SLOTS - 1 <= 2147483647)) || die 'gid range overflows the supported range'

SCRIPT_DIR="${BASH_SOURCE[0]%/*}"
[[ "$SCRIPT_DIR" != "${BASH_SOURCE[0]}" ]] || SCRIPT_DIR='.'
ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
if [[ -n "$SOURCE_ROOT_OVERRIDE" ]]; then
  [[ "$SOURCE_ROOT_OVERRIDE" == /* ]] || { echo '--source-root must be an absolute path' >&2; exit 64; }
  ROOT="$(cd -- "$SOURCE_ROOT_OVERRIDE" && pwd -P)" || { echo 'cannot resolve --source-root' >&2; exit 64; }
fi
readonly ROOT
BOOTSTRAP_MODE=0
case "$ROOT" in
  /var/tmp/dsh-agent-browser-bootstrap.*|/usr/local/libexec/dsh-agent-browser/root-canary-source)
    BOOTSTRAP_MODE=1
    ;;
esac
readonly FWCTL_SOURCE="$ROOT/scripts/firewall-fwctl.sh"
readonly RUNNER_SOURCE="$ROOT/scripts/run-firewall-root-canary.sh"
readonly INSTALLER_SOURCE="$ROOT/scripts/install-firewall.sh"
readonly DSCL_GROUP_HELPER="$ROOT/scripts/dscl-group.sh"
readonly BUILD_SCRIPT="$ROOT/packages/host/helper/build-firewall-tools.sh"
readonly LAUNCHER_SOURCE="$ROOT/packages/host/helper/setgid-chromium.c"
readonly GIDCHECK_SOURCE="$ROOT/packages/host/helper/gidcheck.c"
readonly INSTALLED_RUNNER="$INSTALL_ROOT/root-canary-runner.sh"
readonly INSTALLED_INSTALLER="$INSTALL_ROOT/install-firewall.sh"
readonly SCRIPT_HASHES_FILE="$INSTALL_ROOT/script-hashes.json"
readonly ROOT_CANARY_WRAPPER="$INSTALL_ROOT/root-canary-wrapper.sh"
readonly CANARY_BUNDLE_ROOT="$INSTALL_ROOT/root-canary-staging"
readonly SOURCE_BUNDLE_ROOT="$INSTALL_ROOT/root-canary-source"
readonly TRUSTED_SOURCE_BUNDLE_SHA256='a2f1d06b0aa9278bb6df9058659bb433e232e9157d3fe57fd28237c2586675c6'

for source_file in "$FWCTL_SOURCE" "$RUNNER_SOURCE" "$INSTALLER_SOURCE" "$DSCL_GROUP_HELPER" "$BUILD_SCRIPT" "$LAUNCHER_SOURCE" "$GIDCHECK_SOURCE"; do
  [[ -f "$source_file" && ! -L "$source_file" ]] || die "missing or unsafe source file: $source_file"
done

need_command id
need_command dscl
need_command lsof
need_command grep
need_command python3

if ((EUID == 0)); then
  [[ -n "${SUDO_USER:-}" ]] || die 'run the installer through sudo so the invoking user can be identified'
  CALLER_USER="$SUDO_USER"
else
  CALLER_USER="$(id -un)"
fi
[[ "$USER_NAME" == "$CALLER_USER" ]] || die "--user must match the invoking user: $CALLER_USER"

USER_UID="$(id -u "$USER_NAME")" || die "user not found: $USER_NAME"
((USER_UID != 0)) || die 'the firewall user must not be root'
USER_GID="$(id -g "$USER_NAME")" || die "cannot read primary gid for user: $USER_NAME"
USER_GROUPS=" $(id -G "$USER_NAME") "

render_rules() {
  local i slot gid port
  for ((i = 0; i < SLOTS; i++)); do
    slot="$(slot_id "$i")"
    gid=$((GID_BASE + i))
    port=$((PORT_BASE + i))
    printf '# %s\n' "$slot"
    printf 'pass out quick on lo0 inet proto tcp from any to 127.0.0.1 port %s group %s keep state\n' "$port" "$gid"
    printf 'block out quick inet proto { tcp, udp } from any to any group %s\n' "$gid"
    printf 'block out quick inet6 proto { tcp, udp } from any to any group %s\n' "$gid"
    printf 'block in quick inet proto { tcp, udp } from any to any group %s\n' "$gid"
    printf 'block in quick inet6 proto { tcp, udp } from any to any group %s\n' "$gid"
  done
}

render_sudoers() {
  local i
  printf '%s ALL=(root) NOPASSWD: %s/fwctl status\n' "$USER_NAME" "$INSTALL_ROOT"
  printf '%s ALL=(root) NOPASSWD: %s/fwctl verify-install\n' "$USER_NAME" "$INSTALL_ROOT"
  for ((i = 0; i < SLOTS; i++)); do
    printf '%s ALL=(root) NOPASSWD: %s/fwctl check-slot %s\n' "$USER_NAME" "$INSTALL_ROOT" "$(slot_id "$i")"
  done
}

fsync_file() {
  /usr/bin/python3 - "$1" <<'PY'
import os
import sys

fd = os.open(sys.argv[1], os.O_RDWR)
try:
    os.fsync(fd)
finally:
    os.close(fd)
PY
}

publish_json_file() {
  local candidate="$1"
  local final="$2"
  local mode="$3"
  local directory="${final%/*}"
  local name="${final##*/}"
  local staging
  [[ ! -L "$final" ]] || die "refusing to publish JSON through a symlink: $final"
  staging="$(mktemp "$directory/.$name.XXXXXX")" || die "cannot create same-directory JSON staging file for $final"
  case "$staging" in
    "$directory/.$name."*) ;;
    *) rm -f -- "$staging"; die "refusing unexpected JSON staging path: $staging" ;;
  esac
  if ! cp -- "$candidate" "$staging" || ! chown root:wheel "$staging" || ! chmod "$mode" "$staging"; then
    rm -f -- "$staging"
    die "cannot prepare JSON staging file for $final"
  fi
  if ! /usr/bin/python3 - "$staging" <<'PY'
import json
import sys

with open(sys.argv[1], 'r', encoding='utf-8') as handle:
    json.load(handle)
PY
  then
    rm -f -- "$staging"
    die "JSON staging validation failed for $final"
  fi
  if ! fsync_file "$staging"; then
    rm -f -- "$staging"
    die "cannot fsync JSON staging file for $final"
  fi
  if ! mv -f -- "$staging" "$final"; then
    rm -f -- "$staging"
    die "cannot atomically publish $final"
  fi
  /usr/bin/python3 - "$final" <<'PY' || die "published JSON validation failed for $final"
import json
import sys

with open(sys.argv[1], 'r', encoding='utf-8') as handle:
    json.load(handle)
PY
}

install_sudoers_candidate() {
  local candidate="$1"
  local backup="$2"
  local had_existing="$3"
  local staging restore
  staging="$(mktemp /etc/sudoers.d/.dsh-agent-browser.XXXXXX)" || die 'cannot create same-directory sudoers staging file'
  case "$staging" in
    /etc/sudoers.d/.dsh-agent-browser.*) ;;
    *) rm -f -- "$staging"; die "refusing unexpected sudoers staging path: $staging" ;;
  esac
  if ! cp -- "$candidate" "$staging" || ! chown root:wheel "$staging" || ! chmod 0440 "$staging"; then
    rm -f -- "$staging"
    die 'cannot prepare sudoers staging file'
  fi
  if ! visudo -cf "$staging" >/dev/null; then
    rm -f -- "$staging"
    die 'sudoers staging file failed syntax validation'
  fi
  if ! fsync_file "$staging"; then
    rm -f -- "$staging"
    die 'cannot fsync sudoers staging file'
  fi
  if ! mv -f -- "$staging" "$SUDOERS_FILE"; then
    rm -f -- "$staging"
    die 'cannot atomically install sudoers candidate'
  fi
  if visudo -cf "$SUDOERS_FILE" >/dev/null; then
    return 0
  fi

  if ((had_existing == 1)); then
    if [[ ! -f "$backup" || -L "$backup" ]]; then
      rm -f -- "$SUDOERS_FILE" || true
      die "sudoers final validation failed and backup is unsafe; removed invalid sudoers file; backup: $backup"
    fi
    if ! visudo -cf "$backup" >/dev/null; then
      rm -f -- "$SUDOERS_FILE" || true
      die "sudoers final validation failed and backup is invalid; removed invalid sudoers file; backup: $backup"
    fi
    if ! restore="$(mktemp /etc/sudoers.d/.dsh-agent-browser-restore.XXXXXX)"; then
      rm -f -- "$SUDOERS_FILE" || true
      die "sudoers final validation failed; cannot create restore staging file; removed invalid sudoers file; backup: $backup"
    fi
    case "$restore" in
      /etc/sudoers.d/.dsh-agent-browser-restore.*) ;;
      *) rm -f -- "$restore" "$SUDOERS_FILE" || true; die "refusing unexpected sudoers restore path: $restore" ;;
    esac
    if cp -p -- "$backup" "$restore" && chown root:wheel "$restore" && chmod 0440 "$restore" && visudo -cf "$restore" >/dev/null && fsync_file "$restore" && mv -f -- "$restore" "$SUDOERS_FILE"; then
      if visudo -cf "$SUDOERS_FILE" >/dev/null; then
        die "sudoers validation failed after write; restored backup: $backup"
      fi
      rm -f -- "$SUDOERS_FILE" || true
      die "sudoers validation failed after write and restored backup also failed validation; removed invalid sudoers file; backup: $backup"
    fi
    rm -f -- "$restore" "$SUDOERS_FILE" || true
    die "sudoers validation failed after write and restore failed; removed invalid sudoers file; backup: $backup"
  fi
  rm -f -- "$SUDOERS_FILE"
  die 'sudoers validation failed after write; removed invalid new sudoers file'
}

require_installed_gidcheck() {
  local metadata
  [[ -f "$INSTALL_ROOT/gidcheck" && ! -L "$INSTALL_ROOT/gidcheck" && -x "$INSTALL_ROOT/gidcheck" ]] \
    || die "installed gidcheck is missing or unsafe: $INSTALL_ROOT/gidcheck"
  metadata="$(stat -f '%u %Lp' "$INSTALL_ROOT/gidcheck")" || die 'cannot stat installed gidcheck'
  [[ "$metadata" == '0 755' ]] || die "installed gidcheck must be root-owned mode 0755: $metadata"
}

run_as_target_user() {
  /usr/bin/sudo -n -u "$USER_NAME" -- /usr/bin/env -i \
    'HOME=/tmp' \
    "USER=$USER_NAME" \
    "LOGNAME=$USER_NAME" \
    'PATH=/usr/bin:/bin:/usr/sbin:/sbin' \
    'TMPDIR=/tmp' \
    "$@"
}

write_chromium_identity() {
  local codesign_info team_identifier authority chromium_sha256
  codesign_info="$(run_as_target_user /usr/bin/codesign -dv --verbose=4 "$CHROMIUM_REALPATH" 2>&1)" \
    || die 'cannot read Chromium code-signing identity as the target user'
  team_identifier="$(printf '%s\n' "$codesign_info" | awk -F= '/^TeamIdentifier=/{print substr($0, index($0, "=") + 1); exit}')"
  authority="$(printf '%s\n' "$codesign_info" | awk -F= '/^Authority=/{print substr($0, index($0, "=") + 1); exit}')"
  [[ -n "$team_identifier" && "$team_identifier" != 'not set' && -n "$authority" ]] \
    || die 'Chromium must have a stable TeamIdentifier and Authority'
  chromium_sha256="$(/usr/bin/python3 - "$CHROMIUM_REALPATH" <<'PY_CHROMIUM_SHA256'
import hashlib
import os
import stat
import sys

path = sys.argv[1]
fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
try:
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        raise SystemExit('error: Chromium is not a regular non-symlink file')
    digest = hashlib.sha256()
    with os.fdopen(fd, 'rb', closefd=False) as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    print(digest.hexdigest())
finally:
    os.close(fd)
PY_CHROMIUM_SHA256
)" || die 'cannot hash Chromium executable'
  /usr/bin/python3 - "$TMP_DIR/chromium-identity.json" "$CHROMIUM_REALPATH" "$chromium_sha256" "$team_identifier" "$authority" <<'PY_CHROMIUM_IDENTITY'
import json
import os
import sys

output, path, digest, team_identifier, authority = sys.argv[1:]
with open(output, 'w', encoding='utf-8') as handle:
    json.dump({
        'schemaVersion': 1,
        'path': path,
        'sha256': digest,
        'teamIdentifier': team_identifier,
        'authority': authority,
    }, handle, indent=2, sort_keys=True)
    handle.write('\n')
os.chmod(output, 0o644)
PY_CHROMIUM_IDENTITY
}

scan_all_slot_gids() {
  local checker="$1"
  local phase="$2"
  local i gid report
  [[ -f "$checker" && ! -L "$checker" && -x "$checker" ]] || die "gidcheck is missing or unsafe for $phase: $checker"
  for ((i = 0; i < SLOTS; i++)); do
    gid=$((GID_BASE + i))
    if ! report="$(run_as_target_user "$checker" --gid "$gid" --json)"; then
      printf '%s\n' "$report" >&2
      printf 'error: %s found matching or unverifiable processes for gid %s\n' "$phase" "$gid" >&2
      return 1
    fi
    if ! printf '%s\n' "$report" | /usr/bin/python3 -c 'import json, sys; report = json.load(sys.stdin); expected = int(sys.argv[1]); raise SystemExit(0 if report.get("ok") is True and report.get("expected_gid") == expected and report.get("processes") == [] and report.get("unverifiable_pids") == 0 else 1)' "$gid"; then
      printf '%s\n' "$report" >&2
      printf 'error: %s could not prove gid %s is process-free\n' "$phase" "$gid" >&2
      return 1
    fi
  done
}

remove_stale_attestation() {
  local metadata
  [[ -e "$ATTESTATION_FILE" || -L "$ATTESTATION_FILE" ]] || return 0
  [[ -f "$ATTESTATION_FILE" && ! -L "$ATTESTATION_FILE" ]] \
    || die "existing root canary attestation is missing or unsafe: $ATTESTATION_FILE"
  metadata="$(stat -f '%u %Lp' "$ATTESTATION_FILE")" || die 'cannot stat existing root canary attestation'
  [[ "$metadata" == '0 644' ]] || die "existing root canary attestation must be root-owned mode 0644: $metadata"
  rm -f -- "$ATTESTATION_FILE" || die 'cannot invalidate the previous root canary attestation'
  [[ ! -e "$ATTESTATION_FILE" && ! -L "$ATTESTATION_FILE" ]] \
    || die 'previous root canary attestation remains after invalidation'
}

quarantine_existing_launch_artifacts() {
  local quarantine="$BACKUP_DIR/disabled-runtime"
  [[ -f "$INSTALL_ROOT/manifest.json" && ! -L "$INSTALL_ROOT/manifest.json" ]] || die 'cannot quarantine reinstall without a safe manifest'
  [[ -d "$INSTALL_ROOT/slots" && ! -L "$INSTALL_ROOT/slots" ]] || die 'cannot quarantine reinstall without a safe slots directory'
  install -d -o root -g wheel -m 0700 "$quarantine" || die 'cannot create reinstall quarantine directory'
  if ! mv -- "$INSTALL_ROOT/manifest.json" "$quarantine/manifest.json"; then
    die 'cannot atomically disable old manifest before reinstall'
  fi
  if ! mv -- "$INSTALL_ROOT/slots" "$quarantine/slots"; then
    if ! mv -- "$quarantine/manifest.json" "$INSTALL_ROOT/manifest.json"; then
      die "cannot restore manifest after failed launcher quarantine; old manifest is in $quarantine/manifest.json"
    fi
    die 'cannot atomically disable old launchers before reinstall'
  fi
  [[ ! -e "$INSTALL_ROOT/manifest.json" && ! -e "$INSTALL_ROOT/slots" ]] || die 'old launch artifacts remain visible after quarantine'
  printf 'Disabled previous manifest and launchers; quarantine: %s\n' "$quarantine"
}

check_anchor_reference() {
  [[ -r /etc/pf.conf ]] || die 'cannot read /etc/pf.conf'
  [[ -r /etc/pf.anchors/com.apple ]] || die 'cannot read /etc/pf.anchors/com.apple'
  grep -Eq '^[[:space:]]*anchor[[:space:]]+"com\.apple/\*"' /etc/pf.conf \
    || die 'main pf rules do not contain the required com.apple/* wildcard anchor reference'
}

main_rules_managed_state() {
  /usr/bin/python3 - "$MAIN_RULES_FILE" "$MANAGED_BEGIN" "$MANAGED_END" "$MANAGED_LINE" <<'PY'
import os
import re
import stat
import sys

path, begin, end, line = sys.argv[1:]
try:
    info = os.lstat(path)
except OSError as error:
    raise SystemExit(f'error: cannot stat {path}: {error}')
if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
    raise SystemExit(f'error: main rules path is not a regular non-symlink file: {path}')
if info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o644:
    raise SystemExit(f'error: main rules path must be root-owned mode 0644: {path}')
try:
    with open(path, 'r', encoding='utf-8') as handle:
        text = handle.read()
except OSError as error:
    raise SystemExit(f'error: cannot read {path}: {error}')
begin_count = text.count(begin)
end_count = text.count(end)
if begin_count == 0 and end_count == 0:
    print('absent')
    raise SystemExit(0)
if begin_count != 1 or end_count != 1:
    raise SystemExit('error: managed anchor markers are duplicated or incomplete')
start = text.find(begin)
stop = text.find(end, start + len(begin))
if stop < 0:
    raise SystemExit('error: managed anchor markers are out of order')
current = text[start:stop + len(end)]
expected = f'{begin}\n{line}\n{end}'
if current != expected:
    raise SystemExit('error: existing managed anchor block has unexpected content')
if text[start:] not in (expected, expected + '\n'):
    raise SystemExit('error: managed anchor block is not at EOF')
if not re.search(r'^[ \t]*anchor[ \t]+"com\.apple/\*"[ \t]*$', text[:start], re.MULTILINE):
    raise SystemExit('error: managed anchor block is not after the com.apple/* reference')
print('present')
PY
}

install_main_rules_candidate() {
  local candidate="$1"
  local backup="$2"
  local staging restore
  [[ -f "$backup" && ! -L "$backup" ]] || die "main rules backup is missing or unsafe: $backup"
  staging="$(mktemp /etc/.pf.conf.dsh-agent-browser.XXXXXX)"
  case "$staging" in
    /etc/.pf.conf.dsh-agent-browser.*) ;;
    *) die "refusing unexpected main rules staging path: $staging" ;;
  esac
  if ! cp -- "$candidate" "$staging" || ! chown root:wheel "$staging" || ! chmod 0644 "$staging"; then
    rm -f -- "$staging"
    die 'cannot prepare main rules staging file'
  fi
  if ! "$PFCTL" -n -f "$staging" >/dev/null; then
    rm -f -- "$staging"
    die 'main rules staging file failed syntax validation'
  fi
  if ! fsync_file "$staging"; then
    rm -f -- "$staging"
    die 'cannot fsync main rules staging file'
  fi
  if ! mv -f -- "$staging" "$MAIN_RULES_FILE"; then
    rm -f -- "$staging"
    die 'cannot atomically install main rules candidate'
  fi
  if ! "$PFCTL" -n -f "$MAIN_RULES_FILE" >/dev/null; then
    if ! restore="$(mktemp /etc/.pf.conf.dsh-restore.XXXXXX)"; then
      die "cannot create main rules restore file; backup: $backup"
    fi
    case "$restore" in
      /etc/.pf.conf.dsh-restore.*) ;;
      *) die "refusing unexpected main rules restore path: $restore" ;;
    esac
    if cp -p -- "$backup" "$restore" && chown root:wheel "$restore" && chmod 0644 "$restore" && fsync_file "$restore" && mv -f -- "$restore" "$MAIN_RULES_FILE"; then
      "$PFCTL" -n -f "$MAIN_RULES_FILE" >/dev/null || true
      die "main rules validation failed after write; restored backup: $backup"
    fi
    rm -f -- "$restore"
    die "main rules validation failed after write and restore failed; backup: $backup"
  fi
}

write_main_rules_candidate() {
  /usr/bin/python3 - "$MAIN_RULES_FILE" "$1" "$MANAGED_BEGIN" "$MANAGED_END" "$MANAGED_LINE" <<'PY'
import re
import sys

source, destination, begin, end, line = sys.argv[1:]
try:
    with open(source, 'r', encoding='utf-8') as handle:
        text = handle.read()
except OSError as error:
    raise SystemExit(f'error: cannot read main rules: {error}')
begin_count = text.count(begin)
end_count = text.count(end)
block = f'{begin}\n{line}\n{end}'
if begin_count == 0 and end_count == 0:
    separator = '' if not text or text.endswith('\n') else '\n'
    updated = f'{text}{separator}{block}\n'
    state = 'absent'
elif begin_count == 1 and end_count == 1:
    start = text.find(begin)
    stop = text.find(end, start + len(begin))
    if stop < 0 or text[start:stop + len(end)] != block:
        raise SystemExit('error: existing managed anchor block has unexpected content')
    if text[start:] not in (block, block + '\n'):
        raise SystemExit('error: managed anchor block is not at EOF')
    if not re.search(r'^[ \t]*anchor[ \t]+"com\.apple/\*"[ \t]*$', text[:start], re.MULTILINE):
        raise SystemExit('error: managed anchor block is not after the com.apple/* reference')
    updated = text
    state = 'present'
else:
    raise SystemExit('error: managed anchor markers are duplicated or incomplete')
with open(destination, 'w', encoding='utf-8') as handle:
    handle.write(updated)
print(state)
PY
}

check_group() {
  local i group gid existing existing_gid membership members matches match user_matches status
  for ((i = 0; i < SLOTS; i++)); do
    group="$(group_name "$i")"
    gid=$((GID_BASE + i))
    [[ " $USER_GROUPS " != *" $gid "* ]] || die "slot gid $gid is already a group of user $USER_NAME"

    if existing="$("$DSCL_GROUP_HELPER" read "$group" PrimaryGroupID)"; then
      existing_gid="$(printf '%s\n' "$existing" | awk 'NR == 1 { print $2 }')"
      [[ "$existing_gid" == "$gid" ]] || die "group $group exists with gid $existing_gid, expected $gid"
      if membership="$("$DSCL_GROUP_HELPER" read "$group" GroupMembership)"; then
        members="${membership#*:}"
        [[ -z "${members//[[:space:]]/}" ]] || die "group $group has non-empty membership: $members"
      else
        status=$?
        die "cannot read GroupMembership for group $group; refusing to assume it is empty (dscl status $status)"
      fi
      ((REINSTALLING == 1)) || die "group $group already exists; a valid reinstall receipt is required to take it over"
    else
      status=$?
      ((status == 10)) || die "cannot read group $group PrimaryGroupID; refusing to treat directory-service failure as absent (dscl status $status)"
    fi

    if ! matches="$("$DSCL_GROUP_HELPER" search-gid /Groups "$gid")"; then
      die "cannot verify group gid collision for $gid"
    fi
    while IFS= read -r match; do
      [[ -z "$match" || "$match" == "$group" ]] || die "gid $gid is already used by group $match"
    done <<< "$matches"

    if ! user_matches="$("$DSCL_GROUP_HELPER" search-gid /Users "$gid")"; then
      die "cannot verify user primary gid collision for $gid"
    fi
    while IFS= read -r match; do
      [[ -z "$match" ]] || die "gid $gid is already the primary gid of user $match"
    done <<< "$user_matches"
  done
}

check_port() {
  local i port status
  for ((i = 0; i < SLOTS; i++)); do
    port=$((PORT_BASE + i))
    if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
      die "port $port is occupied by a TCP listener"
    else
      status=$?
      ((status == 1)) || die "cannot inspect TCP port $port with lsof (exit $status)"
    fi
    if lsof -nP -iUDP:"$port" >/dev/null 2>&1; then
      die "port $port is occupied by a UDP socket"
    else
      status=$?
      ((status == 1)) || die "cannot inspect UDP port $port with lsof (exit $status)"
    fi
  done
}

check_existing_layout() {
  local manifest="$INSTALL_ROOT/manifest.json"
  local i launcher entry
  local empty
  REINSTALLING=0
  if [[ -e "$manifest" || -L "$manifest" ]]; then
    REINSTALLING=1
    [[ -f "$manifest" && ! -L "$manifest" ]] || die "unsafe existing manifest: $manifest"
    [[ -f "$RECEIPT_FILE" && ! -L "$RECEIPT_FILE" ]] || die 'existing manifest has no safe installation receipt; run rollback first'
    /usr/bin/python3 - "$manifest" "$INSTALL_ROOT" "$SLOTS" "$GID_BASE" "$PORT_BASE" <<'PY'
import json
import os
import sys

path, install_root, slots_raw, gid_raw, port_raw = sys.argv[1:]
slots = int(slots_raw)
gid_base = int(gid_raw)
port_base = int(port_raw)
try:
    with open(path, 'r', encoding='utf-8') as handle:
        manifest = json.load(handle)
except (OSError, ValueError) as error:
    raise SystemExit(f'error: cannot read existing manifest: {error}')
existing = manifest.get('slots') if isinstance(manifest, dict) else None
if not isinstance(existing, list) or len(existing) != slots:
    raise SystemExit('error: existing installation has a different slot count; run rollback before reinstalling')
for index, slot in enumerate(existing):
    expected = {
        'id': f'ab-{index:02d}',
        'group': f'dsh-ab-{index:02d}',
        'gid': gid_base + index,
        'proxyPort': port_base + index,
        'launcher': os.path.join(install_root, 'slots', f'ab-{index:02d}', 'chromium-launcher'),
    }
    if not isinstance(slot, dict) or any(slot.get(key) != value for key, value in expected.items()):
        raise SystemExit('error: existing installation has a different slot layout; run rollback before reinstalling')
PY
    [[ -d "$INSTALL_ROOT/slots" && ! -L "$INSTALL_ROOT/slots" ]] || die 'existing manifest has no safe slots directory; run rollback first'
    for ((i = 0; i < SLOTS; i++)); do
      launcher="$INSTALL_ROOT/slots/$(slot_id "$i")/chromium-launcher"
      [[ -f "$launcher" && ! -L "$launcher" ]] || die "existing manifest launcher is missing or unsafe: $launcher"
    done
  elif [[ -e "$RECEIPT_FILE" || -L "$RECEIPT_FILE" ]]; then
    die 'installation receipt exists without a manifest; run rollback before reinstalling'
  else
    for launcher in "$INSTALL_ROOT"/slots/*/chromium-launcher; do
      [[ -e "$launcher" || -L "$launcher" ]] || continue
      die "orphan launcher exists without a manifest or receipt; run rollback first: $launcher"
    done
    if [[ -e "$INSTALL_ROOT" || -L "$INSTALL_ROOT" ]]; then
      [[ -d "$INSTALL_ROOT" && ! -L "$INSTALL_ROOT" ]] || die "unsafe existing installation root: $INSTALL_ROOT"
      empty=1
      for entry in "$INSTALL_ROOT"/* "$INSTALL_ROOT"/.[!.]* "$INSTALL_ROOT"/..?*; do
        [[ -e "$entry" || -L "$entry" ]] || continue
        empty=0
        break
      done
      ((empty == 1)) || die 'existing installation root is non-empty without a valid manifest and receipt; refusing fresh install'
    fi
  fi
}

print_dry_run() {
  local i group gid port managed_state
  managed_state="$(main_rules_managed_state)"
  printf 'DSH Agent Browser firewall installer dry-run\n'
  printf 'user=%s uid=%s gid=%s slots=%s gid_base=%s port_base=%s\n' \
    "$USER_NAME" "$USER_UID" "$USER_GID" "$SLOTS" "$GID_BASE" "$PORT_BASE"
  printf 'chromium=%s\n' "$CHROMIUM_PATH"
  printf 'anchor=%s\n' "$ANCHOR"
  printf 'manifest=%s/manifest.json\n' "$INSTALL_ROOT"
  printf 'receipt=%s\n' "$RECEIPT_FILE"
  printf 'root_canary_attestation=%s\n' "$ATTESTATION_FILE"
  printf 'chromium_identity=%s\n' "$CHROMIUM_IDENTITY"
  printf 'root_canary_runner=%s\n' "$INSTALLED_RUNNER"
  printf 'root_canary_wrapper=%s\n' "$ROOT_CANARY_WRAPPER"
  printf 'script_hashes=%s\n' "$SCRIPT_HASHES_FILE"
  printf 'canary_bundle=%s\n' "$CANARY_BUNDLE_ROOT"
  printf 'source_bundle=%s\n' "$SOURCE_BUNDLE_ROOT"
  printf 'sudoers=%s\n' "$SUDOERS_FILE"
  printf 'main_rules=%s\n' "$MAIN_RULES_FILE"
  printf 'main_rules_managed_block=%s\n' "$managed_state"
  printf 'managed_line=%s\n' "$MANAGED_LINE"
  printf '\n# BEGIN SUDOERS\n'
  render_sudoers
  printf '# END SUDOERS\n'
  printf '\n# BEGIN PF RULES\n'
  render_rules
  printf '# END PF RULES\n'
  printf '\nslots:\n'
  for ((i = 0; i < SLOTS; i++)); do
    group="$(group_name "$i")"
    gid=$((GID_BASE + i))
    port=$((PORT_BASE + i))
    printf '  %s group=%s gid=%s proxy_port=%s launcher=%s/slots/%s/chromium-launcher mode=02755\n' \
      "$(slot_id "$i")" "$group" "$gid" "$port" "$INSTALL_ROOT" "$(slot_id "$i")"
  done
  printf '\nroot_actions:\n'
  printf '  - back up existing installation, sudoers, main pf.conf, and active anchor rules\n'
  printf '  - create or reuse %s exact slot groups\n' "$SLOTS"
  printf '  - build and ad-hoc sign native helper tools as the target user; root only verifies and installs them\n'
  printf '  - install root-owned manifest, receipt, fwctl, allowlist, rules, launchers, and trust bundle\n'
  printf '  - install and validate exact-command sudoers\n'
  printf '  - idempotently add the managed load-anchor line to /etc/pf.conf without reload\n'
  printf '  - load only anchor %s for the current session\n' "$ANCHOR"
  printf 'execution_authorized:false\n'
}

source_bundle_sha256() {
  /usr/bin/python3 - "$1" <<'PY_SOURCE_BUNDLE_SHA256'
import hashlib
import os
import stat
import sys

root = sys.argv[1]
paths = set()
for name in (
    'run-firewall-root-canary.sh', 'firewall-fwctl.sh', 'rollback-firewall.sh',
    'dscl-group.sh', 'firewall-canary.mjs', 'firewall-lock-canary.mjs',
    'firewall-host-canary.mjs',
):
    paths.add(f'scripts/{name}')
paths.add('packages/host/package.json')
for name in ('build-firewall-tools.sh', 'setgid-chromium.c', 'gidcheck.c', 'sandbox-launch.mjs'):
    paths.add(f'packages/host/helper/{name}')


def add_tree(relative_root, suffix=None):
    absolute_root = os.path.join(root, relative_root)
    info = os.lstat(absolute_root)
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise SystemExit(f'error: source closure directory is unsafe: {relative_root}')
    for directory, directories, names in os.walk(absolute_root):
        directories.sort()
        names.sort()
        for name in directories:
            child = os.lstat(os.path.join(directory, name))
            if not stat.S_ISDIR(child.st_mode) or stat.S_ISLNK(child.st_mode):
                raise SystemExit(f'error: source closure contains a symlink directory: {os.path.join(directory, name)}')
        for name in names:
            if suffix is not None and not name.endswith(suffix):
                continue
            absolute = os.path.join(directory, name)
            relative = os.path.relpath(absolute, root).replace(os.sep, '/')
            paths.add(relative)


add_tree('packages/host/src', '.js')
add_tree('packages/host/helper/build/SandboxChromiumHelper.app')
add_tree('packages/host/test/firewall-canary-fixtures')
digest = hashlib.sha256()
for relative in sorted(paths):
    path = os.path.join(root, relative)
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise SystemExit(f'error: source closure file is unsafe: {relative}')
    file_digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            file_digest.update(chunk)
    digest.update(relative.encode('utf-8') + b'\0' + file_digest.hexdigest().encode('ascii') + b'\n')
print(digest.hexdigest())
PY_SOURCE_BUNDLE_SHA256
}

verify_trusted_source_bundle() {
  local actual
  actual="$(source_bundle_sha256 "$ROOT")" || die 'cannot compute trusted source bundle hash'
  [[ "$actual" == "$TRUSTED_SOURCE_BUNDLE_SHA256" ]] \
    || die "trusted source bundle hash mismatch: expected $TRUSTED_SOURCE_BUNDLE_SHA256, found $actual"
}

bootstrap_root_owned_installer() {
  local bootstrap_dir status
  bootstrap_dir="$(mktemp -d /var/tmp/dsh-agent-browser-bootstrap.XXXXXX)"
  case "$bootstrap_dir" in
    /var/tmp/dsh-agent-browser-bootstrap.*) ;;
    *) die "refusing unexpected bootstrap path: $bootstrap_dir" ;;
  esac
  if ! /usr/bin/python3 - "$ROOT" "$bootstrap_dir" "${BASH_SOURCE[0]}" <<'PY_BOOTSTRAP_SOURCE_BUNDLE'
import hashlib
import os
import shutil
import stat
import sys

source_root, destination_root, installer_self = sys.argv[1:]


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def copy_regular(source, destination, mode=None):
    source_fd = os.open(source, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    destination_fd = None
    directory_fd = None
    try:
        before = os.fstat(source_fd)
        if not stat.S_ISREG(before.st_mode):
            raise SystemExit(f'error: bootstrap source is not a regular non-symlink file: {source}')
        path_before = os.lstat(source)
        if (path_before.st_dev, path_before.st_ino) != (before.st_dev, before.st_ino):
            raise SystemExit(f'error: bootstrap source changed while opening: {source}')
        os.makedirs(os.path.dirname(destination), mode=0o755, exist_ok=True)
        directory_fd = os.open(os.path.dirname(destination), os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0))
        destination_fd = os.open(
            os.path.basename(destination),
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0),
            0o600,
            dir_fd=directory_fd,
        )
        source_digest = hashlib.sha256()
        with os.fdopen(source_fd, 'rb', closefd=False) as source_handle, os.fdopen(destination_fd, 'wb', closefd=False) as destination_handle:
            while True:
                chunk = source_handle.read(1024 * 1024)
                if not chunk:
                    break
                source_digest.update(chunk)
                destination_handle.write(chunk)
            destination_handle.flush()
            os.fsync(destination_fd)
        after = os.fstat(source_fd)
        metadata_fields = ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if any(getattr(before, field) != getattr(after, field) for field in metadata_fields):
            raise SystemExit(f'error: bootstrap source changed while copying: {source}')
        path_after = os.lstat(source)
        if (path_after.st_dev, path_after.st_ino) != (before.st_dev, before.st_ino):
            raise SystemExit(f'error: bootstrap source path changed while copying: {source}')
        selected_mode = mode if mode is not None else (0o755 if before.st_mode & 0o111 else 0o644)
        os.fchown(destination_fd, 0, 0)
        os.fchmod(destination_fd, selected_mode)
        os.lseek(destination_fd, 0, os.SEEK_SET)
        destination_digest = hashlib.sha256()
        with os.fdopen(destination_fd, 'rb', closefd=False) as destination_handle:
            for chunk in iter(lambda: destination_handle.read(1024 * 1024), b''):
                destination_digest.update(chunk)
        if source_digest.digest() != destination_digest.digest():
            raise SystemExit(f'error: bootstrap copy hash mismatch: {source}')
    finally:
        if destination_fd is not None:
            os.close(destination_fd)
        if directory_fd is not None:
            os.close(directory_fd)
        os.close(source_fd)


def copy_tree(source, destination):
    info = os.lstat(source)
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise SystemExit(f'error: bootstrap source is not a real directory: {source}')
    for directory, directories, names in os.walk(source):
        directories.sort()
        names.sort()
        for name in directories:
            child = os.lstat(os.path.join(directory, name))
            if not stat.S_ISDIR(child.st_mode) or stat.S_ISLNK(child.st_mode):
                raise SystemExit(f'error: bootstrap/trust source contains a symlink directory: {os.path.join(directory, name)}')
        relative = os.path.relpath(directory, source)
        target = destination if relative == '.' else os.path.join(destination, relative)
        os.makedirs(target, mode=0o755, exist_ok=True)
        for name in names:
            copy_regular(os.path.join(directory, name), os.path.join(target, name))


copy_regular(installer_self, os.path.join(destination_root, 'scripts', 'install-firewall.sh'), 0o644)
for name in (
    'run-firewall-root-canary.sh', 'firewall-fwctl.sh', 'rollback-firewall.sh',
    'dscl-group.sh', 'firewall-canary.mjs', 'firewall-lock-canary.mjs',
    'firewall-host-canary.mjs',
):
    selected_mode = 0o755 if name == 'dscl-group.sh' else 0o644
    copy_regular(os.path.join(source_root, 'scripts', name), os.path.join(destination_root, 'scripts', name), selected_mode)
copy_regular(
    os.path.join(source_root, 'packages', 'host', 'package.json'),
    os.path.join(destination_root, 'packages', 'host', 'package.json'),
    0o644,
)
copy_tree(os.path.join(source_root, 'packages', 'host', 'src'), os.path.join(destination_root, 'packages', 'host', 'src'))
for name in ('build-firewall-tools.sh', 'setgid-chromium.c', 'gidcheck.c', 'sandbox-launch.mjs'):
    copy_regular(
        os.path.join(source_root, 'packages', 'host', 'helper', name),
        os.path.join(destination_root, 'packages', 'host', 'helper', name),
        0o644,
    )
copy_tree(
    os.path.join(source_root, 'packages', 'host', 'helper', 'build', 'SandboxChromiumHelper.app'),
    os.path.join(destination_root, 'packages', 'host', 'helper', 'build', 'SandboxChromiumHelper.app'),
)
copy_tree(
    os.path.join(source_root, 'packages', 'host', 'test', 'firewall-canary-fixtures'),
    os.path.join(destination_root, 'packages', 'host', 'test', 'firewall-canary-fixtures'),
)
for directory, directories, names in os.walk(destination_root):
    os.chmod(directory, 0o755)
os.chmod(destination_root, 0o755)
PY_BOOTSTRAP_SOURCE_BUNDLE
  then
    rm -rf -- "$bootstrap_dir"
    die 'failed to copy and verify the root-owned installer bundle'
  fi
  if ! copied_hash="$(source_bundle_sha256 "$bootstrap_dir")"; then
    rm -rf -- "$bootstrap_dir"
    die 'failed to hash the root-owned installer bundle'
  fi
  if [[ "$copied_hash" != "$TRUSTED_SOURCE_BUNDLE_SHA256" ]]; then
    rm -rf -- "$bootstrap_dir"
    die "root-owned installer bundle hash mismatch: expected $TRUSTED_SOURCE_BUNDLE_SHA256, found $copied_hash"
  fi
  set +e
  /bin/bash "$bootstrap_dir/scripts/install-firewall.sh" "${FORWARD_ARGS[@]}"
  status=$?
  set -e
  case "$bootstrap_dir" in
    /var/tmp/dsh-agent-browser-bootstrap.*) rm -rf -- "$bootstrap_dir" ;;
    *) printf 'error: refusing to clean unexpected bootstrap path: %s\n' "$bootstrap_dir" >&2 ;;
  esac
  exit "$status"
}

verify_trusted_source_bundle
if ((EUID == 0 && DRY_RUN == 0 && BOOTSTRAP_MODE == 0)); then
  bootstrap_root_owned_installer
fi

check_anchor_reference
main_rules_managed_state >/dev/null
check_existing_layout
check_group
check_port

if ((DRY_RUN == 1)); then
  print_dry_run
  render_rules | "$PFCTL" -n -a "$ANCHOR" -f - >/dev/null
  exit 0
fi

((EUID == 0)) || die 'real installation requires root; re-run with sudo after reviewing --dry-run'
export PATH='/usr/bin:/bin:/usr/sbin:/sbin'
unset BASH_ENV ENV CDPATH PYTHONPATH PYTHONHOME TMPDIR TMP TEMP
[[ "$(uname -s)" == 'Darwin' ]] || die 'this installer supports macOS only'
[[ -f "$CHROMIUM_PATH" && -x "$CHROMIUM_PATH" ]] || die "Chromium executable is missing or not executable: $CHROMIUM_PATH"
CHROMIUM_REALPATH="$(/usr/bin/python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$CHROMIUM_PATH")"
[[ "$CHROMIUM_REALPATH" == /* ]] || die 'cannot resolve Chromium executable path'
[[ "$CHROMIUM_REALPATH" != *$'\n'* && "$CHROMIUM_REALPATH" != *$'\r'* && "$CHROMIUM_REALPATH" != *$'\t'* ]] \
  || die 'resolved Chromium path contains an unsafe character'
for required_command in uname awk install cp chown chmod visudo sudo mktemp date rm rmdir stat mv; do
  need_command "$required_command"
done
[[ -x "$PFCTL" ]] || die "pfctl not found at $PFCTL"

check_anchor_reference
main_rules_managed_state >/dev/null
check_group
check_port

if ((REINSTALLING == 1)); then
  require_installed_gidcheck
  scan_all_slot_gids "$INSTALL_ROOT/gidcheck" "installed reinstall pre-scan" \
    || die 'reinstall pre-scan failed; close all Agent Browser Sessions before retrying'
  /bin/bash "$FWCTL_SOURCE" --install-root "$INSTALL_ROOT" check-load --replace-owned \
    || die 'owned-anchor preflight failed; no installation mutation was performed'
else
  /bin/bash "$FWCTL_SOURCE" check-load \
    || die 'dedicated-anchor preflight failed; no installation mutation was performed'
fi

TMP_DIR="$(mktemp -d /var/tmp/dsh-agent-browser-install.XXXXXX)"
USER_BUILD_DIR="$(mktemp -d /var/tmp/dsh-agent-browser-user-build.XXXXXX)"
case "$USER_BUILD_DIR" in
  /var/tmp/dsh-agent-browser-user-build.*) ;;
  *) rm -rf -- "$TMP_DIR"; die "refusing unexpected user build path: $USER_BUILD_DIR" ;;
esac
if ! chown "$USER_UID:$USER_GID" "$USER_BUILD_DIR" || ! chmod 0700 "$USER_BUILD_DIR"; then
  rm -rf -- "$TMP_DIR" "$USER_BUILD_DIR"
  die 'cannot prepare target-user build directory'
fi
BACKUP_DIR="/var/backups/dsh-agent-browser/$(date +%Y%m%d%H%M%S)-$$"
readonly BACKUP_DIR
cleanup() {
  local status=$?
  case "$TMP_DIR" in
    /var/tmp/dsh-agent-browser-install.*)
      rm -rf -- "$TMP_DIR"
      ;;
    *)
      printf 'error: refusing to clean unexpected temp path: %s\n' "$TMP_DIR" >&2
      ;;
  esac
  case "$USER_BUILD_DIR" in
    /var/tmp/dsh-agent-browser-user-build.*)
      rm -rf -- "$USER_BUILD_DIR"
      ;;
    *)
      printf 'error: refusing to clean unexpected user build path: %s\n' "$USER_BUILD_DIR" >&2
      ;;
  esac
  if ((status != 0)) && [[ -n "${BACKUP_DIR:-}" ]]; then
    printf 'Installation backup: %s\n' "$BACKUP_DIR" >&2
  fi
  return "$status"
}
trap cleanup EXIT

install -d -o root -g wheel -m 0700 "$BACKUP_DIR"
if [[ -e "$INSTALL_ROOT" || -L "$INSTALL_ROOT" ]]; then
  [[ -d "$INSTALL_ROOT" && ! -L "$INSTALL_ROOT" ]] || die "unsafe install root: $INSTALL_ROOT"
  install -d -o root -g wheel -m 0700 "$BACKUP_DIR/usr/local/libexec"
  cp -Rp "$INSTALL_ROOT" "$BACKUP_DIR/usr/local/libexec/dsh-agent-browser"
fi
if [[ -e "$SUDOERS_FILE" || -L "$SUDOERS_FILE" ]]; then
  SUDOERS_EXISTED=1
  [[ -f "$SUDOERS_FILE" && ! -L "$SUDOERS_FILE" ]] || die "unsafe sudoers path: $SUDOERS_FILE"
  install -d -o root -g wheel -m 0700 "$BACKUP_DIR/etc/sudoers.d" || die 'cannot create sudoers backup directory'
  cp -p "$SUDOERS_FILE" "$BACKUP_DIR/etc/sudoers.d/dsh-agent-browser" || die 'cannot back up existing sudoers file'
fi
[[ -f "$MAIN_RULES_FILE" && ! -L "$MAIN_RULES_FILE" ]] || die "unsafe main rules path: $MAIN_RULES_FILE"
install -d -o root -g wheel -m 0700 "$BACKUP_DIR/etc"
cp -p "$MAIN_RULES_FILE" "$BACKUP_DIR/etc/pf.conf"
"$PFCTL" -s info > "$BACKUP_DIR/pf-info.before.txt"
"$PFCTL" -s References > "$BACKUP_DIR/pf-enable-stats.before.txt"
if ! "$PFCTL" -a "$ANCHOR" -s rules > "$BACKUP_DIR/pf-anchor-rules.before.txt" 2>/dev/null; then
  : > "$BACKUP_DIR/pf-anchor-rules.before.txt"
fi
remove_stale_attestation
write_chromium_identity

render_rules > "$TMP_DIR/pf-rules.conf"
printf '%s\n' "$CHROMIUM_REALPATH" > "$TMP_DIR/chromium-allowlist.txt"
render_sudoers > "$TMP_DIR/sudoers"
visudo -cf "$TMP_DIR/sudoers" >/dev/null
managed_state="$(write_main_rules_candidate "$TMP_DIR/pf.conf.candidate")"
"$PFCTL" -n -a "$ANCHOR" -f "$TMP_DIR/pf-rules.conf" >/dev/null

for ((i = 0; i < SLOTS; i++)); do
  slot="$(slot_id "$i")"
  gid=$((GID_BASE + i))
  output_dir="$USER_BUILD_DIR/$slot"
  run_as_target_user /bin/bash "$BUILD_SCRIPT" \
    --uid "$USER_UID" \
    --gid "$gid" \
    --allowlist "$INSTALL_ROOT/chromium-allowlist.txt" \
    --output-dir "$output_dir"
  [[ -f "$output_dir/chromium-launcher" && ! -L "$output_dir/chromium-launcher" ]] \
    || die "build did not produce a regular chromium-launcher for $slot"
  [[ -f "$output_dir/gidcheck" && ! -L "$output_dir/gidcheck" ]] \
    || die "build did not produce a regular gidcheck for $slot"
  [[ "$(stat -f '%u %Lp' "$output_dir/chromium-launcher")" == "$USER_UID 755" ]] \
    || die "staged launcher must be target-user-owned mode 0755 for $slot"
  [[ "$(stat -f '%u %Lp' "$output_dir/gidcheck")" == "$USER_UID 755" ]] \
    || die "staged gidcheck must be target-user-owned mode 0755 for $slot"
  run_as_target_user /usr/bin/codesign --verify --strict "$output_dir/chromium-launcher" \
    || die "staged launcher signature verification failed for $slot"
  run_as_target_user /usr/bin/codesign --verify --strict "$output_dir/gidcheck" \
    || die "staged gidcheck signature verification failed for $slot"
done
check_port
scan_all_slot_gids "$USER_BUILD_DIR/ab-00/gidcheck" "staged pre-install" \
  || die 'staged gidcheck pre-scan failed; close every process using a planned numeric gid before installing'

/usr/bin/python3 - \
  "$ROOT" "$TMP_DIR/root-canary-staging" "$TMP_DIR/root-canary-wrapper.sh" \
  "$TMP_DIR/script-hashes.json" "$INSTALLED_RUNNER" "$INSTALLED_INSTALLER" \
  "$ROOT_CANARY_WRAPPER" "$CANARY_BUNDLE_ROOT" "$SOURCE_BUNDLE_ROOT" "$TRUSTED_SOURCE_BUNDLE_SHA256" <<'PY_BUILD_TRUST_BUNDLE'
import hashlib
import json
import os
import shutil
import stat
import sys
from datetime import datetime, timezone

(
    source_root, staging_root, wrapper_output, hashes_output,
    installed_runner, installed_installer, wrapper_path, canary_bundle_root, source_bundle_root,
    trusted_source_bundle_sha256,
) = sys.argv[1:]
for value in (source_root, installed_runner, installed_installer, wrapper_path, canary_bundle_root, source_bundle_root):
    if not isinstance(value, str) or not os.path.isabs(value) or any(char in value for char in ('\0', '\n', '\r', '\t')):
        raise SystemExit('error: trust bundle path is unsafe')


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def copy_regular(source, destination, mode=None):
    source_fd = os.open(source, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    destination_fd = None
    directory_fd = None
    try:
        before = os.fstat(source_fd)
        if not stat.S_ISREG(before.st_mode):
            raise SystemExit(f'error: trust bundle source is not a regular non-symlink file: {source}')
        path_before = os.lstat(source)
        if (path_before.st_dev, path_before.st_ino) != (before.st_dev, before.st_ino):
            raise SystemExit(f'error: trust bundle source changed while opening: {source}')
        os.makedirs(os.path.dirname(destination), mode=0o755, exist_ok=True)
        directory_fd = os.open(os.path.dirname(destination), os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0))
        destination_fd = os.open(
            os.path.basename(destination),
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0),
            0o600,
            dir_fd=directory_fd,
        )
        source_digest = hashlib.sha256()
        with os.fdopen(source_fd, 'rb', closefd=False) as source_handle, os.fdopen(destination_fd, 'wb', closefd=False) as destination_handle:
            while True:
                chunk = source_handle.read(1024 * 1024)
                if not chunk:
                    break
                source_digest.update(chunk)
                destination_handle.write(chunk)
            destination_handle.flush()
            os.fsync(destination_fd)
        after = os.fstat(source_fd)
        metadata_fields = ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        if any(getattr(before, field) != getattr(after, field) for field in metadata_fields):
            raise SystemExit(f'error: trust bundle source changed while copying: {source}')
        path_after = os.lstat(source)
        if (path_after.st_dev, path_after.st_ino) != (before.st_dev, before.st_ino):
            raise SystemExit(f'error: trust bundle source path changed while copying: {source}')
        selected_mode = mode if mode is not None else (0o755 if before.st_mode & 0o111 else 0o644)
        os.fchown(destination_fd, 0, 0)
        os.fchmod(destination_fd, selected_mode)
        os.lseek(destination_fd, 0, os.SEEK_SET)
        destination_digest = hashlib.sha256()
        with os.fdopen(destination_fd, 'rb', closefd=False) as destination_handle:
            for chunk in iter(lambda: destination_handle.read(1024 * 1024), b''):
                destination_digest.update(chunk)
        if source_digest.digest() != destination_digest.digest():
            raise SystemExit(f'error: trust bundle copy hash mismatch: {source}')
    finally:
        if destination_fd is not None:
            os.close(destination_fd)
        if directory_fd is not None:
            os.close(directory_fd)
        os.close(source_fd)


def copy_tree(source, destination):
    info = os.lstat(source)
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise SystemExit(f'error: trust bundle source is not a real directory: {source}')
    for directory, directories, names in os.walk(source):
        directories.sort()
        names.sort()
        for name in directories:
            child = os.lstat(os.path.join(directory, name))
            if not stat.S_ISDIR(child.st_mode) or stat.S_ISLNK(child.st_mode):
                raise SystemExit(f'error: bootstrap/trust source contains a symlink directory: {os.path.join(directory, name)}')
        relative_directory = os.path.relpath(directory, source)
        target_directory = destination if relative_directory == '.' else os.path.join(destination, relative_directory)
        os.makedirs(target_directory, mode=0o755, exist_ok=True)
        for name in names:
            source_file = os.path.join(directory, name)
            target_file = os.path.join(target_directory, name)
            copy_regular(source_file, target_file)


os.makedirs(staging_root, mode=0o755, exist_ok=True)
for name in ('firewall-canary.mjs', 'firewall-lock-canary.mjs', 'firewall-host-canary.mjs'):
    copy_regular(os.path.join(source_root, 'scripts', name), os.path.join(staging_root, 'scripts', name), 0o644)
copy_regular(
    os.path.join(source_root, 'packages', 'host', 'package.json'),
    os.path.join(staging_root, 'packages', 'host', 'package.json'),
    0o644,
)
copy_tree(os.path.join(source_root, 'packages', 'host', 'src'), os.path.join(staging_root, 'packages', 'host', 'src'))
copy_regular(
    os.path.join(source_root, 'packages', 'host', 'helper', 'sandbox-launch.mjs'),
    os.path.join(staging_root, 'packages', 'host', 'helper', 'sandbox-launch.mjs'),
    0o644,
)
copy_tree(
    os.path.join(source_root, 'packages', 'host', 'helper', 'build', 'SandboxChromiumHelper.app'),
    os.path.join(staging_root, 'packages', 'host', 'helper', 'build', 'SandboxChromiumHelper.app'),
)
copy_tree(
    os.path.join(source_root, 'packages', 'host', 'test', 'firewall-canary-fixtures'),
    os.path.join(staging_root, 'packages', 'host', 'test', 'firewall-canary-fixtures'),
)

source_bundle_staging = os.path.join(os.path.dirname(staging_root), 'root-canary-source')
os.makedirs(source_bundle_staging, mode=0o755, exist_ok=True)
copy_regular(os.path.join(source_root, 'scripts', 'install-firewall.sh'), os.path.join(source_bundle_staging, 'scripts', 'install-firewall.sh'), 0o644)
for name in (
    'run-firewall-root-canary.sh', 'firewall-fwctl.sh', 'rollback-firewall.sh',
    'dscl-group.sh', 'firewall-canary.mjs', 'firewall-lock-canary.mjs',
    'firewall-host-canary.mjs',
):
    selected_mode = 0o755 if name == 'dscl-group.sh' else 0o644
    copy_regular(os.path.join(source_root, 'scripts', name), os.path.join(source_bundle_staging, 'scripts', name), selected_mode)
copy_regular(
    os.path.join(source_root, 'packages', 'host', 'package.json'),
    os.path.join(source_bundle_staging, 'packages', 'host', 'package.json'),
    0o644,
)
copy_tree(os.path.join(source_root, 'packages', 'host', 'src'), os.path.join(source_bundle_staging, 'packages', 'host', 'src'))
for name in ('build-firewall-tools.sh', 'setgid-chromium.c', 'gidcheck.c', 'sandbox-launch.mjs'):
    copy_regular(
        os.path.join(source_root, 'packages', 'host', 'helper', name),
        os.path.join(source_bundle_staging, 'packages', 'host', 'helper', name),
        0o644,
    )
copy_tree(
    os.path.join(source_root, 'packages', 'host', 'helper', 'build', 'SandboxChromiumHelper.app'),
    os.path.join(source_bundle_staging, 'packages', 'host', 'helper', 'build', 'SandboxChromiumHelper.app'),
)
copy_tree(
    os.path.join(source_root, 'packages', 'host', 'test', 'firewall-canary-fixtures'),
    os.path.join(source_bundle_staging, 'packages', 'host', 'test', 'firewall-canary-fixtures'),
)

bundle_digest = hashlib.sha256()
for directory, directories, names in os.walk(staging_root):
    directories.sort()
    names.sort()
    for name in names:
        path = os.path.join(directory, name)
        relative = os.path.relpath(path, staging_root).replace(os.sep, '/')
        info = os.lstat(path)
        if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
            raise SystemExit(f'error: staged canary bundle contains a non-regular file: {relative}')
        bundle_digest.update(relative.encode('utf-8') + b'\0' + sha256(path).encode('ascii') + b'\n')
canary_bundle_sha256 = bundle_digest.hexdigest()

wrapper = f'''#!/bin/sh
set -eu
: "${{SUDO_USER:?run the root canary wrapper through sudo}}"
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
exec /usr/bin/env -i PATH="$PATH" HOME=/var/root USER=root LOGNAME=root SUDO_USER="$SUDO_USER" \\
  /bin/bash --noprofile --norc {installed_runner} "$@"
'''
with open(wrapper_output, 'w', encoding='utf-8') as handle:
    handle.write(wrapper)
os.chmod(wrapper_output, 0o755)

runner_source = os.path.join(source_bundle_staging, 'scripts', 'run-firewall-root-canary.sh')
installer_source = os.path.join(source_bundle_staging, 'scripts', 'install-firewall.sh')
script_hashes = {
    'schemaVersion': 1,
    'createdAt': datetime.now(timezone.utc).isoformat(),
    'sourceRoot': source_bundle_root,
    'runnerPath': installed_runner,
    'runnerSha256': sha256(runner_source),
    'installerPath': installed_installer,
    'installerSha256': sha256(installer_source),
    'sourceBundleSha256': trusted_source_bundle_sha256,
    'canaryBundleRoot': canary_bundle_root,
    'canaryBundleSha256': canary_bundle_sha256,
}
with open(hashes_output, 'w', encoding='utf-8') as handle:
    json.dump(script_hashes, handle, ensure_ascii=False, indent=2, sort_keys=True)
    handle.write('\n')
os.chmod(hashes_output, 0o644)
print(canary_bundle_sha256)
PY_BUILD_TRUST_BUNDLE

/usr/bin/python3 - \
  "$TMP_DIR/install-receipt.json" \
  "$INSTALL_ROOT" \
  "$SUDOERS_FILE" \
  "$ANCHOR" \
  "$BACKUP_DIR" \
  "$SLOTS" \
  "$GID_BASE" \
  "$USER_NAME" \
  "$USER_UID" \
  "$TMP_DIR/root-canary-staging" \
  "$CANARY_BUNDLE_ROOT" \
  "$TMP_DIR/root-canary-source" \
  "$SOURCE_BUNDLE_ROOT" <<'PY'
import json
import os
import sys

(
    receipt_path, install_root, sudoers_file, anchor, backup_dir,
    slots_raw, gid_raw, target_user, target_uid_raw, staging_source, canary_bundle_root,
    source_bundle_staging, source_bundle_root,
) = sys.argv[1:]
slots = int(slots_raw)
gid_base = int(gid_raw)
target_uid = int(target_uid_raw)
receipt_paths = [
    {'path': install_root, 'type': 'dir'},
    {'path': os.path.join(install_root, 'slots'), 'type': 'dir'},
    {'path': os.path.join(install_root, 'fwctl'), 'type': 'file'},
    {'path': os.path.join(install_root, 'gidcheck'), 'type': 'file'},
    {'path': os.path.join(install_root, 'chromium-allowlist.txt'), 'type': 'file'},
    {'path': os.path.join(install_root, 'chromium-identity.json'), 'type': 'file'},
    {'path': os.path.join(install_root, 'pf-rules.conf'), 'type': 'file'},
    {'path': os.path.join(install_root, 'manifest.json'), 'type': 'file'},
    {'path': os.path.join(install_root, 'install-receipt.json'), 'type': 'file'},
    {'path': os.path.join(install_root, 'root-canary-attestation.json'), 'type': 'file'},
    {'path': os.path.join(install_root, 'root-canary-runner.sh'), 'type': 'file'},
    {'path': os.path.join(install_root, 'install-firewall.sh'), 'type': 'file'},
    {'path': os.path.join(install_root, 'script-hashes.json'), 'type': 'file'},
    {'path': os.path.join(install_root, 'root-canary-wrapper.sh'), 'type': 'file'},
    {'path': sudoers_file, 'type': 'file'},
]
for directory, directories, names in os.walk(staging_source):
    directories.sort()
    names.sort()
    relative_directory = os.path.relpath(directory, staging_source)
    destination_directory = canary_bundle_root if relative_directory == '.' else os.path.join(canary_bundle_root, relative_directory)
    receipt_paths.append({'path': destination_directory, 'type': 'dir'})
    for name in names:
        receipt_paths.append({'path': os.path.join(destination_directory, name), 'type': 'file'})
for directory, directories, names in os.walk(source_bundle_staging):
    directories.sort()
    names.sort()
    relative_directory = os.path.relpath(directory, source_bundle_staging)
    destination_directory = source_bundle_root if relative_directory == '.' else os.path.join(source_bundle_root, relative_directory)
    receipt_paths.append({'path': destination_directory, 'type': 'dir'})
    for name in names:
        receipt_paths.append({'path': os.path.join(destination_directory, name), 'type': 'file'})
receipt_groups = []
for index in range(slots):
    slot_id = f'ab-{index:02d}'
    group = f'dsh-ab-{index:02d}'
    gid = gid_base + index
    slot_dir = os.path.join(install_root, 'slots', slot_id)
    receipt_paths.append({'path': slot_dir, 'type': 'dir'})
    receipt_paths.append({'path': os.path.join(slot_dir, 'chromium-launcher'), 'type': 'file'})
    receipt_groups.append({'name': group, 'gid': gid})
receipt = {
    'version': 1,
    'anchor': anchor,
    'targetUser': {'name': target_user, 'uid': target_uid},
    'mainRules': {
        'path': '/etc/pf.conf',
        'managedBlock': anchor,
        'backup': os.path.join(backup_dir, 'etc', 'pf.conf'),
        'installed': True,
    },
    'paths': receipt_paths,
    'groups': receipt_groups,
}
with open(receipt_path, 'w', encoding='utf-8') as handle:
    json.dump(receipt, handle, indent=2, sort_keys=True)
    handle.write('\n')
PY

if ((REINSTALLING == 1)); then
  quarantine_existing_launch_artifacts
  scan_all_slot_gids "$INSTALL_ROOT/gidcheck" "post-launcher-removal reinstall" \
    || die "post-launcher-removal reinstall scan failed; previous runtime remains disabled in $BACKUP_DIR/disabled-runtime; close all Agent Browser Sessions and retry rollback"
fi

install -d -o root -g wheel -m 0755 "$INSTALL_ROOT" || die 'cannot create installation root'
publish_json_file "$TMP_DIR/install-receipt.json" "$RECEIPT_FILE" 0644
publish_json_file "$TMP_DIR/chromium-identity.json" "$CHROMIUM_IDENTITY" 0644
install -d -o root -g wheel -m 0755 "$INSTALL_ROOT/slots" || die 'cannot create installation slots directory'
install -o root -g wheel -m 0755 "$RUNNER_SOURCE" "$INSTALLED_RUNNER" || die 'cannot install root-owned canary runner'
install -o root -g wheel -m 0644 "$INSTALLER_SOURCE" "$INSTALLED_INSTALLER" || die 'cannot install root-owned installer copy'
install -o root -g wheel -m 0755 "$TMP_DIR/root-canary-wrapper.sh" "$ROOT_CANARY_WRAPPER" || die 'cannot install root-owned canary wrapper'
/usr/bin/python3 - "$TMP_DIR/root-canary-staging" "$CANARY_BUNDLE_ROOT" "$TMP_DIR/root-canary-source" "$SOURCE_BUNDLE_ROOT" "$TMP_DIR/script-hashes.json" <<'PY_INSTALL_TRUST_BUNDLE'
import hashlib
import json
import os
import shutil
import stat
import sys

source_root, destination_root, source_bundle, source_bundle_destination, hashes_path = sys.argv[1:]
for source, destination, expected_name in (
    (source_root, destination_root, 'root-canary-staging'),
    (source_bundle, source_bundle_destination, 'root-canary-source'),
):
    if not os.path.isabs(destination) or os.path.basename(destination) != expected_name:
        raise SystemExit(f'error: refusing unexpected bundle destination: {destination}')
    if os.path.lexists(destination):
        info = os.lstat(destination)
        if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != 0:
            raise SystemExit(f'error: existing bundle destination is unsafe: {destination}')
        shutil.rmtree(destination)
    shutil.copytree(source, destination)
    for directory, directories, names in os.walk(destination):
        os.chown(directory, 0, 0)
        os.chmod(directory, 0o755)
        for name in names:
            path = os.path.join(directory, name)
            info = os.lstat(path)
            if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
                raise SystemExit(f'error: installed bundle contains a non-regular file: {path}')
            os.chown(path, 0, 0)
            os.chmod(path, 0o755 if info.st_mode & 0o111 else 0o644)


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


bundle_digest = hashlib.sha256()
for directory, directories, names in os.walk(destination_root):
    directories.sort()
    names.sort()
    for name in names:
        path = os.path.join(directory, name)
        relative = os.path.relpath(path, destination_root).replace(os.sep, '/')
        bundle_digest.update(relative.encode('utf-8') + b'\0' + sha256(path).encode('ascii') + b'\n')
with open(hashes_path, 'r', encoding='utf-8') as handle:
    hashes = json.load(handle)
if bundle_digest.hexdigest() != hashes['canaryBundleSha256']:
    raise SystemExit('error: installed canary bundle hash mismatch')
for key, path in (
    ('runnerSha256', hashes['runnerPath']),
    ('installerSha256', hashes['installerPath']),
    ('runnerSha256', os.path.join(source_bundle_destination, 'scripts', 'run-firewall-root-canary.sh')),
    ('installerSha256', os.path.join(source_bundle_destination, 'scripts', 'install-firewall.sh')),
):
    if sha256(path) != hashes[key]:
        raise SystemExit(f'error: installed {key} mismatch')
PY_INSTALL_TRUST_BUNDLE
publish_json_file "$TMP_DIR/script-hashes.json" "$SCRIPT_HASHES_FILE" 0644

for ((i = 0; i < SLOTS; i++)); do
  group="$(group_name "$i")"
  gid=$((GID_BASE + i))
  if existing="$("$DSCL_GROUP_HELPER" read "$group" PrimaryGroupID)"; then
    existing_gid="$(printf '%s\n' "$existing" | awk 'NR == 1 { print $2 }')"
    [[ "$existing_gid" == "$gid" ]] || die "group $group changed during installation; gid $existing_gid, expected $gid"
    if ! membership="$("$DSCL_GROUP_HELPER" read "$group" GroupMembership)"; then
      die "cannot reread GroupMembership for group $group during installation"
    fi
    members="${membership#*:}"
    [[ -z "${members//[[:space:]]/}" ]] || die "group $group gained non-empty membership during installation: $members"
  else
    status=$?
    ((status == 10)) || die "cannot classify group $group before creation (dscl status $status)"
    dscl . -create "/Groups/$group" PrimaryGroupID "$gid" || die "cannot create group $group with gid $gid"
    dscl . -create "/Groups/$group" RealName "DSH Agent Browser $(slot_id "$i")" || die "cannot set RealName for group $group"
    dscl . -create "/Groups/$group" Password '*' || die "cannot set Password for group $group"
    existing="$("$DSCL_GROUP_HELPER" read "$group" PrimaryGroupID)" || die "cannot verify group $group after creation"
    existing_gid="$(printf '%s\n' "$existing" | awk 'NR == 1 { print $2 }')"
    [[ "$existing_gid" == "$gid" ]] || die "group $group has gid $existing_gid after creation, expected $gid"
    membership="$("$DSCL_GROUP_HELPER" read "$group" GroupMembership)" || die "cannot verify GroupMembership for group $group after creation"
    members="${membership#*:}"
    [[ -z "${members//[[:space:]]/}" ]] || die "group $group has non-empty membership after creation: $members"
  fi
done

install -o root -g wheel -m 0755 "$FWCTL_SOURCE" "$INSTALL_ROOT/fwctl" || die 'cannot install fwctl'
install -o root -g wheel -m 0755 "$USER_BUILD_DIR/ab-00/gidcheck" "$INSTALL_ROOT/gidcheck" || die 'cannot install gidcheck'
install -o root -g wheel -m 0644 "$TMP_DIR/chromium-allowlist.txt" "$INSTALL_ROOT/chromium-allowlist.txt" || die 'cannot install Chromium allowlist'
install -o root -g wheel -m 0644 "$TMP_DIR/pf-rules.conf" "$INSTALL_ROOT/pf-rules.conf" || die 'cannot install PF rules'

for ((i = 0; i < SLOTS; i++)); do
  slot="$(slot_id "$i")"
  gid=$((GID_BASE + i))
  slot_dir="$INSTALL_ROOT/slots/$slot"
  install -d -o root -g "$gid" -m 0755 "$slot_dir" || die "cannot create slot directory for $slot"
  install -o root -g "$gid" -m 02755 "$USER_BUILD_DIR/$slot/chromium-launcher" "$slot_dir/chromium-launcher" || die "cannot install launcher for $slot"
  chown root:"$gid" "$slot_dir/chromium-launcher" || die "cannot set launcher group for $slot"
  chmod 02755 "$slot_dir/chromium-launcher" || die "cannot set launcher mode for $slot"
  run_as_target_user /usr/bin/codesign --verify --strict "$slot_dir/chromium-launcher" \
    || die "launcher signature verification failed for $slot"
  launcher_metadata="$(stat -f '%u %g %Lp' "$slot_dir/chromium-launcher")" || die "cannot stat launcher for $slot"
  [[ "$launcher_metadata" == "0 $gid 2755" ]] || die "launcher metadata verification failed for $slot: $launcher_metadata"
done

chmod 0755 "$INSTALL_ROOT/gidcheck" || die 'cannot set gidcheck mode'
run_as_target_user /usr/bin/codesign --verify --strict "$INSTALL_ROOT/gidcheck" \
  || die 'gidcheck signature verification failed'

/usr/bin/python3 - \
  "$TMP_DIR/manifest.json" \
  "$INSTALL_ROOT" \
  "$ANCHOR" \
  "$SLOTS" \
  "$GID_BASE" \
  "$PORT_BASE" <<'PY'
import hashlib
import json
import os
import sys

manifest_path, install_root, anchor, slots_raw, gid_raw, port_raw = sys.argv[1:]
slots = int(slots_raw)
gid_base = int(gid_raw)
port_base = int(port_raw)


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


manifest_slots = []
for index in range(slots):
    slot_id = f'ab-{index:02d}'
    gid = gid_base + index
    port = port_base + index
    launcher = os.path.join(install_root, 'slots', slot_id, 'chromium-launcher')
    manifest_slots.append({
        'id': slot_id,
        'group': f'dsh-ab-{index:02d}',
        'gid': gid,
        'proxyPort': port,
        'launcher': launcher,
        'launcherSha256': sha256(launcher),
    })
manifest = {
    'version': 1,
    'anchor': anchor,
    'fwctl': os.path.join(install_root, 'fwctl'),
    'gidcheck': os.path.join(install_root, 'gidcheck'),
    'allowlist': os.path.join(install_root, 'chromium-allowlist.txt'),
    'slots': manifest_slots,
}
with open(manifest_path, 'w', encoding='utf-8') as handle:
    json.dump(manifest, handle, indent=2, sort_keys=True)
    handle.write('\n')
PY

install_sudoers_candidate "$TMP_DIR/sudoers" "$BACKUP_DIR/etc/sudoers.d/dsh-agent-browser" "$SUDOERS_EXISTED"
publish_json_file "$TMP_DIR/manifest.json" "$INSTALL_ROOT/manifest.json" 0644

"$PFCTL" -n -f "$TMP_DIR/pf.conf.candidate" >/dev/null
if [[ "$managed_state" == 'absent' ]]; then
  install_main_rules_candidate "$TMP_DIR/pf.conf.candidate" "$BACKUP_DIR/etc/pf.conf"
else
  "$PFCTL" -n -f "$MAIN_RULES_FILE" >/dev/null
fi
final_main_rules_state="$(main_rules_managed_state)"
[[ "$final_main_rules_state" == 'present' ]] || die 'managed anchor block is not present after installation; persistence is not established'

if ((REINSTALLING == 1)); then
  "$INSTALL_ROOT/fwctl" load --replace-owned || die 'fwctl failed to load the owned anchor during reinstall'
else
  "$INSTALL_ROOT/fwctl" load || die 'fwctl failed to load the dedicated anchor'
fi
"$INSTALL_ROOT/fwctl" validate || die 'fwctl validation failed after anchor load'
if ! status_json="$("$INSTALL_ROOT/fwctl" status)"; then
  die 'cannot read fwctl status after anchor load; firewall enforcement is unverified'
fi
if ! printf '%s\n' "$status_json" | /usr/bin/python3 -c 'import json, sys; data = json.load(sys.stdin); raise SystemExit(0 if data.get("valid") is True and data.get("pfEnabled") is True and data.get("mainRulesReference") is True and data.get("anchorReferenced") is True else 1)'; then
  die 'PF is not enabled or the dedicated anchor is not actively referenced after load; firewall is not enforced'
fi

if ! user_status_json="$(/usr/bin/sudo -n -u "$USER_NAME" -- /usr/bin/sudo -n -- "$INSTALL_ROOT/fwctl" status)"; then
  printf 'Rollback command: sudo /bin/bash %q\n' "$ROOT/scripts/rollback-firewall.sh" >&2
  die 'target-user NOPASSWD verification failed for fwctl status'
fi
if ! printf '%s\n' "$user_status_json" | /usr/bin/python3 -c 'import json, sys; data = json.load(sys.stdin); raise SystemExit(0 if data.get("valid") is True and data.get("pfEnabled") is True and data.get("mainRulesReference") is True and data.get("anchorReferenced") is True else 1)'; then
  printf 'Rollback command: sudo /bin/bash %q\n' "$ROOT/scripts/rollback-firewall.sh" >&2
  die 'target-user NOPASSWD verification returned invalid fwctl status JSON'
fi
if ! user_verify_install_json="$(/usr/bin/sudo -n -u "$USER_NAME" -- /usr/bin/sudo -n -- "$INSTALL_ROOT/fwctl" verify-install)"; then
  printf 'Rollback command: sudo /bin/bash %q\n' "$ROOT/scripts/rollback-firewall.sh" >&2
  die 'target-user NOPASSWD verification failed for fwctl verify-install'
fi
if ! printf '%s\n' "$user_verify_install_json" | /usr/bin/python3 -c 'import json, sys; data = json.load(sys.stdin); checks = data.get("checks") if isinstance(data, dict) else None; raise SystemExit(0 if data.get("valid") is True and isinstance(checks, dict) and all(checks.get(key) is True for key in ("manifest", "receipt", "sudoers", "launchers")) else 1)'; then
  printf 'Rollback command: sudo /bin/bash %q\n' "$ROOT/scripts/rollback-firewall.sh" >&2
  die 'target-user NOPASSWD verification returned invalid fwctl verify-install JSON'
fi
if ! user_slot_json="$(/usr/bin/sudo -n -u "$USER_NAME" -- /usr/bin/sudo -n -- "$INSTALL_ROOT/fwctl" check-slot ab-00)"; then
  printf 'Rollback command: sudo /bin/bash %q\n' "$ROOT/scripts/rollback-firewall.sh" >&2
  die 'target-user NOPASSWD verification failed for fwctl check-slot ab-00'
fi
if ! printf '%s\n' "$user_slot_json" | /usr/bin/python3 -c 'import json, sys; data = json.load(sys.stdin); slot = data.get("slot") if isinstance(data, dict) else None; checks = data.get("checks") if isinstance(data, dict) else None; raise SystemExit(0 if data.get("valid") is True and isinstance(slot, dict) and slot.get("id") == "ab-00" and isinstance(checks, dict) and all(checks.get(key) is True for key in ("group", "launcher", "hash", "rules")) else 1)'; then
  printf 'Rollback command: sudo /bin/bash %q\n' "$ROOT/scripts/rollback-firewall.sh" >&2
  die 'target-user NOPASSWD verification returned invalid fwctl check-slot JSON'
fi

printf '%s\n' "$status_json"
printf '\nInstallation complete. Backup: %s\n' "$BACKUP_DIR"
printf 'Next, run the canaries as %s (not root):\n' "$USER_NAME"
printf '  node %q --slot ab-00 --chromium %q\n' "$ROOT/scripts/firewall-canary.mjs" "$CHROMIUM_REALPATH"
printf '  node %q\n' "$ROOT/scripts/firewall-lock-canary.mjs"
printf '  node %q --chromium %q\n' "$ROOT/scripts/firewall-host-canary.mjs" "$CHROMIUM_REALPATH"
printf 'Rollback command: sudo /bin/bash %q\n' "$ROOT/scripts/rollback-firewall.sh"
