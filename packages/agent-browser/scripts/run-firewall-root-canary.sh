#!/bin/bash
set -euo pipefail
umask 077
ORIGINAL_SUDO_USER="${SUDO_USER:-}"

if ((EUID == 0)); then
  export PATH='/usr/bin:/bin:/usr/sbin:/sbin'
  export HOME='/var/root'
  IFS=$' \t\n'
  unset BASH_ENV ENV CDPATH PYTHONPATH PYTHONHOME PYTHONSTARTUP PYTHONUSERBASE PYTHONINSPECT \
    TMPDIR TMP TEMP NODE_BIN NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH \
    DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH GLOBIGNORE
fi

DRY_RUN=0
CANARIES_ONLY=0
STATUS_ONLY=0
PREFLIGHT_ONLY=0
CHROMIUM_PATH=''
CANDIDATE_PATH=''
USER_NAME=''
REPORT_ROOT="${DSH_FIREWALL_REPORT_ROOT:-$HOME/.dsh/reports}"

readonly INSTALL_ROOT='/usr/local/libexec/dsh-agent-browser'
readonly MANIFEST="$INSTALL_ROOT/manifest.json"
readonly RECEIPT="$INSTALL_ROOT/install-receipt.json"
readonly ATTESTATION="$INSTALL_ROOT/root-canary-attestation.json"
readonly SCRIPT_HASHES="$INSTALL_ROOT/script-hashes.json"
readonly EVIDENCE_BASE='/var/backups/dsh-agent-browser'
readonly SUDO_BIN='/usr/bin/sudo'
readonly ENV_BIN='/usr/bin/env'
readonly PYTHON_BIN='/usr/bin/python3'
readonly LSOF_BIN='/usr/sbin/lsof'
readonly DSCL_BIN='/usr/bin/dscl'
readonly SOCKETFILTERFW_BIN='/usr/libexec/ApplicationFirewall/socketfilterfw'
readonly PRODUCTION_PACKAGE="${DSH_AGENT_BROWSER_PRODUCTION_PACKAGE:-$HOME/.dsh/profiles/web/node_modules/codex-for-dsh-agent-browser/package.json}"
readonly MAIN_RULES_FILE='/etc/pf.conf'
readonly MANAGED_BEGIN='# BEGIN DSH AGENT BROWSER MANAGED ANCHOR'
readonly MANAGED_END='# END DSH AGENT BROWSER MANAGED ANCHOR'
readonly MANAGED_LINE='load anchor "com.apple/dsh-agent-browser" from "/usr/local/libexec/dsh-agent-browser/pf-rules.conf"'
readonly CANARY_TIMEOUT_SECONDS=180

SCRIPT_DIR="${BASH_SOURCE[0]%/*}"
[[ "$SCRIPT_DIR" != "${BASH_SOURCE[0]}" ]] || SCRIPT_DIR='.'
SCRIPT_DIR="$(cd -- "$SCRIPT_DIR" && pwd -P)"
INSTALLED_RUNNER=0
ROOT=''
CANARY_BUNDLE_ROOT="$INSTALL_ROOT/root-canary-staging"
if [[ "$SCRIPT_DIR" == "$INSTALL_ROOT" ]]; then
  INSTALLED_RUNNER=1
else
  ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
fi

NODE_BIN=''
for candidate_node in /usr/local/bin/node /opt/homebrew/bin/node /usr/bin/node; do
  if [[ -x "$candidate_node" ]]; then
    NODE_BIN="$candidate_node"
    break
  fi
done

file_sha256() {
  "$PYTHON_BIN" - "$1" <<'PY_SHA256'
import hashlib
import sys

digest = hashlib.sha256()
with open(sys.argv[1], 'rb') as handle:
    for chunk in iter(lambda: handle.read(1024 * 1024), b''):
        digest.update(chunk)
print(digest.hexdigest())
PY_SHA256
}

candidate_sha256() {
  "$PYTHON_BIN" - "$1" <<'PY_CANDIDATE_SHA256'
import hashlib
import os
import stat
import sys

path = sys.argv[1]
flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
fd = os.open(path, flags)
try:
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        raise SystemExit('error: candidate must be a regular non-symlink file')
    digest = hashlib.sha256()
    with os.fdopen(fd, 'rb', closefd=False) as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    print(digest.hexdigest())
finally:
    os.close(fd)
PY_CANDIDATE_SHA256
}

write_chromium_identity_file() {
  local output="$1" chromium="$2" canonical team_identifier authority chromium_sha256 codesign_info
  canonical="$("$PYTHON_BIN" - "$chromium" <<'PY_CHROMIUM_REALPATH'
import os
import sys
print(os.path.realpath(sys.argv[1]))
PY_CHROMIUM_REALPATH
)" || return 1
  codesign_info="$("$SUDO_BIN" -n -u "$USER_NAME" -- "$ENV_BIN" -i \
    'HOME=/tmp' "USER=$USER_NAME" "LOGNAME=$USER_NAME" \
    'PATH=/usr/bin:/bin:/usr/sbin:/sbin' 'TMPDIR=/tmp' \
    /usr/bin/codesign -dv --verbose=4 "$canonical" 2>&1)" || return 1
  team_identifier="$(printf '%s\n' "$codesign_info" | awk -F= '/^TeamIdentifier=/{print substr($0, index($0, "=") + 1); exit}')"
  authority="$(printf '%s\n' "$codesign_info" | awk -F= '/^Authority=/{print substr($0, index($0, "=") + 1); exit}')"
  [[ -n "$team_identifier" && "$team_identifier" != 'not set' && -n "$authority" ]] || return 1
  chromium_sha256="$("$PYTHON_BIN" - "$canonical" <<'PY_CHROMIUM_IDENTITY_SHA256'
import hashlib
import os
import stat
import sys

fd = os.open(sys.argv[1], os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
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
PY_CHROMIUM_IDENTITY_SHA256
)" || return 1
  "$PYTHON_BIN" - "$output" "$canonical" "$chromium_sha256" "$team_identifier" "$authority" <<'PY_CHROMIUM_IDENTITY_WRITE'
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
os.chmod(output, 0o600)
PY_CHROMIUM_IDENTITY_WRITE
}

load_root_script_hashes() {
  local verification_output
  verification_output="$("$PYTHON_BIN" - \
    "$SCRIPT_HASHES" "${BASH_SOURCE[0]}" "$INSTALL_ROOT/root-canary-runner.sh" \
    "$INSTALL_ROOT/install-firewall.sh" "$INSTALL_ROOT/root-canary-staging" <<'PY_VERIFY_SCRIPT_HASHES'
import hashlib
import json
import os
import re
import stat
import sys

manifest_path, self_path, installed_runner, installed_installer, canary_bundle_root = sys.argv[1:]
sha_pattern = re.compile(r'[0-9a-f]{64}')


def sha256(path):
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(path, flags)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f'not a regular file: {path}')
        digest = hashlib.sha256()
        with os.fdopen(fd, 'rb', closefd=False) as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b''):
                digest.update(chunk)
        return digest.hexdigest()
    finally:
        os.close(fd)


