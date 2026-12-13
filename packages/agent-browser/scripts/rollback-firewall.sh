#!/bin/bash
set -euo pipefail
umask 077

if ((EUID == 0)); then
  export PATH='/usr/bin:/bin:/usr/sbin:/sbin'
  unset BASH_ENV ENV CDPATH PYTHONPATH PYTHONHOME TMPDIR TMP TEMP
fi

DRY_RUN=0
RECEIPT='/usr/local/libexec/dsh-agent-browser/install-receipt.json'
readonly ANCHOR='com.apple/dsh-agent-browser'
readonly INSTALL_ROOT='/usr/local/libexec/dsh-agent-browser'
readonly SUDOERS_FILE='/etc/sudoers.d/dsh-agent-browser'
readonly PFCTL='/sbin/pfctl'
readonly GIDCHECK="$INSTALL_ROOT/gidcheck"
readonly ATTESTATION_FILE="$INSTALL_ROOT/root-canary-attestation.json"
readonly MAIN_RULES_FILE='/etc/pf.conf'
readonly MANAGED_BEGIN='# BEGIN DSH AGENT BROWSER MANAGED ANCHOR'
readonly MANAGED_END='# END DSH AGENT BROWSER MANAGED ANCHOR'
readonly MANAGED_LINE='load anchor "com.apple/dsh-agent-browser" from "/usr/local/libexec/dsh-agent-browser/pf-rules.conf"'

SCRIPT_DIR="${BASH_SOURCE[0]%/*}"
[[ "$SCRIPT_DIR" != "${BASH_SOURCE[0]}" ]] || SCRIPT_DIR='.'
SCRIPT_DIR="$(cd -- "$SCRIPT_DIR" && pwd -P)"
readonly SCRIPT_DIR
readonly DSCL_GROUP_HELPER="$SCRIPT_DIR/dscl-group.sh"

usage() {
  cat <<'EOF'
Usage: rollback-firewall.sh [--dry-run] [--manifest PATH]

Default manifest: /usr/local/libexec/dsh-agent-browser/install-receipt.json
Dry-run validates and prints the exact deletion plan without changing the system.
EOF
}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

