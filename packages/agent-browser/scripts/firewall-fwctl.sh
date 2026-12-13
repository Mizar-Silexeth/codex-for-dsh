#!/bin/bash
set -euo pipefail
umask 077

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

readonly ANCHOR='com.apple/dsh-agent-browser'
readonly PFCTL='/sbin/pfctl'
SCRIPT_DIR="${BASH_SOURCE[0]%/*}"
[[ "$SCRIPT_DIR" != "${BASH_SOURCE[0]}" ]] || SCRIPT_DIR='.'
SCRIPT_DIR="$(cd -- "$SCRIPT_DIR" && pwd -P)"
readonly SCRIPT_DIR
INSTALL_ROOT_OVERRIDE=''
if (($# >= 2)) && [[ "$1" == '--install-root' ]]; then
  INSTALL_ROOT_OVERRIDE="$2"
  shift 2
fi
if [[ -n "$INSTALL_ROOT_OVERRIDE" ]]; then
  [[ "$INSTALL_ROOT_OVERRIDE" == /* ]] || die '--install-root must be an absolute path'
  [[ "$INSTALL_ROOT_OVERRIDE" != *$'\n'* && "$INSTALL_ROOT_OVERRIDE" != *$'\r'* && "$INSTALL_ROOT_OVERRIDE" != *$'\t'* ]] \
    || die '--install-root contains an unsafe character'
  [[ -d "$INSTALL_ROOT_OVERRIDE" && ! -L "$INSTALL_ROOT_OVERRIDE" ]] || die "--install-root must be a real non-symlink directory: $INSTALL_ROOT_OVERRIDE"
  INSTALL_ROOT_OVERRIDE="$(cd -- "$INSTALL_ROOT_OVERRIDE" && pwd -P)" || die "cannot resolve --install-root: $INSTALL_ROOT_OVERRIDE"
fi
readonly INSTALL_ROOT="${INSTALL_ROOT_OVERRIDE:-$SCRIPT_DIR}"
readonly MANIFEST="$INSTALL_ROOT/manifest.json"
readonly RECEIPT="$INSTALL_ROOT/install-receipt.json"

if ((EUID == 0)); then
  export PATH='/usr/bin:/bin:/usr/sbin:/sbin'
  unset BASH_ENV ENV CDPATH PYTHONPATH PYTHONHOME TMPDIR TMP TEMP
fi

usage() {
  cat <<'EOF'
Usage: fwctl [--install-root DIR] status|validate|verify-install|check-slot <slot>|check-load [--replace-owned]|load [--replace-owned]|clear
EOF
}

(($# > 0)) || { usage >&2; exit 64; }
COMMAND="$1"
shift
case "$COMMAND" in
  status|validate|verify-install|clear)
    (($# == 0)) || { usage >&2; exit 64; }
    ;;
  load|check-load)
    REPLACE_OWNED=0
    if (($# == 1)) && [[ "$1" == '--replace-owned' ]]; then
      REPLACE_OWNED=1
    elif (($# != 0)); then
      usage >&2
      exit 64
    fi
    ;;
  check-slot)
    (($# == 1)) || { usage >&2; exit 64; }
    SLOT="$1"
    ;;
  *)
    usage >&2
    exit 64
    ;;
esac

manifest_python() {
  /usr/bin/python3 - "$MANIFEST" "$1" "$INSTALL_ROOT" "${@:2}" <<'PY'
import grp
import hashlib
import json
import os
import pwd
import re
import stat
import sys

manifest_path, mode, install_root, *extra = sys.argv[1:]
required_keys = {'version', 'anchor', 'fwctl', 'gidcheck', 'allowlist', 'slots'}
anchor = 'com.apple/dsh-agent-browser'


def fail(message):
    print(json.dumps({'valid': False, 'error': message}, sort_keys=True), file=sys.stderr)
    raise SystemExit(1)


try:
    with open(manifest_path, 'r', encoding='utf-8') as handle:
        manifest = json.load(handle)
except (OSError, ValueError) as error:
    fail(f'cannot read manifest: {error}')

if not isinstance(manifest, dict) or set(manifest) != required_keys:
    fail('manifest top-level schema is invalid')
if manifest.get('version') != 1:
    fail('manifest version must be 1')
if manifest.get('anchor') != anchor:
    fail('manifest anchor is invalid')

expected_tools = {
    'fwctl': os.path.join(install_root, 'fwctl'),
    'gidcheck': os.path.join(install_root, 'gidcheck'),
    'allowlist': os.path.join(install_root, 'chromium-allowlist.txt'),
}
for key, expected in expected_tools.items():
    value = manifest.get(key)
    if not isinstance(value, str) or not os.path.isabs(value) or os.path.realpath(value) != expected:
        fail(f'manifest {key} path is invalid')

slots = manifest.get('slots')
if not isinstance(slots, list) or not (1 <= len(slots) <= 64):
    fail('manifest slots must contain between 1 and 64 entries')

seen_ids = set()
seen_groups = set()
seen_gids = set()
seen_ports = set()
seen_launchers = set()
for slot in slots:
    if not isinstance(slot, dict) or set(slot) != {'id', 'group', 'gid', 'proxyPort', 'launcher', 'launcherSha256'}:
        fail('manifest slot schema is invalid')
    slot_id = slot['id']
    group = slot['group']
    gid = slot['gid']
    port = slot['proxyPort']
    launcher = slot['launcher']
    digest = slot['launcherSha256']
    if not isinstance(slot_id, str) or not re.fullmatch(r'ab-[0-9]{2}', slot_id):
        fail('manifest slot id is invalid')
    if not isinstance(group, str) or not re.fullmatch(r'dsh-ab-[0-9]{2}', group):
        fail('manifest slot group is invalid')
    if not isinstance(gid, int) or isinstance(gid, bool) or not (1 <= gid <= 2147483647):
        fail('manifest slot gid is invalid')
    if not isinstance(port, int) or isinstance(port, bool) or not (1024 <= port <= 65535):
        fail('manifest slot proxyPort is invalid')
    expected_launcher = os.path.join(install_root, 'slots', slot_id, 'chromium-launcher')
    if not isinstance(launcher, str) or not os.path.isabs(launcher) or os.path.realpath(launcher) != expected_launcher:
        fail('manifest slot launcher path is invalid')
    if not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest):
        fail('manifest slot launcherSha256 is invalid')
    if slot_id in seen_ids or group in seen_groups or gid in seen_gids or port in seen_ports or launcher in seen_launchers:
        fail('manifest contains duplicate slot id, group, gid, port, or launcher')
    seen_ids.add(slot_id)
    seen_groups.add(group)
    seen_gids.add(gid)
    seen_ports.add(port)
    seen_launchers.add(launcher)


def render_slot(slot):
    gid = slot['gid']
    port = slot['proxyPort']
    return [
        f"pass out quick on lo0 inet proto tcp from any to 127.0.0.1 port {port} group {gid} keep state",
        f"block out quick inet proto {{ tcp, udp }} from any to any group {gid}",
        f"block out quick inet6 proto {{ tcp, udp }} from any to any group {gid}",
        f"block in quick inet proto {{ tcp, udp }} from any to any group {gid}",
        f"block in quick inet6 proto {{ tcp, udp }} from any to any group {gid}",
    ]


def check_regular_file(path, mode, gid=None):
    try:
        info = os.lstat(path)
    except OSError as error:
        fail(f'cannot stat {path}: {error}')
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        fail(f'not a regular non-symlink file: {path}')
    if info.st_uid != 0:
        fail(f'file is not root-owned: {path}')
    if stat.S_IMODE(info.st_mode) != mode:
        fail(f'file mode is invalid: {path}')
    if gid is not None and info.st_gid != gid:
        fail(f'file group is invalid: {path}')


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def check_slot_files(slot):
    check_regular_file(slot['launcher'], 0o2755, slot['gid'])
    try:
        group = grp.getgrnam(slot['group'])
    except KeyError:
        fail(f"group does not exist: {slot['group']}")
    if group.gr_gid != slot['gid']:
        fail(f"group gid mismatch: {slot['group']}")
    if sha256(slot['launcher']) != slot['launcherSha256']:
        fail(f"launcher hash mismatch: {slot['id']}")


if mode == 'render':
    selected = slots
    if extra:
        if len(extra) != 1:
            fail('render expects zero or one slot id')
        selected = [slot for slot in slots if slot['id'] == extra[0]]
        if not selected:
            fail(f"slot not found: {extra[0]}")
    for slot in selected:
        print(f"# {slot['id']}")
        for rule in render_slot(slot):
            print(rule)
    raise SystemExit(0)

check_regular_file(manifest_path, 0o644)
check_regular_file(manifest['fwctl'], 0o755)
check_regular_file(manifest['gidcheck'], 0o755)
check_regular_file(manifest['allowlist'], 0o644)
for slot in slots:
    check_slot_files(slot)

if mode == 'validate':
    print(json.dumps({'valid': True, 'anchor': anchor, 'slotCount': len(slots)}, sort_keys=True))
    raise SystemExit(0)

def validate_receipt(receipt_path, require_attestation_path):
    check_regular_file(receipt_path, 0o644)
    check_regular_file('/etc/sudoers.d/dsh-agent-browser', 0o440)
    check_regular_file(os.path.join(install_root, 'pf-rules.conf'), 0o644)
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
    if receipt.get('version') != 1 or receipt.get('anchor') != anchor:
        fail('installation receipt version or anchor is invalid')
    target_user = receipt.get('targetUser')
    if require_attestation_path and target_user is None:
        fail('installation receipt targetUser is required')
    if target_user is not None:
        if not isinstance(target_user, dict) or set(target_user) != {'name', 'uid'}:
            fail('installation receipt targetUser is invalid')
        if not isinstance(target_user.get('name'), str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_-]*', target_user['name']):
            fail('installation receipt targetUser name is invalid')
        if not isinstance(target_user.get('uid'), int) or isinstance(target_user.get('uid'), bool) or target_user['uid'] == 0:
            fail('installation receipt targetUser uid is invalid')
        try:
            target_account = pwd.getpwnam(target_user['name'])
        except KeyError:
            fail('installation receipt targetUser does not exist')
        if target_account.pw_uid != target_user['uid']:
            fail('installation receipt targetUser uid does not match the account')

    attestation_path = os.path.join(install_root, 'root-canary-attestation.json')
    attestation_item = (attestation_path, 'file')
    canary_bundle_root = os.path.join(install_root, 'root-canary-staging')
    source_bundle_root = os.path.join(install_root, 'root-canary-source')
    trust_paths = {
        attestation_item,
        (os.path.join(install_root, 'root-canary-runner.sh'), 'file'),
        (os.path.join(install_root, 'install-firewall.sh'), 'file'),
        (os.path.join(install_root, 'script-hashes.json'), 'file'),
        (os.path.join(install_root, 'root-canary-wrapper.sh'), 'file'),
    }
    if os.path.lexists(canary_bundle_root):
        bundle_info = os.lstat(canary_bundle_root)
        if not stat.S_ISDIR(bundle_info.st_mode) or stat.S_ISLNK(bundle_info.st_mode):
            fail('root-owned canary bundle root is unsafe')
        for directory, directories, names in os.walk(canary_bundle_root):
            directories.sort()
            names.sort()
            for name in directories:
                child = os.lstat(os.path.join(directory, name))
                if not stat.S_ISDIR(child.st_mode) or stat.S_ISLNK(child.st_mode):
                    fail('root-owned bundle contains a symlink directory')
            trust_paths.add((directory, 'dir'))
            for name in names:
                trust_paths.add((os.path.join(directory, name), 'file'))
    if os.path.lexists(source_bundle_root):
        source_info = os.lstat(source_bundle_root)
        if not stat.S_ISDIR(source_info.st_mode) or stat.S_ISLNK(source_info.st_mode):
            fail('root-owned source bundle root is unsafe')
        for directory, directories, names in os.walk(source_bundle_root):
            directories.sort()
            names.sort()
            for name in directories:
                child = os.lstat(os.path.join(directory, name))
                if not stat.S_ISDIR(child.st_mode) or stat.S_ISLNK(child.st_mode):
                    fail('root-owned bundle contains a symlink directory')
            trust_paths.add((directory, 'dir'))
            for name in names:
                trust_paths.add((os.path.join(directory, name), 'file'))
    expected_paths = {
        (install_root, 'dir'),
        (os.path.join(install_root, 'slots'), 'dir'),
        (manifest['fwctl'], 'file'),
        (manifest['gidcheck'], 'file'),
        (manifest['allowlist'], 'file'),
        (os.path.join(install_root, 'chromium-identity.json'), 'file'),
        (os.path.join(install_root, 'pf-rules.conf'), 'file'),
        (manifest_path, 'file'),
        (receipt_path, 'file'),
        ('/etc/sudoers.d/dsh-agent-browser', 'file'),
    }
    for slot in slots:
        slot_dir = os.path.join(install_root, 'slots', slot['id'])
        expected_paths.add((slot_dir, 'dir'))
        expected_paths.add((slot['launcher'], 'file'))

    receipt_paths = receipt.get('paths')
    if not isinstance(receipt_paths, list):
        fail('installation receipt paths must be an array')
    actual_paths = set()
    for entry in receipt_paths:
        if not isinstance(entry, dict) or set(entry) != {'path', 'type'}:
            fail('installation receipt path entry is invalid')
        path = entry['path']
        kind = entry['type']
        if not isinstance(path, str) or not os.path.isabs(path) or any(char in path for char in ('\0', '\n', '\r', '\t')):
            fail('installation receipt contains an unsafe path')
        if kind not in {'file', 'dir'}:
            fail('installation receipt contains an invalid path type')
        item = (path, kind)
        if item in actual_paths:
            fail('installation receipt contains a duplicate path')
        actual_paths.add(item)
        if path == '/etc/sudoers.d/dsh-agent-browser':
            sudoers_real = os.path.realpath('/etc/sudoers.d/dsh-agent-browser')
            if os.path.realpath(path) != sudoers_real or os.path.islink(path):
                fail('installation receipt sudoers path is unsafe')
        else:
            if os.path.realpath(path) != os.path.abspath(path):
                fail('installation receipt path contains a symlink or non-canonical component')
            if os.path.commonpath([os.path.realpath(install_root), os.path.realpath(path)]) != os.path.realpath(install_root):
                fail('installation receipt path is outside the installation root')
    if require_attestation_path:
        if not os.path.isdir(canary_bundle_root):
            fail('root-owned canary bundle is missing')
        if not os.path.isdir(source_bundle_root):
            fail('root-owned source bundle is missing')
        if actual_paths != expected_paths | trust_paths:
            fail('installation receipt layout does not match the installed manifest')
    elif actual_paths not in (expected_paths, expected_paths | {attestation_item}, expected_paths | trust_paths):
        fail('installation receipt layout does not match the installed manifest')

    expected_groups = {(slot['group'], slot['gid']) for slot in slots}
    receipt_groups = receipt.get('groups')
    if not isinstance(receipt_groups, list):
        fail('installation receipt groups must be an array')
    actual_groups = set()
    for entry in receipt_groups:
        if not isinstance(entry, dict) or set(entry) != {'name', 'gid'}:
            fail('installation receipt group entry is invalid')
        name = entry['name']
        gid = entry['gid']
        if not isinstance(name, str) or not re.fullmatch(r'dsh-ab-[0-9]{2}', name):
            fail('installation receipt group name is invalid')
        if not isinstance(gid, int) or isinstance(gid, bool):
            fail('installation receipt group gid is invalid')
        item = (name, gid)
        if item in actual_groups:
            fail('installation receipt contains a duplicate group')
        actual_groups.add(item)
    if actual_groups != expected_groups:
        fail('installation receipt groups do not match the installed manifest')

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
    return receipt, attestation_path, canary_bundle_root, source_bundle_root, target_user


if mode == 'replace-owned':
    if len(extra) != 1:
        fail('replace-owned expects one receipt path')
    validate_receipt(extra[0], False)
    print(json.dumps({'valid': True, 'replaceOwned': True, 'anchor': anchor, 'slotCount': len(slots)}, sort_keys=True))
    raise SystemExit(0)

if mode == 'verify-install':
    if extra:
        fail('verify-install expects no arguments')
    receipt_path = os.path.join(install_root, 'install-receipt.json')
    receipt, attestation_path, canary_bundle_root, source_bundle_root, target_user = validate_receipt(receipt_path, True)
    sudoers_path = '/etc/sudoers.d/dsh-agent-browser'
    sudo_user = os.environ.get('SUDO_USER', '')
    if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_-]*', sudo_user):
        fail('verify-install requires a valid SUDO_USER')
    if target_user['name'] != sudo_user:
        fail('verify-install SUDO_USER does not match the receipt targetUser')
    expected_sudoers = [
        f'{sudo_user} ALL=(root) NOPASSWD: {install_root}/fwctl status',
        f'{sudo_user} ALL=(root) NOPASSWD: {install_root}/fwctl verify-install',
    ]
    expected_sudoers.extend(
        f'{sudo_user} ALL=(root) NOPASSWD: {install_root}/fwctl check-slot {slot["id"]}'
        for slot in slots
    )
    try:
        with open(sudoers_path, 'r', encoding='utf-8') as handle:
            actual_sudoers = handle.read().splitlines()
    except OSError as error:
        fail(f'cannot read sudoers file: {error}')
    if actual_sudoers != expected_sudoers:
        fail('sudoers grants do not exactly match status, verify-install, and manifest slots')

    attestation_present = os.path.lexists(attestation_path)
    attestation_owner_mode_valid = None
    if attestation_present:
        check_regular_file(attestation_path, 0o644)
        try:
            with open(attestation_path, 'r', encoding='utf-8') as handle:
                attestation = json.load(handle)
        except (OSError, ValueError) as error:
            fail(f'cannot read root canary attestation: {error}')
        if not isinstance(attestation, dict) or attestation.get('schemaVersion') != 1:
            fail('root canary attestation schema is invalid')
        attestation_owner_mode_valid = True

    chromium_identity_path = os.path.join(install_root, 'chromium-identity.json')
    check_regular_file(chromium_identity_path, 0o644)
    try:
        with open(chromium_identity_path, 'r', encoding='utf-8') as handle:
            chromium_identity = json.load(handle)
    except (OSError, ValueError) as error:
        fail(f'cannot read Chromium identity: {error}')
    if not isinstance(chromium_identity, dict) or set(chromium_identity) != {'schemaVersion', 'path', 'sha256', 'teamIdentifier', 'authority'}:
        fail('Chromium identity schema is invalid')
    if chromium_identity.get('schemaVersion') != 1 or not isinstance(chromium_identity.get('path'), str) or not os.path.isabs(chromium_identity['path']):
        fail('Chromium identity path or schema is invalid')
    if not isinstance(chromium_identity.get('sha256'), str) or not re.fullmatch(r'[0-9a-f]{64}', chromium_identity['sha256']):
        fail('Chromium identity SHA-256 is invalid')
    if not isinstance(chromium_identity.get('teamIdentifier'), str) or not chromium_identity['teamIdentifier'] or not isinstance(chromium_identity.get('authority'), str) or not chromium_identity['authority']:
        fail('Chromium identity signing fields are invalid')

    installed_runner = os.path.join(install_root, 'root-canary-runner.sh')
    installed_installer = os.path.join(install_root, 'install-firewall.sh')
    installed_wrapper = os.path.join(install_root, 'root-canary-wrapper.sh')
    script_hashes_path = os.path.join(install_root, 'script-hashes.json')
    check_regular_file(installed_runner, 0o755)
    check_regular_file(installed_installer, 0o644)
    check_regular_file(installed_wrapper, 0o755)
    check_regular_file(script_hashes_path, 0o644)
    try:
        with open(script_hashes_path, 'r', encoding='utf-8') as handle:
            script_hashes = json.load(handle)
    except (OSError, ValueError) as error:
        fail(f'cannot read script-hashes.json: {error}')
    required_script_hash_keys = {
        'schemaVersion', 'createdAt', 'sourceRoot', 'runnerPath', 'runnerSha256',
        'installerPath', 'installerSha256', 'sourceBundleSha256', 'canaryBundleRoot', 'canaryBundleSha256',
    }
    if not isinstance(script_hashes, dict) or set(script_hashes) != required_script_hash_keys:
        fail('script-hashes.json schema is invalid')
    if script_hashes.get('schemaVersion') != 1:
        fail('script-hashes.json schemaVersion must be 1')
    if script_hashes.get('runnerPath') != installed_runner or script_hashes.get('installerPath') != installed_installer:
        fail('script-hashes.json installed paths are invalid')
    if script_hashes.get('canaryBundleRoot') != canary_bundle_root:
        fail('script-hashes.json canary bundle root is invalid')
    source_root = script_hashes.get('sourceRoot')
    if not isinstance(source_root, str) or not os.path.isabs(source_root) or any(char in source_root for char in ('\0', '\n', '\r', '\t')):
        fail('script-hashes.json sourceRoot is invalid')
    if source_root != source_bundle_root:
        fail('script-hashes.json sourceRoot does not match the root-owned source bundle')
    source_bundle_info = os.lstat(source_bundle_root)
    if not stat.S_ISDIR(source_bundle_info.st_mode) or stat.S_ISLNK(source_bundle_info.st_mode) or source_bundle_info.st_uid != 0 or stat.S_IMODE(source_bundle_info.st_mode) != 0o755:
        fail('root-owned source bundle root is invalid')
    for key in ('runnerSha256', 'installerSha256', 'sourceBundleSha256', 'canaryBundleSha256'):
        if not isinstance(script_hashes.get(key), str) or not re.fullmatch(r'[0-9a-f]{64}', script_hashes[key]):
            fail(f'script-hashes.json {key} is invalid')
    if sha256(installed_runner) != script_hashes['runnerSha256']:
        fail('installed root canary runner hash mismatch')
    if sha256(installed_installer) != script_hashes['installerSha256']:
        fail('installed installer copy hash mismatch')
    if sha256(os.path.join(source_bundle_root, 'scripts', 'run-firewall-root-canary.sh')) != script_hashes['runnerSha256']:
        fail('source bundle runner hash mismatch')
    if sha256(os.path.join(source_bundle_root, 'scripts', 'install-firewall.sh')) != script_hashes['installerSha256']:
        fail('source bundle installer hash mismatch')
    for directory, directories, names in os.walk(source_bundle_root):
        directories.sort()
        names.sort()
        for name in directories:
            child = os.lstat(os.path.join(directory, name))
            if not stat.S_ISDIR(child.st_mode) or stat.S_ISLNK(child.st_mode):
                fail('root-owned bundle contains a symlink directory')
        directory_info = os.lstat(directory)
        if not stat.S_ISDIR(directory_info.st_mode) or stat.S_ISLNK(directory_info.st_mode) or directory_info.st_uid != 0 or stat.S_IMODE(directory_info.st_mode) != 0o755:
            fail('root-owned source bundle directory is invalid')
        for name in names:
            path = os.path.join(directory, name)
            info = os.lstat(path)
            if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022:
                fail(f'root-owned source bundle file is invalid: {path}')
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
        absolute_root = os.path.join(source_bundle_root, relative_root)
        for directory, directories, names in os.walk(absolute_root):
            directories.sort()
            names.sort()
            for name in directories:
                child = os.lstat(os.path.join(directory, name))
                if not stat.S_ISDIR(child.st_mode) or stat.S_ISLNK(child.st_mode):
                    fail('root-owned source bundle contains a symlink directory')
            for name in names:
                if suffix is not None and not name.endswith(suffix):
                    continue
                source_paths.add(os.path.relpath(os.path.join(directory, name), source_bundle_root).replace(os.sep, '/'))
    source_digest = hashlib.sha256()
    for relative in sorted(source_paths):
        path = os.path.join(source_bundle_root, relative)
        info = os.lstat(path)
        if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022:
            fail(f'root-owned source bundle file is invalid: {relative}')
        source_digest.update(relative.encode('utf-8') + b'\0' + sha256(path).encode('ascii') + b'\n')
    if source_digest.hexdigest() != script_hashes['sourceBundleSha256']:
        fail('root-owned source bundle hash mismatch')
    bundle_root_info = os.lstat(canary_bundle_root)
    if not stat.S_ISDIR(bundle_root_info.st_mode) or stat.S_ISLNK(bundle_root_info.st_mode) or bundle_root_info.st_uid != 0 or stat.S_IMODE(bundle_root_info.st_mode) != 0o755:
        fail('root-owned canary bundle root is invalid')
    bundle_digest = hashlib.sha256()
    for directory, directories, names in os.walk(canary_bundle_root):
        directories.sort()
        names.sort()
        for name in directories:
            child = os.lstat(os.path.join(directory, name))
            if not stat.S_ISDIR(child.st_mode) or stat.S_ISLNK(child.st_mode):
                fail('root-owned bundle contains a symlink directory')
        directory_info = os.lstat(directory)
        if not stat.S_ISDIR(directory_info.st_mode) or stat.S_ISLNK(directory_info.st_mode) or directory_info.st_uid != 0 or stat.S_IMODE(directory_info.st_mode) != 0o755:
            fail('root-owned canary bundle directory is invalid')
        for name in names:
            path = os.path.join(directory, name)
            relative = os.path.relpath(path, canary_bundle_root).replace(os.sep, '/')
            info = os.lstat(path)
            if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o022:
                fail(f'root-owned canary bundle file is invalid: {relative}')
            bundle_digest.update(relative.encode('utf-8') + b'\0' + sha256(path).encode('ascii') + b'\n')
    canary_bundle_sha256 = bundle_digest.hexdigest()
    if canary_bundle_sha256 != script_hashes['canaryBundleSha256']:
        fail('root-owned canary bundle hash mismatch')

    print(json.dumps({
        'valid': True,
        'anchor': anchor,
        'slotCount': len(slots),
        'checks': {
            'manifest': True,
            'receipt': True,
            'sudoers': True,
            'launchers': True,
            'scriptHashes': True,
            'canaryBundle': True,
        },
        'scriptHashes': {
            'path': script_hashes_path,
            'sourceRoot': source_root,
            'runnerSha256': script_hashes['runnerSha256'],
            'installerSha256': script_hashes['installerSha256'],
            'sourceBundleSha256': script_hashes['sourceBundleSha256'],
            'canaryBundleSha256': canary_bundle_sha256,
        },
        'rootCanaryAttestation': {
            'present': attestation_present,
            'ownerModeValid': attestation_owner_mode_valid,
        },
    }, sort_keys=True))
    raise SystemExit(0)

if mode == 'slot':
    if len(extra) != 1:
        fail('slot mode expects one slot id')
    selected = [slot for slot in slots if slot['id'] == extra[0]]
    if not selected:
        fail(f"slot not found: {extra[0]}")
    print(json.dumps({'valid': True, 'slot': selected[0], 'checks': {'group': True, 'launcher': True, 'hash': True}}, sort_keys=True))
    raise SystemExit(0)

if mode == 'check-slot':
    if len(extra) != 2:
        fail('check-slot mode expects slot id and rules match flag')
    selected = [slot for slot in slots if slot['id'] == extra[0]]
    if not selected:
        fail(f"slot not found: {extra[0]}")
    rules_match = extra[1] == 'true'
    print(json.dumps({
        'valid': rules_match,
        'slot': selected[0],
        'checks': {'group': True, 'launcher': True, 'hash': True, 'rules': rules_match},
    }, sort_keys=True))
    raise SystemExit(0 if rules_match else 1)

if mode == 'status':
    pf_info = os.environ.get('PF_INFO', '')
    pf_anchors = os.environ.get('PF_ANCHORS', '')
    anchor_rules = os.environ.get('ANCHOR_RULES', '')
    pf_enabled = bool(re.search(r'^Status:\s*Enabled\s*$', pf_info, re.IGNORECASE | re.MULTILINE))
    anchor_names = {line.strip() for line in pf_anchors.splitlines() if line.strip()}
    main_rules_reference = 'com.apple/*' in anchor_names
    dedicated_anchor_listed = anchor in anchor_names
    anchor_rules_nonempty = any(line.strip() and not line.lstrip().startswith('#') for line in anchor_rules.splitlines())
    print(json.dumps({
        'valid': True,
        'anchor': anchor,
        'pfEnabled': pf_enabled,
        'anchors': pf_anchors.splitlines(),
        'mainRulesReference': main_rules_reference,
        'dedicatedAnchorListed': dedicated_anchor_listed,
        'anchorReferenced': main_rules_reference and dedicated_anchor_listed and anchor_rules_nonempty,
        'rules': anchor_rules.splitlines(),
        'slots': slots,
    }, sort_keys=True))
    raise SystemExit(0)

fail('unknown manifest query mode')
PY
}

render_rules() {
  manifest_python render
}

require_root() {
  ((EUID == 0)) || die 'this fwctl operation requires root'
}

pf_is_enabled() {
  "$PFCTL" -s info 2>/dev/null | grep -Eqi '^Status:[[:space:]]*Enabled'
}

require_pf_enabled() {
  pf_is_enabled || die 'PF is not enabled; refusing to claim firewall enforcement'
}

query_anchor_listing() {
  local verbose
  if verbose="$("$PFCTL" -s Anchors -v 2>/dev/null)"; then
    printf '%s\n' "$verbose"
    return 0
  fi
  "$PFCTL" -s Anchors 2>/dev/null
}

require_main_anchor_reference() {
  local anchors
  anchors="$(query_anchor_listing)" || die 'cannot query active PF anchor listing'
  grep -Eq '^[[:space:]]*com\.apple/\*[[:space:]]*$' <<< "$anchors" \
    || die 'active PF anchor listing does not reference com.apple/*'
}

require_anchor_reference() {
  local anchors anchor_rules
  require_main_anchor_reference
  anchors="$(query_anchor_listing)" || die 'cannot query active PF anchor listing'
  grep -Eq '^[[:space:]]*com\.apple/dsh-agent-browser[[:space:]]*$' <<< "$anchors" \
    || die 'dedicated PF anchor is not listed in the active anchor tree'
  anchor_rules="$("$PFCTL" -a "$ANCHOR" -s rules 2>/dev/null)" || die 'cannot query dedicated anchor rules'
  grep -Eq '[^[:space:]#]' <<< "$anchor_rules" \
    || die 'dedicated PF anchor has no active rules'
}

normalize_rules() {
  awk 'NF && $1 !~ /^#/ { $1=$1; print }'
}

validate_active_rules() {
  local expected active
  if ! expected="$(render_rules | "$PFCTL" -n -v -a "$ANCHOR" -f - 2>/dev/null | normalize_rules)"; then
    return 1
  fi
  if ! active="$("$PFCTL" -a "$ANCHOR" -s rules 2>/dev/null | normalize_rules)"; then
    return 1
  fi
  [[ "$expected" == "$active" ]]
}

check_anchor_ownership() {
  local replace_owned="$1"
  local planned_backup
  require_main_anchor_reference
  if ((replace_owned == 1)); then
    manifest_python replace-owned "$RECEIPT" >/dev/null || die '--replace-owned requires a valid root-owned installation receipt'
  fi

  ANCHOR_LISTING="$(query_anchor_listing)" || die 'cannot query active PF anchor listing for ownership check'
  DEDICATED_ANCHOR_LISTED=0
  if grep -Eq '^[[:space:]]*com\.apple/dsh-agent-browser[[:space:]]*$' <<< "$ANCHOR_LISTING"; then
    DEDICATED_ANCHOR_LISTED=1
    CURRENT_ANCHOR_RULES="$("$PFCTL" -a "$ANCHOR" -s rules 2>/dev/null)" \
      || die 'cannot query dedicated anchor rules for ownership check'
  else
    CURRENT_ANCHOR_RULES=''
  fi

  if grep -Eq '[^[:space:]#]' <<< "$CURRENT_ANCHOR_RULES"; then
    if [[ -f "$MANIFEST" ]] && validate_active_rules; then
      return 0
    fi
    if ((replace_owned == 1)); then
      return 0
    fi
    planned_backup="/var/backups/dsh-agent-browser/anchor-$(date +%Y%m%d%H%M%S)-$$/rules.before.txt"
    die "dedicated anchor has foreign non-empty rules; refusing replacement without --replace-owned; no mutation performed; planned backup path: $planned_backup"
  fi
}

case "$COMMAND" in
  status)
    require_root
    PF_INFO="$("$PFCTL" -s info 2>/dev/null)" || die 'cannot query PF info'
    PF_ANCHORS="$(query_anchor_listing)" || die 'cannot query PF anchors'
    ANCHOR_RULES="$("$PFCTL" -a "$ANCHOR" -s rules 2>/dev/null)" || die 'cannot query dedicated anchor rules'
    PF_INFO="$PF_INFO" PF_ANCHORS="$PF_ANCHORS" ANCHOR_RULES="$ANCHOR_RULES" manifest_python status
    ;;
  verify-install)
    require_root
    /usr/sbin/visudo -cf /etc/sudoers.d/dsh-agent-browser >/dev/null \
      || die 'sudoers file failed read-only syntax validation'
    manifest_python verify-install
    ;;
  validate)
    manifest_python validate
    render_rules | "$PFCTL" -n -a "$ANCHOR" -f - >/dev/null
    ;;
  check-slot)
    require_root
    require_pf_enabled
    require_anchor_reference
    manifest_python slot "$SLOT" >/dev/null
    if validate_active_rules; then
      manifest_python check-slot "$SLOT" true
    else
      manifest_python check-slot "$SLOT" false
    fi
    ;;
  check-load)
    require_root
    require_pf_enabled
    check_anchor_ownership "$REPLACE_OWNED"
    printf '{"valid":true,"loadAllowed":true,"anchor":"%s","replaceOwned":%s}\n' \
      "$ANCHOR" "$([[ $REPLACE_OWNED == 1 ]] && printf true || printf false)"
    ;;
  load)
    require_root
    require_pf_enabled
    manifest_python validate >/dev/null
    render_rules | "$PFCTL" -n -a "$ANCHOR" -f - >/dev/null || die 'rendered anchor rules failed syntax validation'
    check_anchor_ownership "$REPLACE_OWNED"

    backup_dir="/var/backups/dsh-agent-browser/anchor-$(date +%Y%m%d%H%M%S)-$$"
    install -d -o root -g wheel -m 0700 "$backup_dir" || die 'cannot create anchor backup directory'
    printf '%s\n' "$CURRENT_ANCHOR_RULES" > "$backup_dir/rules.before.txt" || die 'cannot save anchor rules backup'
    chown root:wheel "$backup_dir/rules.before.txt" || die 'cannot set anchor backup ownership'
    chmod 0600 "$backup_dir/rules.before.txt" || die 'cannot set anchor backup mode'
    render_rules | "$PFCTL" -a "$ANCHOR" -f - || die 'cannot load dedicated anchor rules'
    require_pf_enabled
    validate_active_rules || die 'active anchor rules do not exactly match the manifest'
    ;;
  clear)
    require_root
    "$PFCTL" -a "$ANCHOR" -F rules
    remaining="$("$PFCTL" -a "$ANCHOR" -s rules 2>/dev/null)" || die 'cannot verify dedicated anchor after clear'
    [[ -z "$remaining" ]] || die 'dedicated anchor is not empty after clear'
    ;;
  *)
    usage >&2
    exit 64
    ;;
esac