try:
    info = os.lstat(manifest_path)
    if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o644:
        raise ValueError('script-hashes.json must be root-owned mode 0644')
    with open(manifest_path, 'r', encoding='utf-8') as handle:
        manifest = json.load(handle)
    if not isinstance(manifest, dict) or manifest.get('schemaVersion') != 1:
        raise ValueError('script-hashes.json schemaVersion must be 1')
    source_root = manifest.get('sourceRoot')
    if not isinstance(source_root, str) or not os.path.isabs(source_root) or any(char in source_root for char in ('\0', '\n', '\r', '\t')):
        raise ValueError('script-hashes.json sourceRoot is invalid')
    source_info = os.lstat(source_root)
    if not stat.S_ISDIR(source_info.st_mode) or stat.S_ISLNK(source_info.st_mode) or source_info.st_uid != 0 or stat.S_IMODE(source_info.st_mode) != 0o755:
        raise ValueError('root-owned source bundle root is invalid')
    for directory, directories, names in os.walk(source_root):
        directories.sort()
        names.sort()
        for name in directories:
            child = os.lstat(os.path.join(directory, name))
            if not stat.S_ISDIR(child.st_mode) or stat.S_ISLNK(child.st_mode):
                raise ValueError('root-owned bundle contains a symlink directory')
        directory_info = os.lstat(directory)
        if not stat.S_ISDIR(directory_info.st_mode) or stat.S_ISLNK(directory_info.st_mode) or directory_info.st_uid != 0 or stat.S_IMODE(directory_info.st_mode) != 0o755:
            raise ValueError('root-owned source bundle directory is invalid')
        for name in names:
            path = os.path.join(directory, name)
            info = os.lstat(path)
            if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022:
                raise ValueError(f'root-owned source bundle file is invalid: {path}')
    source_paths = {
        'scripts/run-firewall-root-canary.sh', 'scripts/firewall-fwctl.sh',
        'scripts/rollback-firewall.sh', 'scripts/dscl-group.sh',
        'scripts/firewall-canary.mjs', 'scripts/firewall-lock-canary.mjs',
        'scripts/firewall-host-canary.mjs', 'packages/host/package.json',
        'packages/host/helper/build-firewall-tools.sh', 'packages/host/helper/setgid-chromium.c',
        'packages/host/helper/gidcheck.c', 'packages/host/helper/sandbox-launch.mjs',
    }
    for relative_root, suffix in (
        ('packages/host/src', '.js'),
        ('packages/host/helper/build/SandboxChromiumHelper.app', None),
        ('packages/host/test/firewall-canary-fixtures', None),
    ):
        absolute_root = os.path.join(source_root, relative_root)
        for directory, directories, names in os.walk(absolute_root):
            directories.sort()
            names.sort()
            for name in directories:
                child = os.lstat(os.path.join(directory, name))
                if not stat.S_ISDIR(child.st_mode) or stat.S_ISLNK(child.st_mode):
                    raise ValueError('root-owned source bundle contains a symlink directory')
            for name in names:
                if suffix is not None and not name.endswith(suffix):
                    continue
                source_paths.add(os.path.relpath(os.path.join(directory, name), source_root).replace(os.sep, '/'))
    source_digest = hashlib.sha256()
    for relative in sorted(source_paths):
        path = os.path.join(source_root, relative)
        info = os.lstat(path)
        if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022:
            raise ValueError(f'root-owned source bundle file is invalid: {relative}')
        source_digest.update(relative.encode('utf-8') + b'\0' + sha256(path).encode('ascii') + b'\n')
    if source_digest.hexdigest() != manifest['sourceBundleSha256']:
        raise ValueError('root-owned source bundle hash mismatch')
    if manifest.get('runnerPath') != installed_runner or manifest.get('installerPath') != installed_installer:
        raise ValueError('script-hashes.json installed paths are invalid')
    if manifest.get('canaryBundleRoot') != canary_bundle_root:
        raise ValueError('script-hashes.json canary bundle root is invalid')
    for key in ('runnerSha256', 'installerSha256', 'sourceBundleSha256', 'canaryBundleSha256'):
        if not isinstance(manifest.get(key), str) or not sha_pattern.fullmatch(manifest[key]):
            raise ValueError(f'script-hashes.json {key} is invalid')
    for path, expected_mode, key in (
        (installed_runner, 0o755, 'runnerSha256'),
        (installed_installer, 0o644, 'installerSha256'),
    ):
        installed_info = os.lstat(path)
        if not stat.S_ISREG(installed_info.st_mode) or stat.S_ISLNK(installed_info.st_mode) or installed_info.st_uid != 0 or stat.S_IMODE(installed_info.st_mode) != expected_mode:
            raise ValueError(f'installed trust file metadata is invalid: {path}')
        if sha256(path) != manifest[key]:
            raise ValueError(f'installed trust file hash mismatch: {path}')
    repo_installer = os.path.join(source_root, 'scripts', 'install-firewall.sh')
    if sha256(self_path) != manifest['runnerSha256']:
        raise ValueError('root canary runner hash does not match root-owned script-hashes.json')
    if sha256(repo_installer) != manifest['installerSha256']:
        raise ValueError('installer hash does not match root-owned script-hashes.json')
    bundle_info = os.lstat(canary_bundle_root)
    if not stat.S_ISDIR(bundle_info.st_mode) or stat.S_ISLNK(bundle_info.st_mode) or bundle_info.st_uid != 0 or stat.S_IMODE(bundle_info.st_mode) != 0o755:
        raise ValueError('root-owned canary bundle root is invalid')
    bundle_digest = hashlib.sha256()
    for directory, directories, names in os.walk(canary_bundle_root):
        directories.sort()
        names.sort()
        for name in directories:
            child = os.lstat(os.path.join(directory, name))
            if not stat.S_ISDIR(child.st_mode) or stat.S_ISLNK(child.st_mode):
                raise ValueError('root-owned bundle contains a symlink directory')
        directory_info = os.lstat(directory)
        if not stat.S_ISDIR(directory_info.st_mode) or stat.S_ISLNK(directory_info.st_mode) or directory_info.st_uid != 0 or stat.S_IMODE(directory_info.st_mode) != 0o755:
            raise ValueError('root-owned canary bundle directory is invalid')
        for name in names:
            path = os.path.join(directory, name)
            relative = os.path.relpath(path, canary_bundle_root).replace(os.sep, '/')
            info = os.lstat(path)
            if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022:
                raise ValueError(f'root-owned canary bundle file is invalid: {relative}')
            bundle_digest.update(relative.encode('utf-8') + b'\0' + sha256(path).encode('ascii') + b'\n')
    if bundle_digest.hexdigest() != manifest['canaryBundleSha256']:
        raise ValueError('root-owned canary bundle hash mismatch')
    print('\t'.join((source_root, canary_bundle_root, manifest['runnerSha256'], manifest['installerSha256'], manifest['canaryBundleSha256'])))
except Exception as error:
    print(f'error: {error}', file=sys.stderr)
    raise SystemExit(1)
PY_VERIFY_SCRIPT_HASHES
  )" || return 1
  IFS=$'\t' read -r ROOT CANARY_BUNDLE_ROOT RUNNER_SHA256 INSTALLER_SHA256 CANARY_BUNDLE_SHA256 <<< "$verification_output"
  readonly ROOT
  readonly CANARY_BUNDLE_ROOT
}

usage() {
  cat >&2 <<'EOF'
Usage: sudo /usr/local/libexec/dsh-agent-browser/root-canary-wrapper.sh \
  --chromium <absolute-path> --user <name> [--candidate <plugin-tarball>] [options]

Options:
  --dry-run       print the exact argv plan without changing anything
  --canaries-only skip installation and rerun the three canaries
  --status        read-only install/report status; no root required
  --preflight     read-only PF/port/group/main-rules checks; no root required
  --report-root   override the evidence directory (default: $HOME/.dsh/reports)
  --candidate     absolute plugin tarball to bind into the root attestation

Evidence is written only to a root-only staging directory under
/var/backups/dsh-agent-browser and finalized as one random-name .tar.gz.
A full PASS run then atomically writes a root-owned mode-0644 attestation at
/usr/local/libexec/dsh-agent-browser/root-canary-attestation.json.
The runner never installs the DSH plugin, restarts Host, or auto-rolls back.
EOF
}