while (($# > 0)); do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --manifest)
      (($# >= 2)) || die '--manifest requires a path'
      RECEIPT="$2"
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

[[ -f "$RECEIPT" && ! -L "$RECEIPT" ]] || die "installation receipt is missing or unsafe: $RECEIPT"
[[ -f "$DSCL_GROUP_HELPER" && ! -L "$DSCL_GROUP_HELPER" ]] || die "missing or unsafe dscl group helper: $DSCL_GROUP_HELPER"
if ((EUID == 0)); then
  receipt_metadata="$(/usr/bin/stat -f '%u %Lp' "$RECEIPT")"
  [[ "$receipt_metadata" == '0 644' ]] || die "installation receipt must be root-owned mode 0644: $RECEIPT"
fi

records="$(/usr/bin/python3 - "$RECEIPT" <<'PY'
import json
import os
import re
import sys

receipt_path = sys.argv[1]
anchor = 'com.apple/dsh-agent-browser'
install_root = '/usr/local/libexec/dsh-agent-browser'
sudoers_file = '/etc/sudoers.d/dsh-agent-browser'
install_root_real = os.path.realpath(install_root)
sudoers_real = os.path.realpath(sudoers_file)
sudoers_aliases = {sudoers_file, sudoers_real}


def fail(message):
    print(f'error: {message}', file=sys.stderr)
    raise SystemExit(1)


try:
    with open(receipt_path, 'r', encoding='utf-8') as handle:
        receipt = json.load(handle)
except (OSError, ValueError) as error:
    fail(f'cannot read installation receipt: {error}')

if not isinstance(receipt, dict) or set(receipt) not in (
    {'version', 'anchor', 'paths', 'groups'},
    {'version', 'anchor', 'mainRules', 'paths', 'groups'},
    {'version', 'anchor', 'targetUser', 'paths', 'groups'},
    {'version', 'anchor', 'targetUser', 'mainRules', 'paths', 'groups'},
):
    fail('installation receipt schema is invalid')
if receipt.get('version') != 1:
    fail('installation receipt version must be 1')
if receipt.get('anchor') != anchor:
    fail('installation receipt anchor is invalid')
target_user = receipt.get('targetUser')
if target_user is not None:
    if not isinstance(target_user, dict) or set(target_user) != {'name', 'uid'}:
        fail('installation receipt targetUser is invalid')
    if not isinstance(target_user.get('name'), str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_-]*', target_user['name']):
        fail('installation receipt targetUser name is invalid')
    if not isinstance(target_user.get('uid'), int) or isinstance(target_user.get('uid'), bool) or target_user['uid'] == 0:
        fail('installation receipt targetUser uid is invalid')

paths = receipt.get('paths')
groups = receipt.get('groups')
if not isinstance(paths, list) or not isinstance(groups, list):
    fail('installation receipt paths and groups must be arrays')
if not paths or not groups:
    fail('installation receipt paths and groups must not be empty')

seen_paths = set()
validated_paths = []
for entry in paths:
    if not isinstance(entry, dict) or set(entry) != {'path', 'type'}:
        fail('installation receipt path entry is invalid')
    path = entry['path']
    kind = entry['type']
    if not isinstance(path, str) or not os.path.isabs(path) or any(char in path for char in ('\0', '\n', '\r', '\t')):
        fail('installation receipt contains an unsafe path')
    if kind not in {'file', 'dir'}:
        fail('installation receipt contains an invalid path type')
    if path in seen_paths:
        fail(f'installation receipt contains a duplicate path: {path}')
    seen_paths.add(path)

    resolved = os.path.realpath(path)
    if path in sudoers_aliases:
        if resolved != sudoers_real or os.path.islink(path):
            fail(f'unsafe sudoers path: {path}')
    else:
        if resolved != os.path.abspath(path):
            fail(f'path contains a symlink or non-canonical component: {path}')
        try:
            inside = os.path.commonpath([install_root_real, resolved]) == install_root_real
        except ValueError:
            inside = False
        if not inside:
            fail(f'path is outside the approved installation roots: {path}')
    validated_paths.append((kind, resolved))

for kind, path in validated_paths:
    if kind == 'file':
        if os.path.lexists(path) and not os.path.isfile(path):
            fail(f'file path is not a regular file: {path}')
        continue
    if not os.path.lexists(path):
        continue
    if not os.path.isdir(path):
        fail(f'directory path is not a directory: {path}')
    for name in os.listdir(path):
        child = os.path.join(path, name)
        if child not in seen_paths:
            fail(f'directory contains unlisted content: {child}')

seen_groups = set()
validated_groups = []
for entry in groups:
    if not isinstance(entry, dict) or set(entry) != {'name', 'gid'}:
        fail('installation receipt group entry is invalid')
    name = entry['name']
    gid = entry['gid']
    if not isinstance(name, str) or not re.fullmatch(r'dsh-ab-[0-9]{2}', name):
        fail(f'unsafe group name: {name}')
    if not isinstance(gid, int) or isinstance(gid, bool) or not (1 <= gid <= 2147483647):
        fail(f'invalid gid for group: {name}')
    if name in seen_groups or gid in {item[1] for item in validated_groups}:
        fail(f'duplicate group name or gid: {name}')
    seen_groups.add(name)
    validated_groups.append((name, gid))

main_rules = receipt.get('mainRules')
if main_rules is not None:
    if not isinstance(main_rules, dict) or set(main_rules) != {'path', 'managedBlock', 'backup', 'installed'}:
        fail('installation receipt mainRules entry is invalid')
    if main_rules.get('path') != '/etc/pf.conf' or main_rules.get('managedBlock') != anchor or main_rules.get('installed') is not True:
        fail('installation receipt mainRules target is invalid')
    backup = main_rules.get('backup')
    if not isinstance(backup, str) or not os.path.isabs(backup) or any(char in backup for char in ('\0', '\n', '\r', '\t')):
        fail('installation receipt mainRules backup path is invalid')
    backup_root = os.path.realpath('/var/backups/dsh-agent-browser')
    if os.path.commonpath([backup_root, os.path.realpath(backup)]) != backup_root:
        fail('installation receipt mainRules backup is outside the approved backup root')

for kind, path in sorted((item for item in validated_paths if item[0] == 'file'), key=lambda item: item[1]):
    print(f'file\t{path}')
for kind, path in sorted((item for item in validated_paths if item[0] == 'dir'), key=lambda item: item[1].count(os.sep), reverse=True):
    print(f'dir\t{path}')
for name, gid in validated_groups:
    print(f'group\t{name}\t{gid}')
if target_user is not None:
    print(f'target_user\t{target_user["name"]}\t{target_user["uid"]}')
if main_rules is not None:
    print(f'main_rules\t{main_rules["backup"]}')
PY
)"

TARGET_USER=''
TARGET_UID=''
while IFS=$'\t' read -r kind first second; do
  [[ "$kind" == 'target_user' ]] || continue
  TARGET_USER="$first"
  TARGET_UID="$second"
done <<< "$records"

main_rules_marker_state() {
  /usr/bin/python3 - "$MAIN_RULES_FILE" "$MANAGED_BEGIN" "$MANAGED_END" "$MANAGED_LINE" <<'PY'
import os
import re
import stat
import sys

path, begin, end, line = sys.argv[1:]
try:
    info = os.lstat(path)
except OSError as error:
    raise SystemExit(f'error: cannot stat main rules: {error}')
if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o644:
    raise SystemExit('error: main rules must be a root-owned regular non-symlink file with mode 0644')
try:
    with open(path, 'r', encoding='utf-8') as handle:
        text = handle.read()
except OSError as error:
    raise SystemExit(f'error: cannot read main rules: {error}')
begin_count = text.count(begin)
end_count = text.count(end)
if begin_count == 0 and end_count == 0:
    print('absent')
    raise SystemExit(0)
if begin_count != 1 or end_count != 1:
    raise SystemExit('error: managed anchor markers are duplicated or incomplete')
start = text.find(begin)
stop = text.find(end, start + len(begin))
block = f'{begin}\n{line}\n{end}'
if stop < 0 or text[start:stop + len(end)] != block:
    raise SystemExit('error: managed anchor block has unexpected content')
if text[start:] not in (block, block + '\n'):
    raise SystemExit('error: managed anchor block is not at EOF')
if not re.search(r'^[ \t]*anchor[ \t]+"com\.apple/\*"[ \t]*$', text[:start], re.MULTILINE):
    raise SystemExit('error: managed anchor block is not after the com.apple/* reference')
print('present')
PY
}

resolve_safe_path() {
  /usr/bin/python3 - "$1" <<'PY'
import os
import stat
import sys

path = sys.argv[1]
install_root = '/usr/local/libexec/dsh-agent-browser'
sudoers_file = '/etc/sudoers.d/dsh-agent-browser'
attestation_file = '/usr/local/libexec/dsh-agent-browser/root-canary-attestation.json'
resolved = os.path.realpath(path)
if path in {sudoers_file, os.path.realpath(sudoers_file)}:
    if resolved != os.path.realpath(sudoers_file) or os.path.islink(path):
        raise SystemExit(f'error: unsafe sudoers path: {path}')
else:
    if resolved != os.path.abspath(path):
        raise SystemExit(f'error: path changed or contains a symlink: {path}')
    if os.path.commonpath([os.path.realpath(install_root), resolved]) != os.path.realpath(install_root):
        raise SystemExit(f'error: path is outside the approved installation roots: {path}')
if os.path.lexists(path):
    info = os.lstat(path)
    if info.st_uid != 0:
        raise SystemExit(f'error: existing path is not root-owned: {path}')
    if path == attestation_file and (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o644):
        raise SystemExit(f'error: root canary attestation must be a regular file with mode 0644: {path}')
print(resolved)
PY
}

verify_group() {
  local name="$1"
  local expected_gid="$2"
  local existing existing_gid membership members status
  VERIFIED_GROUP_ABSENT=0
  if existing="$("$DSCL_GROUP_HELPER" read "$name" PrimaryGroupID)"; then
    existing_gid="$(printf '%s\n' "$existing" | awk 'NR == 1 { print $2 }')"
    [[ "$existing_gid" == "$expected_gid" ]] || die "group $name has gid $existing_gid, expected $expected_gid"
  else
    status=$?
    if ((status == 10)); then
      VERIFIED_GROUP_ABSENT=1
      return 0
    fi
    die "cannot read group $name PrimaryGroupID; refusing rollback (dscl status $status)"
  fi
  if ! membership="$("$DSCL_GROUP_HELPER" read "$name" GroupMembership)"; then
    status=$?
    if ((status == 10)); then
      VERIFIED_GROUP_ABSENT=1
      return 0
    fi
    die "cannot read GroupMembership for group $name; refusing rollback (dscl status $status)"
  fi
  members="${membership#*:}"
  [[ -z "${members//[[:space:]]/}" ]] || die "group $name has non-empty membership; refusing rollback: $members"
}

delete_group() {
  local name="$1"
  local expected_gid="$2"
  local status
  verify_group "$name" "$expected_gid"
  ((VERIFIED_GROUP_ABSENT == 0)) || return 0
  if "$DSCL_GROUP_HELPER" delete "$name"; then
    if "$DSCL_GROUP_HELPER" read "$name" PrimaryGroupID >/dev/null; then
      die "group $name still exists after deletion"
    else
      status=$?
      ((status == 10)) || die "cannot verify group $name absence after deletion (dscl status $status)"
    fi
  else
    status=$?
    ((status == 10)) && return 0
    die "cannot delete group $name (dscl status $status)"
  fi
}

scan_all_slot_gids() {
  local checker="$1"
  local phase="$2"
  local kind name gid report
  [[ -f "$checker" && ! -L "$checker" && -x "$checker" ]] || die "gidcheck is missing or unsafe for $phase: $checker"
  [[ -n "$TARGET_USER" && "$TARGET_UID" =~ ^[1-9][0-9]*$ ]] \
    || die 'receipt targetUser is required before gidcheck can run; root will not execute it'
  [[ "$(/usr/bin/id -u "$TARGET_USER")" == "$TARGET_UID" ]] \
    || die 'receipt targetUser uid does not match the current account'
  while IFS=$'\t' read -r kind name gid; do
    [[ "$kind" == 'group' ]] || continue
    if ! report="$(/usr/bin/sudo -n -u "$TARGET_USER" -- /usr/bin/env -i \
      'HOME=/tmp' "USER=$TARGET_USER" "LOGNAME=$TARGET_USER" \
      'PATH=/usr/bin:/bin:/usr/sbin:/sbin' 'TMPDIR=/tmp' \
      "$checker" --gid "$gid" --json)"; then
      printf '%s\n' "$report" >&2
      printf 'error: %s found matching or unverifiable processes for gid %s\n' "$phase" "$gid" >&2
      return 1
    fi
    if ! printf '%s\n' "$report" | /usr/bin/python3 -c 'import json, sys; report = json.load(sys.stdin); expected = int(sys.argv[1]); raise SystemExit(0 if report.get("ok") is True and report.get("expected_gid") == expected and report.get("processes") == [] and report.get("unverifiable_pids") == 0 else 1)' "$gid"; then
      printf '%s\n' "$report" >&2
      printf 'error: %s could not prove gid %s is process-free\n' "$phase" "$gid" >&2
      return 1
    fi
  done <<< "$records"
}

remove_launch_artifacts() {
  local kind path resolved
  local removed=0
  while IFS=$'\t' read -r kind path; do
    [[ "$kind" == 'file' ]] || continue
    case "$path" in
      "$INSTALL_ROOT/manifest.json"|"$INSTALL_ROOT/root-canary-attestation.json"|"$INSTALL_ROOT/chromium-identity.json"|"$INSTALL_ROOT/root-canary-runner.sh"|"$INSTALL_ROOT/install-firewall.sh"|"$INSTALL_ROOT/root-canary-wrapper.sh"|"$INSTALL_ROOT/script-hashes.json"|"$INSTALL_ROOT"/slots/*/chromium-launcher)
        if [[ -e "$path" || -L "$path" ]]; then
          resolved="$(resolve_safe_path "$path")"
          [[ ! -L "$resolved" ]] || die "refusing to delete symlink: $resolved"
          rm -f -- "$resolved" || die "cannot unlink launch artifact: $resolved"
          removed=$((removed + 1))
        fi
        ;;
    esac
  done <<< "$records"

  if [[ -e "$INSTALL_ROOT/manifest.json" || -L "$INSTALL_ROOT/manifest.json" ]]; then
    die 'manifest remains after launch-artifact removal'
  fi
  for path in "$INSTALL_ROOT"/slots/*/chromium-launcher; do
    [[ -e "$path" || -L "$path" ]] || continue
    die "launcher remains after launch-artifact removal: $path"
  done
  printf 'Removed %s receipt-listed launch artifacts; gidcheck retained for second scan.\n' "$removed"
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

remove_main_rules_managed_block() {
  local receipt_backup="$1"
  local candidate state backup_dir staging restore
  candidate="$(mktemp /var/tmp/dsh-agent-browser-rollback-pf.XXXXXX)"
  case "$candidate" in
    /var/tmp/dsh-agent-browser-rollback-pf.*) ;;
    *) die "refusing unexpected rollback temp path: $candidate" ;;
  esac
  if ! state="$(/usr/bin/python3 - "$MAIN_RULES_FILE" "$candidate" "$MANAGED_BEGIN" "$MANAGED_END" "$MANAGED_LINE" <<'PY'
import os
import re
import stat
import sys

source, destination, begin, end, line = sys.argv[1:]
try:
    info = os.lstat(source)
except OSError as error:
    raise SystemExit(f'error: cannot stat main rules: {error}')
if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o644:
    raise SystemExit('error: main rules must be a root-owned regular non-symlink file with mode 0644')
try:
    with open(source, 'r', encoding='utf-8') as handle:
        text = handle.read()
except OSError as error:
    raise SystemExit(f'error: cannot read main rules: {error}')
begin_count = text.count(begin)
end_count = text.count(end)
block = f'{begin}\n{line}\n{end}'
if begin_count == 0 and end_count == 0:
    updated = text
    state = 'absent'
elif begin_count == 1 and end_count == 1:
    start = text.find(begin)
    stop = text.find(end, start + len(begin))
    if stop < 0 or text[start:stop + len(end)] != block:
        raise SystemExit('error: managed anchor block has unexpected content')
    if text[start:] not in (block, block + '\n'):
        raise SystemExit('error: managed anchor block is not at EOF')
    if not re.search(r'^[ \t]*anchor[ \t]+"com\.apple/\*"[ \t]*$', text[:start], re.MULTILINE):
        raise SystemExit('error: managed anchor block is not after the com.apple/* reference')
    before = text[:start]
    after = text[stop + len(end):]
    if before.endswith('\n') and after.startswith('\n'):
        after = after[1:]
    updated = before + after
    state = 'removed'
else:
    raise SystemExit('error: managed anchor markers are duplicated or incomplete')
with open(destination, 'w', encoding='utf-8') as handle:
    handle.write(updated)
print(state)
PY
)"; then
    rm -f -- "$candidate"
    die 'cannot prepare main rules rollback candidate'
  fi
  if [[ "$state" == 'removed' ]]; then
    if ! "$PFCTL" -n -f "$candidate" >/dev/null; then
      rm -f -- "$candidate"
      die 'main rules rollback candidate failed syntax validation'
    fi
    backup_dir="/var/backups/dsh-agent-browser/rollback-main-rules-$(date +%Y%m%d%H%M%S)-$$"
    if ! install -d -o root -g wheel -m 0700 "$backup_dir" || ! cp -p -- "$MAIN_RULES_FILE" "$backup_dir/pf.conf"; then
      rm -f -- "$candidate"
      die 'cannot back up main rules before rollback'
    fi
    staging="$(mktemp /etc/.pf.conf.dsh-rollback.XXXXXX)"
    case "$staging" in
      /etc/.pf.conf.dsh-rollback.*) ;;
      *) rm -f -- "$candidate"; die "refusing unexpected main rules staging path: $staging" ;;
    esac
    if ! cp -- "$candidate" "$staging" || ! chown root:wheel "$staging" || ! chmod 0644 "$staging"; then
      rm -f -- "$candidate" "$staging"
      die 'cannot prepare main rules rollback staging file'
    fi
    if ! "$PFCTL" -n -f "$staging" >/dev/null; then
      rm -f -- "$candidate" "$staging"
      die 'main rules rollback staging file failed syntax validation'
    fi
    if ! fsync_file "$staging"; then
      rm -f -- "$candidate" "$staging"
      die 'cannot fsync main rules rollback staging file'
    fi
    if ! mv -f -- "$staging" "$MAIN_RULES_FILE"; then
      rm -f -- "$candidate" "$staging"
      die 'cannot atomically install main rules rollback candidate'
    fi
    if ! "$PFCTL" -n -f "$MAIN_RULES_FILE" >/dev/null; then
      if ! restore="$(mktemp /etc/.pf.conf.dsh-rollback-restore.XXXXXX)"; then
        rm -f -- "$candidate"
        die "cannot create main rules restore file; backup: $backup_dir/pf.conf"
      fi
      case "$restore" in
        /etc/.pf.conf.dsh-rollback-restore.*) ;;
        *) die "refusing unexpected main rules restore path: $restore" ;;
      esac
      if cp -p -- "$backup_dir/pf.conf" "$restore" && chown root:wheel "$restore" && chmod 0644 "$restore" && fsync_file "$restore" && mv -f -- "$restore" "$MAIN_RULES_FILE"; then
        "$PFCTL" -n -f "$MAIN_RULES_FILE" >/dev/null || true
        rm -f -- "$candidate"
        die "main rules validation failed after rollback write; restored backup: $backup_dir/pf.conf"
      fi
      rm -f -- "$candidate" "$restore"
      die "main rules validation failed after rollback write and restore failed; backup: $backup_dir/pf.conf"
    fi
    printf 'Removed managed anchor from %s; rollback backup: %s; install backup: %s\n' \
      "$MAIN_RULES_FILE" "$backup_dir/pf.conf" "$receipt_backup"
  else
    if ! "$PFCTL" -n -f "$MAIN_RULES_FILE" >/dev/null; then
      rm -f -- "$candidate"
      die 'main rules failed syntax validation while managed block was absent'
    fi
    printf 'Managed anchor already absent from %s; install backup: %s\n' "$MAIN_RULES_FILE" "$receipt_backup"
  fi
  rm -f -- "$candidate"
}