while (($# > 0)); do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --canaries-only) CANARIES_ONLY=1; shift ;;
    --status) STATUS_ONLY=1; shift ;;
    --preflight) PREFLIGHT_ONLY=1; shift ;;
    --chromium)
      (($# >= 2)) || { usage; exit 64; }
      CHROMIUM_PATH="$2"; shift 2 ;;
    --user)
      (($# >= 2)) || { usage; exit 64; }
      USER_NAME="$2"; shift 2 ;;
    --report-root)
      (($# >= 2)) || { usage; exit 64; }
      REPORT_ROOT="$2"; shift 2 ;;
    --candidate)
      (($# >= 2)) || { usage; exit 64; }
      CANDIDATE_PATH="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage; exit 64 ;;
  esac
done

[[ "$REPORT_ROOT" == /* ]] || { usage; exit 64; }
if ((INSTALLED_RUNNER == 1)) || { ((EUID == 0)) && ((DRY_RUN == 0 && STATUS_ONLY == 0 && PREFLIGHT_ONLY == 0)); }; then
  load_root_script_hashes || {
    printf 'ROOT_TRUST_ANCHOR_FAILED: refusing to execute unverified root canary code\n' >&2
    exit 77
  }
fi
[[ -n "$ROOT" ]] || { echo 'cannot determine source root' >&2; exit 66; }
readonly INSTALLER="$ROOT/scripts/install-firewall.sh"
readonly ROLLBACK="$ROOT/scripts/rollback-firewall.sh"
readonly DSCL_GROUP="$ROOT/scripts/dscl-group.sh"
[[ -f "$INSTALLER" && -f "$ROLLBACK" ]] || { echo 'missing installer or rollback script' >&2; exit 66; }

if ((STATUS_ONLY == 1)); then
  "$PYTHON_BIN" - "$REPORT_ROOT" "$INSTALL_ROOT" <<'PY_STATUS'
import glob
import json
import os
import stat
import sys
import tarfile

report_root, install_root = sys.argv[1:]
reports = glob.glob(os.path.join(report_root, 'firewall-root-canary-*'))
reports.sort(key=lambda path: os.lstat(path).st_mtime_ns, reverse=True)
latest = None
latest_path = None


def open_regular_nofollow(path, mode, **kwargs):
    info = os.lstat(path)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise ValueError(f'refusing non-regular or symlink report file: {path}')
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    file_descriptor = os.open(path, flags)
    return os.fdopen(file_descriptor, mode, **kwargs)


if reports:
    latest_path = reports[0]
    try:
        latest_info = os.lstat(latest_path)
        if stat.S_ISLNK(latest_info.st_mode):
            raise ValueError('latest report artifact is a symlink')
        if stat.S_ISREG(latest_info.st_mode) and latest_path.endswith('.tar.gz'):
            with open_regular_nofollow(latest_path, 'rb') as raw_file:
                with tarfile.open(fileobj=raw_file, mode='r:gz') as archive:
                    member = next(
                        (entry for entry in archive.getmembers() if entry.name in ('summary.json', './summary.json')),
                        None,
                    )
                    if member is None or not member.isfile():
                        raise ValueError('summary.json is missing from the evidence tarball')
                    with archive.extractfile(member) as handle:
                        latest = json.load(handle)
        elif stat.S_ISDIR(latest_info.st_mode):
            summary = os.path.join(latest_path, 'summary.json')
            if os.path.lexists(summary):
                with open_regular_nofollow(summary, 'r', encoding='utf-8') as handle:
                    latest = json.load(handle)
            else:
                latest = {'reportDir': latest_path, 'error': 'summary.json missing'}
        else:
            latest = {'reportDir': latest_path, 'error': 'unsupported report artifact'}
    except Exception as error:
        latest = {'reportDir': latest_path, 'error': str(error)}
print(json.dumps({
    'installRootExists': os.path.isdir(install_root),
    'manifestExists': os.path.isfile(os.path.join(install_root, 'manifest.json')),
    'receiptExists': os.path.isfile(os.path.join(install_root, 'install-receipt.json')),
    'latestReportPath': latest_path,
    'latestReport': latest,
}, ensure_ascii=False, indent=2))
PY_STATUS
  exit 0
fi

[[ "$CHROMIUM_PATH" == /* ]] || { usage; exit 64; }
[[ "$CHROMIUM_PATH" != *$'\n'* && "$CHROMIUM_PATH" != *$'\r'* && "$CHROMIUM_PATH" != *$'\t'* ]] \
  || { echo '--chromium contains an unsafe character' >&2; exit 64; }
if [[ -n "$CANDIDATE_PATH" ]]; then
  [[ "$CANDIDATE_PATH" == /* ]] || { echo '--candidate must be an absolute path' >&2; exit 64; }
  [[ "$CANDIDATE_PATH" != *$'\n'* && "$CANDIDATE_PATH" != *$'\r'* && "$CANDIDATE_PATH" != *$'\t'* ]] \
    || { echo '--candidate contains an unsafe character' >&2; exit 64; }
fi
[[ "$USER_NAME" =~ ^[A-Za-z_][A-Za-z0-9_-]*$ ]] || { usage; exit 64; }
if ((EUID == 0 || INSTALLED_RUNNER == 1)); then
  [[ -n "$ORIGINAL_SUDO_USER" && "$ORIGINAL_SUDO_USER" == "$USER_NAME" ]] \
    || { echo "SUDO_USER must match --user=$USER_NAME" >&2; exit 64; }
fi
export SUDO_USER="$USER_NAME"
[[ "$NODE_BIN" == /* && -x "$NODE_BIN" && -x "$PYTHON_BIN" && -x "$SUDO_BIN" && -x "$ENV_BIN" ]] \
  || { echo 'node, sudo, env, or python3 is unavailable' >&2; exit 66; }
[[ "$(stat -f '%u %Lp' "$NODE_BIN")" == '0 755' ]] \
  || { echo 'node must be root-owned mode 0755' >&2; exit 66; }
TARGET_UID="$(/usr/bin/id -u "$USER_NAME")" || { echo "unknown user: $USER_NAME" >&2; exit 66; }
TARGET_GID="$(/usr/bin/id -g "$USER_NAME")" || { echo "cannot read group for user: $USER_NAME" >&2; exit 66; }
((TARGET_UID != 0)) || { echo 'the canary user must not be root' >&2; exit 64; }
TARGET_HOME="$("$PYTHON_BIN" - "$USER_NAME" <<'PY_USER_HOME'
import pwd
import sys

try:
    print(pwd.getpwnam(sys.argv[1]).pw_dir)
except KeyError:
    raise SystemExit(f'unknown user: {sys.argv[1]}')
PY_USER_HOME
)" || { echo "cannot read home directory for user: $USER_NAME" >&2; exit 66; }
[[ "$TARGET_HOME" == /* && "$TARGET_HOME" != *$'\n'* && "$TARGET_HOME" != *$'\r'* && "$TARGET_HOME" != *$'\t'* ]] \
  || { echo 'target user has an unsafe home directory' >&2; exit 66; }

if ((PREFLIGHT_ONLY == 1)); then
  set +e
  "$PYTHON_BIN" - \
    "$USER_NAME" "$TARGET_UID" "$CHROMIUM_PATH" "$NODE_BIN" \
    "$INSTALL_ROOT" "$MAIN_RULES_FILE" "$MANAGED_BEGIN" "$MANAGED_END" "$MANAGED_LINE" \
    "$SUDO_BIN" "$LSOF_BIN" "$DSCL_BIN" "$DSCL_GROUP" "$SOCKETFILTERFW_BIN" "$PRODUCTION_PACKAGE" \
    "$TARGET_HOME" "$ENV_BIN" <<'PY_PREFLIGHT'
import json
import os
import re
import shutil
import stat
import subprocess
import sys

(
    user, uid_raw, chromium, node, install_root, main_rules_path,
    managed_begin, managed_end, managed_line, sudo_bin, lsof_bin,
    dscl_bin, dscl_group, socketfilterfw_bin, production_package, target_home, env_bin,
) = sys.argv[1:]
uid = int(uid_raw)
checks = {}
checks['user'] = {'name': user, 'uid': uid, 'ok': uid != 0}

try:
    node_env = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': os.environ.get('HOME', '/tmp')}
    if os.geteuid() == 0:
        node_command = [
            sudo_bin, '-n', '-u', user, '--', env_bin, '-i',
            f'HOME={target_home}',
            f'USER={user}',
            f'LOGNAME={user}',
            'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
            'TMPDIR=/tmp',
            node, '--version',
        ]
        node_run_env = None
    else:
        node_command = [node, '--version']
        node_run_env = node_env
    result = subprocess.run(
        node_command,
        capture_output=True, text=True, timeout=5, env=node_run_env,
    )
    version = result.stdout.strip().lstrip('v')
    major = int(version.split('.', 1)[0])
    checks['node'] = {'ok': result.returncode == 0 and major >= 24, 'version': version, 'path': node}
except Exception as error:
    checks['node'] = {'ok': False, 'error': str(error)}

tools = {}
for name, path in {
    'shlock': '/usr/bin/shlock',
    'clang': '/usr/bin/clang',
    'codesign': '/usr/bin/codesign',
    'lsof': lsof_bin,
    'dscl': dscl_bin,
    'dsclGroup': dscl_group,
    'sudo': sudo_bin,
}.items():
    tools[name] = {'path': path, 'ok': os.path.isfile(path) and os.access(path, os.X_OK)}
checks['tools'] = {'ok': all(item['ok'] for item in tools.values()), 'items': tools}
checks['chromium'] = {
    'path': chromium,
    'ok': os.path.isfile(chromium) and os.access(chromium, os.X_OK),
    'realpath': os.path.realpath(chromium),
}

try:
    usage = shutil.disk_usage('/usr/local')
    free_mb = usage.free // (1024 * 1024)
    checks['disk'] = {'ok': free_mb >= 256, 'freeMb': free_mb, 'requiredMb': 256}
except Exception as error:
    checks['disk'] = {'ok': False, 'error': str(error)}

try:
    result = subprocess.run(
        [socketfilterfw_bin, '--getglobalstate'],
        capture_output=True, text=True, timeout=5,
    )
    output = (result.stdout + result.stderr).strip()
    checks['applicationFirewall'] = {
        'ok': result.returncode == 0 and 'enabled' in output.lower(),
        'output': output,
    }
except Exception as error:
    checks['applicationFirewall'] = {'ok': False, 'error': str(error)}


def socket_check(arguments, row_key):
    try:
        result = subprocess.run(
            [lsof_bin, '-nP', *arguments],
            capture_output=True, text=True, timeout=5,
        )
        rows = [
            line for line in result.stdout.splitlines()
            if line.strip() and not line.startswith('COMMAND')
        ]
        command_ok = result.returncode in (0, 1) and not result.stderr.strip()
        return {
            'ok': command_ok and not rows,
            row_key: rows,
            'exitCode': result.returncode,
            'stderr': result.stderr.strip(),
        }
    except Exception as error:
        return {'ok': False, row_key: [], 'error': str(error)}


checks['proxyPorts'] = socket_check(['-iTCP:43120-43135', '-sTCP:LISTEN'], 'listeners')
checks['udpProxyPorts'] = socket_check(['-iUDP:43120-43135'], 'sockets')

def run_dscl_group(*arguments):
    return subprocess.run(
        ['/bin/bash', dscl_group, *arguments],
        capture_output=True, text=True, timeout=5,
    )


def nonempty_lines(text):
    return [line.strip() for line in text.splitlines() if line.strip()]


groups = []
gid_collisions = []
for index in range(16):
    name = f'dsh-ab-{index:02d}'
    expected_gid = 42000 + index
    item = {
        'name': name,
        'expectedGid': expected_gid,
        'state': 'unknown',
        'ok': False,
    }
    primary = run_dscl_group('read', name, 'PrimaryGroupID')
    if primary.returncode == 10:
        item['state'] = 'absent'
        item['ok'] = True
    elif primary.returncode != 0:
        item.update(
            state='error',
            error='cannot read group PrimaryGroupID; directory-service failure is not absence',
            exitCode=primary.returncode,
            stdout=primary.stdout.strip(),
            stderr=primary.stderr.strip(),
        )
    else:
        match = re.search(r'PrimaryGroupID:\s*(\d+)', primary.stdout)
        actual = int(match.group(1)) if match else None
        item['actualGid'] = actual
        if actual is None:
            item.update(state='invalid', error='PrimaryGroupID output is invalid')
        else:
            membership = run_dscl_group('read', name, 'GroupMembership')
            if membership.returncode != 0:
                item.update(
                    state='error',
                    error='cannot read GroupMembership; refusing to assume it is empty',
                    exitCode=membership.returncode,
                    stdout=membership.stdout.strip(),
                    stderr=membership.stderr.strip(),
                )
            else:
                membership_text = membership.stdout.strip()
                members = membership_text.split(':', 1)[1].strip() if ':' in membership_text else membership_text
                item.update(
                    state='present',
                    members=members,
                    ok=actual == expected_gid and not members,
                )
                if actual != expected_gid:
                    item['error'] = f'group gid mismatch: expected {expected_gid}, found {actual}'
                elif members:
                    item['error'] = 'group membership is not empty'
    groups.append(item)

    collision = {
        'gid': expected_gid,
        'expectedGroup': name,
        'ok': False,
        'groupMatches': [],
        'userMatches': [],
        'otherGroupMatches': [],
    }
    group_search = run_dscl_group('search-gid', '/Groups', str(expected_gid))
    user_search = run_dscl_group('search-gid', '/Users', str(expected_gid))
    search_ok = True
    if group_search.returncode not in (0, 10):
        collision['groupSearchError'] = {
            'exitCode': group_search.returncode,
            'stdout': group_search.stdout.strip(),
            'stderr': group_search.stderr.strip(),
        }
        search_ok = False
    else:
        collision['groupMatches'] = nonempty_lines(group_search.stdout)
    if user_search.returncode not in (0, 10):
        collision['userSearchError'] = {
            'exitCode': user_search.returncode,
            'stdout': user_search.stdout.strip(),
            'stderr': user_search.stderr.strip(),
        }
        search_ok = False
    else:
        collision['userMatches'] = nonempty_lines(user_search.stdout)
    collision['otherGroupMatches'] = [
        match for match in collision['groupMatches'] if match != name
    ]
    collision['ok'] = search_ok and not collision['otherGroupMatches'] and not collision['userMatches']
    gid_collisions.append(collision)

checks['groups'] = {'ok': all(item['ok'] for item in groups), 'items': groups}
checks['gidCollisions'] = {
    'ok': all(item['ok'] for item in gid_collisions),
    'items': gid_collisions,
}


def managed_block_check(path):
    result = {
        'state': 'error',
        'contentValid': False,
        'advisory': False,
        'exact': True,
        'managedBlockPresent': False,
        'beginMarkers': 0,
        'endMarkers': 0,
        'ok': False,
    }
    try:
        info = os.lstat(path)
    except OSError as error:
        result['error'] = f'cannot stat main rules: {error}'
        return result
    if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
        result['error'] = 'main rules path is not a regular non-symlink file'
        return result
    root_owned = info.st_uid == 0
    mode_ok = stat.S_IMODE(info.st_mode) == 0o644
    result['rootOwned'] = root_owned
    result['mode'] = oct(stat.S_IMODE(info.st_mode))
    result['modeOk'] = mode_ok
    try:
        with open(path, encoding='utf-8') as handle:
            text = handle.read()
    except OSError as error:
        result['error'] = f'cannot read main rules: {error}'
        return result

    result['state'] = 'invalid'
    begin_count = text.count(managed_begin)
    end_count = text.count(managed_end)
    result['beginMarkers'] = begin_count
    result['endMarkers'] = end_count
    result['managedBlockPresent'] = begin_count > 0 or end_count > 0
    if begin_count == 0 and end_count == 0:
        result.update(state='absent', contentValid=True, ok=root_owned and mode_ok)
        return result
    if begin_count != 1 or end_count != 1:
        result['error'] = 'managed anchor markers are duplicated or incomplete'
        return result
    start = text.find(managed_begin)
    stop = text.find(managed_end, start + len(managed_begin))
    if stop < 0:
        result['error'] = 'managed anchor markers are out of order'
        return result
    if start > 0 and text[start - 1] != '\n':
        result['error'] = 'managed anchor begin marker is not an exact line'
        return result
    end_position = stop + len(managed_end)
    if end_position < len(text) and text[end_position:] != '\n':
        result['error'] = 'managed anchor block is not at EOF'
        return result
    current = text[start:end_position]
    expected = f'{managed_begin}\n{managed_line}\n{managed_end}'
    if current != expected:
        result['error'] = 'existing managed anchor block has unexpected content'
        return result
    if not re.search(r'^[ \t]*anchor[ \t]+"com\.apple/\*"[ \t]*$', text[:start], re.MULTILINE):
        result['error'] = 'managed anchor block is not after the com.apple/* reference'
        return result
    result.update(state='present', contentValid=True, ok=root_owned and mode_ok)
    return result


checks['mainRules'] = managed_block_check(main_rules_path)
checks['installRoot'] = {
    'exists': os.path.isdir(install_root),
    'manifestExists': os.path.isfile(os.path.join(install_root, 'manifest.json')),
}
manifest_path = os.path.join(install_root, 'manifest.json')
if os.path.isfile(manifest_path):
    command = [sudo_bin, '-n', os.path.join(install_root, 'fwctl'), 'status']
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=8)
        parsed = None
        parse_error = None
        try:
            parsed = json.loads(result.stdout)
        except Exception as error:
            parse_error = str(error)
        anchor_referenced = parsed.get('anchorReferenced') if isinstance(parsed, dict) else None
        ok = (
            result.returncode == 0
            and isinstance(parsed, dict)
            and parsed.get('valid') is True
            and parsed.get('pfEnabled') is True
            and anchor_referenced is True
        )
        checks['fwctlStatus'] = {
            'ok': ok,
            'installed': True,
            'exitCode': result.returncode,
            'anchorReferenced': anchor_referenced,
            'status': parsed,
            'stdout': result.stdout.strip(),
            'stderr': result.stderr.strip(),
        }
        if parse_error:
            checks['fwctlStatus']['parseError'] = parse_error
    except Exception as error:
        checks['fwctlStatus'] = {
            'ok': False,
            'installed': True,
            'anchorReferenced': None,
            'error': str(error),
        }
elif os.path.isdir(install_root):
    checks['fwctlStatus'] = {
        'ok': False,
        'installed': True,
        'manifestExists': False,
        'anchorReferenced': None,
        'error': 'installation root exists but manifest.json is missing',
    }
else:
    checks['fwctlStatus'] = {
        'ok': True,
        'installed': False,
        'skipped': True,
        'anchorReferenced': None,
    }

try:
    with open(production_package, encoding='utf-8') as handle:
        package = json.load(handle)
    checks['productionVersion'] = {'version': package.get('version'), 'ok': True}
except Exception as error:
    checks['productionVersion'] = {'ok': False, 'error': str(error)}

ready = all(value.get('ok', True) for key, value in checks.items() if key != 'installRoot')
print(json.dumps({'ready': ready, 'checks': checks}, ensure_ascii=False, indent=2))
raise SystemExit(0 if ready else 1)
PY_PREFLIGHT
  preflight_exit=$?
  set -e
  exit "$preflight_exit"
fi

install_command=(/bin/bash "$INSTALLER" --chromium "$CHROMIUM_PATH" --slots 16 --gid-base 42000 --port-base 43120 --user "$USER_NAME")
network_canary_argv=("$NODE_BIN" "$CANARY_BUNDLE_ROOT/scripts/firewall-canary.mjs" --slot ab-00 --chromium "$CHROMIUM_PATH")
lock_canary_argv=("$NODE_BIN" "$CANARY_BUNDLE_ROOT/scripts/firewall-lock-canary.mjs")
host_canary_argv=("$NODE_BIN" "$CANARY_BUNDLE_ROOT/scripts/firewall-host-canary.mjs" --chromium "$CHROMIUM_PATH")
canary_names=(network-and-host-crash multi-host-lock host-end-to-end)
CANARY_ARGV=()

build_canary_argv() {
  case "$1" in
    network-and-host-crash) CANARY_ARGV=("${network_canary_argv[@]}") ;;
    multi-host-lock) CANARY_ARGV=("${lock_canary_argv[@]}") ;;
    host-end-to-end) CANARY_ARGV=("${host_canary_argv[@]}") ;;
    *) echo "unknown canary: $1" >&2; return 64 ;;
  esac
}

canary_execution_argv() {
  "$SUDO_BIN" -n -u "$USER_NAME" -- "$ENV_BIN" -i \
    "HOME=$TARGET_HOME" \
    "USER=$USER_NAME" \
    "LOGNAME=$USER_NAME" \
    'PATH=/usr/bin:/bin:/usr/sbin:/sbin' \
    'TMPDIR=/tmp' \
    "${CANARY_ARGV[@]}"
}

if ((DRY_RUN == 1)); then
  printf 'DRY_RUN report_dir=%q\n' "$REPORT_ROOT/firewall-root-canary-<random>.tar.gz"
  printf 'ROOT_EVIDENCE_DIR=%q\n' "$EVIDENCE_BASE/root-canary-<random>"
  printf 'ROOT_ATTESTATION=%q\n' "$ATTESTATION"
  printf 'CANARY_BUNDLE_ROOT=%q\n' "$CANARY_BUNDLE_ROOT"
  printf 'CANDIDATE=%q\n' "${CANDIDATE_PATH:-（未提供；production gate 将拒绝晋级）}"
  printf 'TIMEOUT_SECONDS=%s\n' "$CANARY_TIMEOUT_SECONDS"
  if ((CANARIES_ONLY == 0)); then
    printf 'INSTALL:'; printf ' %q' "${install_command[@]}"; printf '\n'
  fi
  for name in "${canary_names[@]}"; do
    build_canary_argv "$name"
    execution_argv=(
      "$SUDO_BIN" -n -u "$USER_NAME" -- "$ENV_BIN" -i
      "HOME=$TARGET_HOME"
      "USER=$USER_NAME"
      "LOGNAME=$USER_NAME"
      'PATH=/usr/bin:/bin:/usr/sbin:/sbin'
      'TMPDIR=/tmp'
      "${CANARY_ARGV[@]}"
    )
    printf 'CANARY %s as uid=%s:' "$name" "$TARGET_UID"
    printf ' %q' "${execution_argv[@]}"
    printf '\n'
  done
  printf 'ROLLBACK: sudo /bin/bash %q\n' "$ROLLBACK"
  exit 0
fi

if ((CANARIES_ONLY == 1)); then
  [[ -f "$MANIFEST" && ! -L "$MANIFEST" ]] || {
    echo "--canaries-only requested but the firewall manifest is missing or unsafe: $MANIFEST" >&2
    exit 66
  }
fi

((EUID == 0)) || { echo 'run this script with sudo' >&2; exit 77; }

current_runner_sha256="$(file_sha256 "${BASH_SOURCE[0]}")"
current_installer_sha256="$(file_sha256 "$INSTALLER")"
[[ "$current_runner_sha256" == "${RUNNER_SHA256:-}" ]] || {
  echo 'root canary runner changed after trust-anchor verification' >&2
  exit 77
}
[[ "$current_installer_sha256" == "${INSTALLER_SHA256:-}" ]] || {
  echo 'installer changed after trust-anchor verification' >&2
  exit 77
}
CANDIDATE_NAME=''
CANDIDATE_SHA256=''
if [[ -n "$CANDIDATE_PATH" ]]; then
  CANDIDATE_NAME="${CANDIDATE_PATH##*/}"
  [[ -n "$CANDIDATE_NAME" && "$CANDIDATE_NAME" != '.' && "$CANDIDATE_NAME" != '..' ]] \
    || { echo '--candidate must name a regular file' >&2; exit 64; }
  if ! CANDIDATE_SHA256="$(candidate_sha256 "$CANDIDATE_PATH")"; then
    echo "cannot hash candidate tarball: $CANDIDATE_PATH" >&2
    exit 66
  fi
fi

"$PYTHON_BIN" - "$REPORT_ROOT" "$TARGET_UID" "$TARGET_GID" <<'PY_REPORT_ROOT'
import os
import stat
import sys

path, uid, gid = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
created = not os.path.lexists(path)
if created:
    os.makedirs(path, mode=0o755, exist_ok=True)
info = os.lstat(path)
if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
    raise SystemExit(f'error: report root must be a real directory: {path}')
if info.st_uid not in (0, uid) or stat.S_IMODE(info.st_mode) & 0o022:
    raise SystemExit(f'error: report root has unsafe ownership or permissions: {path}')
if created:
    os.chown(path, uid, gid)
PY_REPORT_ROOT

summary_tool() {
  "$PYTHON_BIN" - "$@" <<'PY_SUMMARY'
import json
import os
import sys
from datetime import datetime, timezone

mode = sys.argv[1]
path = sys.argv[2]


def load():
    with open(path, encoding='utf-8') as handle:
        return json.load(handle)


def save(data):
    temporary = path + '.tmp'
    with open(temporary, 'w', encoding='utf-8') as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
        handle.write('\n')
    os.replace(temporary, path)


if mode == 'init':
    root_evidence_dir = sys.argv[3]
    report_dir = sys.argv[4]
    canaries_only = sys.argv[5] == '1'
    timeout_seconds = float(sys.argv[6])
    user = sys.argv[7]
    uid = int(sys.argv[8])
    gid = int(sys.argv[9])
    tarball_path = sys.argv[10]
    save({
        'schemaVersion': 1,
        'status': 'RUNNING',
        'createdAt': datetime.now(timezone.utc).isoformat(),
        'installExit': None,
        'canariesOnly': canaries_only,
        'timeoutSeconds': timeout_seconds,
        'targetUser': {'name': user, 'uid': uid, 'gid': gid},
        'rootEvidenceDir': root_evidence_dir,
        'reportDir': report_dir,
        'tarballPath': tarball_path,
        'payloadManifestSha256': None,
        'evidenceManifest': 'root-canary-evidence.json',
        'canaries': [],
    })
elif mode == 'install':
    data = load()
    data['installExit'] = int(sys.argv[3])
    if data['installExit'] != 0:
        data['status'] = 'FAIL'
    save(data)
elif mode == 'append-canary':
    name = sys.argv[3]
    result_path = sys.argv[4]
    stdout_path = sys.argv[5]
    stderr_path = sys.argv[6]
    timeout_seconds = float(sys.argv[7])
    supervisor_exit = int(sys.argv[8])
    result = {}
    result_error = None
    try:
        with open(result_path, encoding='utf-8') as handle:
            result = json.load(handle)
        if not isinstance(result, dict):
            raise ValueError('supervisor result is not an object')
    except Exception as error:
        result_error = str(error)

    timed_out = result.get('timedOut') is True
    exit_code = result.get('exitCode')
    spawn_error = result.get('spawnError')
    stdout_error = None
    if timed_out:
        status = 'TIMEOUT'
    elif spawn_error or result_error or supervisor_exit != 0:
        status = 'ERROR'
    elif exit_code == 0:
        try:
            with open(stdout_path, encoding='utf-8') as handle:
                canary = json.load(handle)
            status = 'PASS' if isinstance(canary, dict) and canary.get('status') == 'PASS' else 'FAIL'
        except Exception as error:
            stdout_error = str(error)
            status = 'FAIL'
    else:
        status = 'FAIL'

    data = load()
    record = {
        'name': name,
        'status': status,
        'exitCode': exit_code,
        'timedOut': timed_out,
        'timeoutSeconds': timeout_seconds,
        'supervisorExit': supervisor_exit,
        'stdout': os.path.relpath(stdout_path, data['rootEvidenceDir']),
        'stderr': os.path.relpath(stderr_path, data['rootEvidenceDir']),
        'supervisorResult': os.path.relpath(result_path, data['rootEvidenceDir']),
    }
    if result.get('durationMs') is not None:
        record['durationMs'] = result['durationMs']
    if result.get('signal') is not None:
        record['signal'] = result['signal']
    if spawn_error:
        record['spawnError'] = spawn_error
    if result_error:
        record['supervisorResultError'] = result_error
    if stdout_error:
        record['stdoutError'] = stdout_error
    data['canaries'].append(record)
    save(data)
    print(status)
elif mode == 'finish':
    data = load()
    data['status'] = 'PASS' if sys.argv[3] == '0' else 'FAIL'
    save(data)
elif mode == 'tarball':
    data = load()
    data['tarballPath'] = sys.argv[3]
    data['payloadManifestSha256'] = sys.argv[4]
    save(data)
elif mode == 'finalize-failed':
    data = load()
    data['status'] = 'FINALIZE_FAILED'
    data['tarballPath'] = sys.argv[3]
    data['finalizeError'] = sys.argv[4]
    save(data)
else:
    raise SystemExit(f'unknown summary mode: {mode}')
PY_SUMMARY
}

ROOT_EVIDENCE_DIR="$("$PYTHON_BIN" - "$EVIDENCE_BASE" <<'PY_STAGING'
import os
import stat
import sys
import tempfile

base = sys.argv[1]
os.makedirs(base, mode=0o700, exist_ok=True)
info = os.lstat(base)
if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
    raise SystemExit(f'error: evidence base must be a real directory: {base}')
if info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o700:
    raise SystemExit(f'error: evidence base must be root-owned mode 0700: {base}')
staging = tempfile.mkdtemp(prefix='root-canary-', dir=base)
os.chmod(staging, 0o700)
print(staging)
PY_STAGING
)"
case "$ROOT_EVIDENCE_DIR" in
  "$EVIDENCE_BASE"/root-canary-*) ;;
  *) echo "refusing unexpected root evidence staging path: $ROOT_EVIDENCE_DIR" >&2; exit 1 ;;
esac

SUMMARY="$ROOT_EVIDENCE_DIR/summary.json"
PAYLOAD_MANIFEST="$ROOT_EVIDENCE_DIR/root-canary-evidence.json"
STAGED_TARBALL="$ROOT_EVIDENCE_DIR/evidence.tar.gz"
"$PYTHON_BIN" - > "$ROOT_EVIDENCE_DIR/.tarball-token" <<'PY_TARBALL_TOKEN'
import secrets

print(secrets.token_hex(8))
PY_TARBALL_TOKEN
IFS= read -r TOKEN < "$ROOT_EVIDENCE_DIR/.tarball-token"
/bin/rm -f -- "$ROOT_EVIDENCE_DIR/.tarball-token"
TARBALL_PATH="$REPORT_ROOT/firewall-root-canary-$TOKEN.tar.gz"
INSTALL_OUT="$ROOT_EVIDENCE_DIR/install.stdout.log"
INSTALL_ERR="$ROOT_EVIDENCE_DIR/install.stderr.log"
INSTALL_EXIT=0

if ! summary_tool init \
  "$SUMMARY" "$ROOT_EVIDENCE_DIR" "$REPORT_ROOT" "$CANARIES_ONLY" \
  "$CANARY_TIMEOUT_SECONDS" "$USER_NAME" "$TARGET_UID" "$TARGET_GID" "$TARBALL_PATH"; then
  printf 'SUMMARY_INIT_FAILED: root-only staging retained at %q\n' "$ROOT_EVIDENCE_DIR" >&2
  exit 1
fi

write_payload_manifest() {
  "$PYTHON_BIN" - "$ROOT_EVIDENCE_DIR" "$PAYLOAD_MANIFEST" <<'PY_PAYLOAD_MANIFEST'
import hashlib
import json
import os
import stat
import sys

root, output = sys.argv[1:]
files = []
for directory, directories, names in os.walk(root):
    directories.sort()
    for name in sorted(names):
        path = os.path.join(directory, name)
        relative = os.path.relpath(path, root)
        if path == output or relative in ('summary.json', 'evidence.tar.gz') or name.endswith('.tmp'):
            continue
        info = os.lstat(path)
        if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
            raise SystemExit(f'error: evidence payload is not a regular non-symlink file: {relative}')
        digest = hashlib.sha256()
        with open(path, 'rb') as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b''):
                digest.update(chunk)
        files.append({
            'path': relative,
            'sha256': digest.hexdigest(),
            'size': info.st_size,
            'mode': oct(stat.S_IMODE(info.st_mode)),
        })
with open(output, 'w', encoding='utf-8') as handle:
    json.dump({
        'schemaVersion': 1,
        'rootEvidenceDir': root,
        'summaryExcludedToAvoidSelfHash': True,
        'files': files,
    }, handle, ensure_ascii=False, indent=2)
    handle.write('\n')
PY_PAYLOAD_MANIFEST
}

build_staged_tarball() {
  "$PYTHON_BIN" - "$ROOT_EVIDENCE_DIR" "$STAGED_TARBALL" <<'PY_TARBALL'
import os
import sys
import tarfile

root, output = sys.argv[1:]
with tarfile.open(output, 'w:gz') as archive:
    for name in sorted(os.listdir(root)):
        if name == os.path.basename(output) or name.endswith('.tmp'):
            continue
        path = os.path.join(root, name)
        archive.add(path, arcname=name, recursive=True)
PY_TARBALL
}

write_tarball_to_report_root() {
  "$PYTHON_BIN" - "$STAGED_TARBALL" "$TARBALL_PATH" "$TARGET_UID" "$TARGET_GID" <<'PY_TARBALL_WRITE'
import os
import shutil
import stat
import sys

source, destination, uid_raw, gid_raw = sys.argv[1:]
uid, gid = int(uid_raw), int(gid_raw)
report_root, name = os.path.split(destination)
if not name.startswith('firewall-root-canary-') or not name.endswith('.tar.gz'):
    raise SystemExit('error: refusing unexpected evidence tarball name')
flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
if hasattr(os, 'O_NOFOLLOW'):
    flags |= os.O_NOFOLLOW
directory_flags = os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0)
if hasattr(os, 'O_NOFOLLOW'):
    directory_flags |= os.O_NOFOLLOW
directory_fd = os.open(report_root, directory_flags)
created = False
try:
    file_fd = os.open(name, flags, 0o600, dir_fd=directory_fd)
    created = True
    with os.fdopen(file_fd, 'wb') as output, open(source, 'rb') as input_handle:
        shutil.copyfileobj(input_handle, output, length=1024 * 1024)
        output.flush()
        os.fsync(output.fileno())
        os.fchown(output.fileno(), uid, gid)
        os.fchmod(output.fileno(), 0o600)
        os.fsync(output.fileno())
        info = os.fstat(output.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_gid != gid:
            raise OSError('evidence tarball metadata verification failed')
except Exception:
    if created:
        try:
            os.unlink(name, dir_fd=directory_fd)
        except OSError:
            pass
    raise
finally:
    os.close(directory_fd)
PY_TARBALL_WRITE
}

finalize_report() {
  local payload_manifest_sha256 tarball_sha256
  if ! write_payload_manifest; then
    printf 'FINALIZE_MANIFEST_FAILED: root-only staging retained at %q\n' "$ROOT_EVIDENCE_DIR" >&2
    return 1
  fi
  payload_manifest_sha256="$(file_sha256 "$PAYLOAD_MANIFEST")"
  if ! summary_tool tarball "$SUMMARY" "$TARBALL_PATH" "$payload_manifest_sha256"; then
    printf 'FINALIZE_SUMMARY_FAILED: root-only staging retained at %q\n' "$ROOT_EVIDENCE_DIR" >&2
    return 1
  fi
  if ! build_staged_tarball; then
    printf 'FINALIZE_TARBALL_BUILD_FAILED: root-only staging retained at %q\n' "$ROOT_EVIDENCE_DIR" >&2
    return 1
  fi
  tarball_sha256="$(file_sha256 "$STAGED_TARBALL")"
  if ! write_tarball_to_report_root; then
    summary_tool finalize-failed "$SUMMARY" "$TARBALL_PATH" 'failed to write evidence tarball to report root' || true
    build_staged_tarball || true
    printf 'FINALIZE_TARBALL_WRITE_FAILED: root-only staging retained at %q; intended tarball=%q\n' \
      "$ROOT_EVIDENCE_DIR" "$TARBALL_PATH" >&2
    return 1
  fi
  PAYLOAD_MANIFEST_SHA256="$payload_manifest_sha256"
  TARBALL_SHA256="$tarball_sha256"
  printf 'ROOT_EVIDENCE_DIR=%q\n' "$ROOT_EVIDENCE_DIR"
  printf 'TARBALL=%q\n' "$TARBALL_PATH"
  printf 'TARBALL_SHA256=%s\n' "$TARBALL_SHA256"
  printf 'PAYLOAD_MANIFEST_SHA256=%s\n' "$PAYLOAD_MANIFEST_SHA256"
  printf 'SUMMARY=inside:%q\n' "$TARBALL_PATH"
}

write_root_attestation() {
  local summary_sha256 current_runner_sha256 current_installer_sha256 current_candidate_sha256
  summary_sha256="$(file_sha256 "$SUMMARY")"
  current_runner_sha256="$(file_sha256 "${BASH_SOURCE[0]}")"
  current_installer_sha256="$(file_sha256 "$INSTALLER")"
  [[ "$current_runner_sha256" == "$RUNNER_SHA256" ]] || {
    printf 'ATTESTATION_FAILED: root runner changed during the canary run\n' >&2
    return 1
  }
  [[ "$current_installer_sha256" == "$INSTALLER_SHA256" ]] || {
    printf 'ATTESTATION_FAILED: installer changed during the canary run\n' >&2
    return 1
  }
  if [[ -n "$CANDIDATE_PATH" ]]; then
    current_candidate_sha256="$(candidate_sha256 "$CANDIDATE_PATH")" || {
      printf 'ATTESTATION_FAILED: candidate tarball changed or became unreadable\n' >&2
      return 1
    }
    [[ "$current_candidate_sha256" == "$CANDIDATE_SHA256" ]] || {
      printf 'ATTESTATION_FAILED: candidate tarball bytes changed during the canary run\n' >&2
      return 1
    }
  fi
  "$PYTHON_BIN" - \
    "$ATTESTATION" "$SUMMARY" "$RUNNER_SHA256" "$INSTALLER_SHA256" \
    "$TARBALL_SHA256" "$PAYLOAD_MANIFEST_SHA256" "$summary_sha256" "$TOKEN" \
    "$CANDIDATE_NAME" "$CANDIDATE_SHA256" "$CANARY_BUNDLE_SHA256" 0 0 <<'PY_ROOT_ATTESTATION'
import json
import os
import re
import secrets
import stat
import sys
from datetime import datetime, timezone

(
    output, summary_path, runner_sha256, installer_sha256,
    tarball_sha256, payload_manifest_sha256, summary_sha256, run_token,
    candidate_name, candidate_sha256, canary_bundle_sha256, uid_raw, gid_raw,
) = sys.argv[1:]
uid, gid = int(uid_raw), int(gid_raw)
sha_pattern = re.compile(r'[0-9a-f]{64}')


def require_sha(value, label):
    if not isinstance(value, str) or not sha_pattern.fullmatch(value):
        raise SystemExit(f'error: invalid {label}')
    return value


require_sha(runner_sha256, 'runnerSha256')
require_sha(installer_sha256, 'installerSha256')
require_sha(tarball_sha256, 'tarballSha256')
require_sha(payload_manifest_sha256, 'payloadManifestSha256')
require_sha(summary_sha256, 'summarySha256')
require_sha(canary_bundle_sha256, 'canaryBundleSha256')
if not re.fullmatch(r'[A-Za-z0-9_-]+', run_token):
    raise SystemExit('error: invalid runToken')
if bool(candidate_name) != bool(candidate_sha256):
    raise SystemExit('error: candidate name and hash must both be present or both be null')
if candidate_name:
    if os.path.basename(candidate_name) != candidate_name or candidate_name in ('.', '..'):
        raise SystemExit('error: candidateTarballName must be a basename')
    require_sha(candidate_sha256, 'candidateTarballSha256')

with open(summary_path, 'r', encoding='utf-8') as handle:
    summary = json.load(handle)
if summary.get('schemaVersion') != 1 or summary.get('status') != 'PASS' or summary.get('installExit') != 0:
    raise SystemExit('error: attestation requires a full PASS root canary summary')
if summary.get('canariesOnly') is not False:
    raise SystemExit('error: attestation refuses canaries-only evidence')
canaries = summary.get('canaries')
if not isinstance(canaries, list) or len(canaries) != 3:
    raise SystemExit('error: attestation requires exactly three canaries')
for canary in canaries:
    if not isinstance(canary, dict) or canary.get('status') != 'PASS' or canary.get('exitCode') != 0 or canary.get('timedOut') is not False:
        raise SystemExit('error: attestation refuses a non-PASS canary')
expected_tarball_name = f'firewall-root-canary-{run_token}.tar.gz'
if not isinstance(summary.get('tarballPath'), str) or os.path.basename(summary['tarballPath']) != expected_tarball_name:
    raise SystemExit('error: summary tarballPath does not contain the attested runToken')
root_evidence_dir = summary.get('rootEvidenceDir')
if not isinstance(root_evidence_dir, str) or not root_evidence_dir.startswith('/var/backups/dsh-agent-browser/root-canary-'):
    raise SystemExit('error: invalid rootEvidenceDir')
if not isinstance(summary.get('targetUser'), dict):
    raise SystemExit('error: invalid targetUser')

attestation = {
    'schemaVersion': 1,
    'createdAt': datetime.now(timezone.utc).isoformat(),
    'runToken': run_token,
    'tarballName': expected_tarball_name,
    'tarballSha256': tarball_sha256,
    'summarySha256': summary_sha256,
    'payloadManifestSha256': payload_manifest_sha256,
    'rootEvidenceDir': root_evidence_dir,
    'targetUser': summary['targetUser'],
    'canaries': canaries,
    'runnerSha256': runner_sha256,
    'installerSha256': installer_sha256,
    'canaryBundleSha256': canary_bundle_sha256,
    'candidateTarballName': candidate_name or None,
    'candidateTarballSha256': candidate_sha256 or None,
}

directory = os.path.dirname(output)
output_name = os.path.basename(output)
if output_name != 'root-canary-attestation.json':
    raise SystemExit('error: refusing unexpected attestation path')
info = os.lstat(directory)
if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != uid or stat.S_IMODE(info.st_mode) & 0o022:
    raise SystemExit('error: attestation directory must be a root-owned non-writable real directory')
directory_flags = os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0)
directory_fd = os.open(directory, directory_flags)
temp_name = f'.{output_name}.{secrets.token_hex(8)}'
file_fd = None
created = False
try:
    file_fd = os.open(
        temp_name,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0),
        0o600,
        dir_fd=directory_fd,
    )
    created = True
    os.fchown(file_fd, uid, gid)
    os.fchmod(file_fd, 0o644)
    with os.fdopen(file_fd, 'w', encoding='utf-8', closefd=False) as handle:
        json.dump(attestation, handle, ensure_ascii=False, indent=2, sort_keys=True)
        handle.write('\n')
        handle.flush()
        os.fsync(file_fd)
    os.close(file_fd)
    file_fd = None
    os.replace(temp_name, output_name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
    created = False
    os.fsync(directory_fd)
    verify_fd = os.open(output_name, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0), dir_fd=directory_fd)
    try:
        published = os.fstat(verify_fd)
        if not stat.S_ISREG(published.st_mode) or published.st_uid != uid or stat.S_IMODE(published.st_mode) != 0o644:
            raise OSError('published attestation metadata verification failed')
        with os.fdopen(verify_fd, 'r', encoding='utf-8', closefd=False) as handle:
            verified = json.load(handle)
        if verified != attestation:
            raise OSError('published attestation content verification failed')
    finally:
        os.close(verify_fd)
finally:
    if file_fd is not None:
        os.close(file_fd)
    if created:
        try:
            os.unlink(temp_name, dir_fd=directory_fd)
        except OSError:
            pass
    os.close(directory_fd)
PY_ROOT_ATTESTATION
}

if ((CANARIES_ONLY == 0)); then
  set +e
  "${install_command[@]}" >"$INSTALL_OUT" 2>"$INSTALL_ERR"
  INSTALL_EXIT=$?
  set -e
else
  printf 'skipped installer (--canaries-only)\n' >"$INSTALL_OUT"
  : >"$INSTALL_ERR"
fi
summary_tool install "$SUMMARY" "$INSTALL_EXIT"

if ((INSTALL_EXIT != 0)); then
  if ! finalize_report; then
    exit 1
  fi
  printf 'Installer failed (%s). Evidence: %s\n' "$INSTALL_EXIT" "$TARBALL_PATH" >&2
  printf 'Rollback: sudo /bin/bash %q\n' "$ROLLBACK" >&2
  exit "$INSTALL_EXIT"
fi

FAILED=0
for name in "${canary_names[@]}"; do
  build_canary_argv "$name"
  out="$ROOT_EVIDENCE_DIR/$name.json"
  err="$ROOT_EVIDENCE_DIR/$name.stderr.log"
  result="$ROOT_EVIDENCE_DIR/$name.supervisor.json"
  set +e
  "$PYTHON_BIN" - "$CANARY_TIMEOUT_SECONDS" "$result" "$out" "$err" \
    "$SUDO_BIN" -n -u "$USER_NAME" -- "$ENV_BIN" -i \
    "HOME=$TARGET_HOME" \
    "USER=$USER_NAME" \
    "LOGNAME=$USER_NAME" \
    'PATH=/usr/bin:/bin:/usr/sbin:/sbin' \
    'TMPDIR=/tmp' \
    "${CANARY_ARGV[@]}" <<'PY_CANARY_SUPERVISOR'