gidcheck_scan_plan() {
  GIDCHECK_USABLE=0
  GIDCHECK_METADATA='missing'
  MANIFEST_PRESENT=0
  LAUNCHER_PRESENT=0
  if [[ -f "$GIDCHECK" && ! -L "$GIDCHECK" && -x "$GIDCHECK" ]]; then
    GIDCHECK_METADATA="$(/usr/bin/stat -f '%u %Lp' "$GIDCHECK")"
    [[ "$GIDCHECK_METADATA" == '0 755' ]] && GIDCHECK_USABLE=1
  fi
  [[ -e "$INSTALL_ROOT/manifest.json" || -L "$INSTALL_ROOT/manifest.json" ]] && MANIFEST_PRESENT=1
  local kind path
  while IFS=$'\t' read -r kind path; do
    [[ "$kind" == 'file' ]] || continue
    case "$path" in
      "$INSTALL_ROOT"/slots/*/chromium-launcher)
        [[ -e "$path" || -L "$path" ]] && LAUNCHER_PRESENT=1
        ;;
    esac
  done <<< "$records"
  if ((GIDCHECK_USABLE == 1)); then
    GID_SCAN_PLAN='required'
  elif ((MANIFEST_PRESENT == 0 && LAUNCHER_PRESENT == 0)); then
    GID_SCAN_PLAN='skipped_no_manifest_no_launcher'
  else
    GID_SCAN_PLAN='blocked_missing_or_unsafe_gidcheck'
  fi
}

has_main_rules_record=0
while IFS=$'\t' read -r kind first second; do
  [[ "$kind" == 'main_rules' ]] || continue
  has_main_rules_record=1
done <<< "$records"
main_rules_state="$(main_rules_marker_state)"
if ((has_main_rules_record == 0)) && [[ "$main_rules_state" != 'absent' ]]; then
  die 'managed anchor block exists but the receipt has no mainRules authorization; refusing rollback'
fi

gidcheck_scan_plan
if ((DRY_RUN == 1)); then
  printf 'DSH Agent Browser firewall rollback dry-run\n'
  printf 'receipt=%s\nanchor=%s\ngidcheck_scan=%s\n' "$RECEIPT" "$ANCHOR" "$GID_SCAN_PLAN"
  printf 'deletion_plan:\n'
  while IFS=$'\t' read -r kind first second; do
    case "$kind" in
      file|dir)
        printf '  %s %s\n' "$kind" "$first"
        ;;
      group)
        printf '  group name=%s gid=%s\n' "$first" "$second"
        ;;
      target_user)
        printf '  target_user name=%s uid=%s\n' "$first" "$second"
        ;;
      main_rules)
        printf '  main_rules remove_managed_block backup=%s\n' "$first"
        ;;
      *)
        die "invalid deletion record: $kind"
        ;;
    esac
  done <<< "$records"
  printf 'execution_authorized:false\n'
  exit 0
fi

((EUID == 0)) || die 'rollback requires root; run the exact command printed by the installer'
export PATH='/usr/bin:/bin:/usr/sbin:/sbin'
unset BASH_ENV ENV CDPATH PYTHONPATH PYTHONHOME TMPDIR TMP TEMP
[[ "$(uname -s)" == 'Darwin' ]] || die 'this rollback supports macOS only'
[[ -x "$PFCTL" ]] || die "pfctl not found at $PFCTL"
for required_command in dscl awk grep install cp date rm rmdir mktemp mv; do
  command -v "$required_command" >/dev/null 2>&1 || die "required command not found: $required_command"
done

gidcheck_scan_plan
GIDCHECK_SCAN="$GIDCHECK"
SKIP_GID_SCAN=0
case "$GID_SCAN_PLAN" in
  required)
    ;;
  skipped_no_manifest_no_launcher)
    SKIP_GID_SCAN=1
    ;;
  blocked_missing_or_unsafe_gidcheck)
    die 'installed gidcheck is missing or unsafe while manifest/launchers exist; cannot prove slot gids are process-free. Recover a verified root-owned gidcheck from the install backup before rollback.'
    ;;
  *)
    die "unknown gidcheck scan plan: $GID_SCAN_PLAN"
    ;;
esac

while IFS=$'\t' read -r kind first second; do
  [[ "$kind" == 'group' ]] || continue
  verify_group "$first" "$second"
done <<< "$records"

while IFS=$'\t' read -r kind path; do
  [[ "$kind" == 'file' || "$kind" == 'dir' ]] || continue
  resolve_safe_path "$path" >/dev/null
done <<< "$records"

if ((SKIP_GID_SCAN == 0)); then
  scan_all_slot_gids "$GIDCHECK_SCAN" "pre-mutation rollback" \
    || die 'pre-mutation gid scan failed; close all Agent Browser Sessions before rollback'
fi

rollback_receipt_backup="/var/backups/dsh-agent-browser/rollback-$(date +%Y%m%d%H%M%S)-$$.json"
install -d -o root -g wheel -m 0700 "${rollback_receipt_backup%/*}" || die 'cannot create rollback receipt backup directory'
cp -p -- "$RECEIPT" "$rollback_receipt_backup" || die 'cannot back up installation receipt before rollback'
chown root:wheel "$rollback_receipt_backup" || die 'cannot set rollback receipt backup ownership'
chmod 0644 "$rollback_receipt_backup" || die 'cannot set rollback receipt backup mode'
printf 'Receipt backup: %s\n' "$rollback_receipt_backup"
printf 'Retry command: /bin/bash %q --manifest %q\n' "${BASH_SOURCE[0]}" "$rollback_receipt_backup"

if ((SKIP_GID_SCAN == 1)); then
  proof_dir='/var/backups/dsh-agent-browser'
  proof_file="$proof_dir/rollback-gidcheck-skip-$(date +%Y%m%d%H%M%S)-$$.json"
  install -d -o root -g wheel -m 0700 "$proof_dir" || die 'cannot create gidcheck skip proof directory'
  /usr/bin/python3 - "$proof_file" "$RECEIPT" "$rollback_receipt_backup" "$GIDCHECK_METADATA" <<'PY'
import json, sys
path, receipt, receipt_backup, metadata = sys.argv[1:]
data = {
    'reason': 'installer-order invariant: gidcheck is installed before any launcher; no manifest or launcher is present',
    'proofLimitation': 'This does not prove historical partial state is process-free.',
    'phase': 'post_receipt_backup_pre_launcher_removal',
    'receipt': receipt,
    'receiptBackup': receipt_backup,
    'installedGidcheckMetadata': metadata,
    'manifestPresent': False,
    'launcherPresent': False,
    'gidScan': 'skipped_no_manifest_no_launcher',
    'runtimeMutationPerformedBeforeProof': False,
}
with open(path, 'w', encoding='utf-8') as handle:
    json.dump(data, handle, indent=2, sort_keys=True)
    handle.write('\n')
PY
  chown root:wheel "$proof_file" || die 'cannot set gidcheck skip proof ownership'
  chmod 0600 "$proof_file" || die 'cannot set gidcheck skip proof mode'
  printf 'No manifest or launcher exists; skipping gid scan under the installer-order invariant. Evidence: %s\n' "$proof_file" >&2
fi

remove_launch_artifacts

if ((SKIP_GID_SCAN == 1)); then
  /usr/bin/python3 - "$proof_file" <<'PY'
import json, sys
path = sys.argv[1]
with open(path, 'r', encoding='utf-8') as handle:
    data = json.load(handle)
data['phase'] = 'post_launcher_removal'
data['postLauncherRemoval'] = {'manifestPresent': False, 'launcherPresent': False}
with open(path, 'w', encoding='utf-8') as handle:
    json.dump(data, handle, indent=2, sort_keys=True)
    handle.write('\n')
PY
  chmod 0600 "$proof_file" || die 'cannot restore gidcheck skip proof mode'
else
  if ! scan_all_slot_gids "$GIDCHECK_SCAN" "post-launcher-removal rollback"; then
    printf 'Retry command: /bin/bash %q --manifest %q\n' "${BASH_SOURCE[0]}" "$rollback_receipt_backup" >&2
    die 'post-launcher-removal gid scan failed; partial deletion retained anchor, groups, and gidcheck for retry'
  fi
fi

main_rules_backup=''
while IFS=$'\t' read -r kind first second; do
  [[ "$kind" == 'main_rules' ]] || continue
  main_rules_backup="$second"
done <<< "$records"
if [[ -n "$main_rules_backup" ]]; then
  remove_main_rules_managed_block "$main_rules_backup"
fi

while IFS=$'\t' read -r kind path; do
  [[ "$kind" == 'file' ]] || continue
  [[ "$path" != "$INSTALL_ROOT/install-receipt.json" && "$path" != "$GIDCHECK" ]] || continue
  resolved="$(resolve_safe_path "$path")"
  [[ ! -L "$resolved" ]] || die "refusing to delete symlink: $resolved"
  rm -f -- "$resolved" || die "cannot delete receipt-listed file: $resolved"
done <<< "$records"

while IFS=$'\t' read -r kind name gid; do
  [[ "$kind" == 'group' ]] || continue
  delete_group "$name" "$gid"
done <<< "$records"

while IFS=$'\t' read -r kind path; do
  [[ "$kind" == 'dir' ]] || continue
  [[ "$path" != "$INSTALL_ROOT" ]] || continue
  resolved="$(resolve_safe_path "$path")"
  [[ ! -L "$resolved" ]] || die "refusing to delete symlink: $resolved"
  if [[ -d "$resolved" ]]; then
    rmdir -- "$resolved" || die "cannot remove receipt-listed directory: $resolved"
  fi
done <<< "$records"

"$PFCTL" -a "$ANCHOR" -F rules || die 'cannot clear dedicated anchor rules during rollback'
remaining="$("$PFCTL" -a "$ANCHOR" -s rules 2>/dev/null)" || die 'cannot verify dedicated anchor after rollback'
[[ -z "$remaining" ]] || die 'dedicated anchor is not empty after rollback'

if grep -Fqx -- "$GIDCHECK" <(printf '%s\n' "$records" | awk -F '\t' '$1 == "file" { print $2 }'); then
  resolved="$(resolve_safe_path "$GIDCHECK")"
  [[ ! -L "$resolved" ]] || die "refusing to delete symlink: $resolved"
  rm -f -- "$resolved" || die "cannot delete gidcheck: $resolved"
fi

if grep -Fqx -- "$INSTALL_ROOT/install-receipt.json" <(printf '%s\n' "$records" | awk -F '\t' '$1 == "file" { print $2 }'); then
  resolved="$(resolve_safe_path "$INSTALL_ROOT/install-receipt.json")"
  [[ ! -L "$resolved" ]] || die "refusing to delete symlink: $resolved"
  rm -f -- "$resolved" || die "cannot delete installation receipt: $resolved"
fi

if grep -Fqx -- "$INSTALL_ROOT" <(printf '%s\n' "$records" | awk -F '\t' '$1 == "dir" { print $2 }'); then
  resolved="$(resolve_safe_path "$INSTALL_ROOT")"
  [[ ! -L "$resolved" ]] || die "refusing to delete symlink: $resolved"
  if [[ -d "$resolved" ]]; then
    rmdir -- "$resolved" || die "cannot remove installation root: $resolved"
  fi
fi

remaining="$("$PFCTL" -a "$ANCHOR" -s rules 2>/dev/null)" || die 'cannot perform final dedicated anchor verification'
[[ -z "$remaining" ]] || die 'dedicated anchor is not empty after rollback'
printf 'Rollback complete. Only receipt-listed paths and groups were removed.\n'