import json
import os
import signal
import subprocess
import sys
import time

timeout = float(sys.argv[1])
result_path, stdout_path, stderr_path = sys.argv[2:5]
command = sys.argv[5:]
result = {
    'timeoutSeconds': timeout,
    'timedOut': False,
    'exitCode': None,
    'signal': None,
    'spawnError': None,
}
started = time.monotonic()
try:
    with open(stdout_path, 'wb') as stdout_handle, open(stderr_path, 'wb') as stderr_handle:
        proc = subprocess.Popen(
            command,
            stdin=subprocess.DEVNULL,
            stdout=stdout_handle,
            stderr=stderr_handle,
            start_new_session=True,
        )
        try:
            proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            result['timedOut'] = True
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except Exception as error:
                result['killError'] = str(error)
                try:
                    proc.kill()
                except Exception:
                    pass
            proc.communicate(timeout=5)
        result['exitCode'] = proc.returncode
        if proc.returncode is not None and proc.returncode < 0:
            try:
                result['signal'] = signal.Signals(-proc.returncode).name
            except Exception:
                result['signal'] = str(-proc.returncode)
except Exception as error:
    result['spawnError'] = f'{type(error).__name__}: {error}'
    result['exitCode'] = 127
finally:
    result['durationMs'] = int((time.monotonic() - started) * 1000)
    with open(result_path, 'w', encoding='utf-8') as handle:
        json.dump(result, handle, ensure_ascii=False, indent=2)
        handle.write('\n')
raise SystemExit(0)
PY_CANARY_SUPERVISOR
  supervisor_exit=$?
  set -e
  if ! status="$(summary_tool append-canary \
    "$SUMMARY" "$name" "$result" "$out" "$err" "$CANARY_TIMEOUT_SECONDS" "$supervisor_exit")"; then
    status='ERROR'
    FAILED=1
  fi
  printf 'CANARY %s status=%s supervisor_exit=%s evidence=%s\n' "$name" "$status" "$supervisor_exit" "$out"
  if [[ "$status" != 'PASS' ]]; then
    FAILED=1
  fi
done

summary_tool finish "$SUMMARY" "$FAILED"
if ! finalize_report; then
  exit 1
fi
if ((FAILED != 0)); then
  # Name the candidate that actually failed instead of a hardcoded version:
  # this script takes --candidate <tarball>, so the rolled-back version is
  # whatever was passed in. Falls back to generic wording when no tarball was bound.
  if [[ -n "$CANDIDATE_PATH" ]]; then
    printf 'One or more canaries failed. Do not install %s.\n' "${CANDIDATE_PATH##*/}" >&2
  else
    printf 'One or more canaries failed. Do not install this candidate.\n' >&2
  fi
  printf 'Rollback after review: sudo /bin/bash %q\n' "$ROLLBACK" >&2
  exit 1
fi
if ((CANARIES_ONLY == 1)); then
  printf 'ALL_CANARIES_PASS: canaries-only evidence complete; production promotion is blocked.\n'
  exit 0
fi
if ! write_root_attestation; then
  printf 'ATTESTATION_FAILED: evidence was finalized, but production promotion is blocked.\n' >&2
  printf 'Evidence tarball: %q\n' "$TARBALL_PATH" >&2
  exit 1
fi
printf 'ROOT_ATTESTATION=%q\n' "$ATTESTATION"
if [[ -n "$CANDIDATE_SHA256" ]]; then
  printf 'ALL_CANARIES_PASS: production promotion may proceed through the explicit gate.\n'
else
  printf 'ALL_CANARIES_PASS: evidence complete; production promotion is blocked because --candidate was not supplied.\n'
fi
