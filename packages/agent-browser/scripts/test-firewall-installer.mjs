import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const scriptsDir = join(root, 'scripts')
const installer = join(scriptsDir, 'install-firewall.sh')
const fwctl = join(scriptsDir, 'firewall-fwctl.sh')
const rollback = join(scriptsDir, 'rollback-firewall.sh')
const dsclGroup = join(scriptsDir, 'dscl-group.sh')
const runner = join(scriptsDir, 'run-firewall-root-canary.sh')
const chromium = process.env.DSH_FIREWALL_TEST_CHROMIUM ?? '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
// The installer refuses --user that differs from the invoking user, so tests must use the real one.
const callerUser = process.env.USER ?? userInfo().username

function runScript(script, args, options = {}) {
  return spawnSync('/bin/bash', [script, ...args], {
    cwd: options.cwd ?? root,
    encoding: 'utf8',
    env: { ...process.env, ...(options.env ?? {}) },
    timeout: options.timeout ?? 15_000,
  })
}

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-firewall-installer-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeExecutable(path, body) {
  writeFileSync(path, body, 'utf8')
  chmodSync(path, 0o755)
}

function makeFakeBin(t, options = {}) {
  const dir = makeTempDir(t)
  const mutatorLog = join(dir, 'mutators.log')
  const readOnlyLog = join(dir, 'readonly.log')

  for (const name of [
    'sudo',
    'install',
    'codesign',
    'chown',
    'chmod',
    'mkdir',
    'cp',
    'mv',
    'rm',
    'tee',
    'touch',
    'mktemp',
  ]) {
    writeExecutable(
      join(dir, name),
      `#!/bin/bash\nprintf '%s\\n' "${name} $*" >> "$MUTATOR_LOG"\nexit 97\n`,
    )
  }

  writeExecutable(
    join(dir, 'dscl'),
    `#!/bin/bash
printf '%s\\n' "dscl $*" >> "$READONLY_LOG"
if [[ "\${1:-}" == "." && "\${2:-}" == "-read" ]]; then
  record="\${3:-}"
  attribute="\${4:-}"
  group="\${record##*/}"
  if [[ -n "\${FAKE_READ_FAIL_GROUP:-}" && "$group" == "\${FAKE_READ_FAIL_GROUP}" && ( -z "\${FAKE_READ_FAIL_ATTR:-}" || "$attribute" == "\${FAKE_READ_FAIL_ATTR}" ) ]]; then
    printf '%s\\n' 'Directory Services error: fake read failure' >&2
    exit 1
  fi
  if [[ "$attribute" == "GroupMembership" ]]; then
    if [[ -n "\${FAKE_GROUP_NAME:-}" && "$group" == "\${FAKE_GROUP_NAME}" ]]; then
      if [[ -n "\${FAKE_GROUP_MEMBERSHIP_NO_SUCH_KEY:-}" ]]; then
        printf '%s\\n' 'No such key: GroupMembership' >&2
        exit 0
      fi
      printf 'GroupMembership: %s\\n' "\${FAKE_GROUP_MEMBERS:-}"
      exit 0
    fi
    printf '%s\\n' 'eDSRecordNotFound' >&2
    exit 1
  fi
  if [[ -n "\${FAKE_GROUP_NAME:-}" && "$group" == "\${FAKE_GROUP_NAME}" ]]; then
    printf 'PrimaryGroupID: %s\\n' "\${FAKE_GROUP_GID:-0}"
    exit 0
  fi
  printf '%s\\n' 'eDSRecordNotFound' >&2
  exit 1
fi
if [[ "\${1:-}" == "." && "\${2:-}" == "-search" ]]; then
  search_path="\${3:-}"
  search_gid="\${5:-}"
  if [[ -n "\${FAKE_SEARCH_FAIL_PATH:-}" && "$search_path" == "\${FAKE_SEARCH_FAIL_PATH}" ]]; then
    exit 1
  fi
  if [[ "$search_path" == "/Users" && -n "\${FAKE_USER_GID_COLLISION:-}" && "$search_gid" == "\${FAKE_USER_GID_COLLISION}" ]]; then
    printf '%s\\t\\tPrimaryGroupID = (\\n    %s\\n)\\n' "\${FAKE_USER_GID_COLLISION_NAME:-other-user}" "$search_gid"
  fi
  if [[ "$search_path" == "/Groups" && -n "\${FAKE_GID_COLLISION:-}" && "$search_gid" == "\${FAKE_GID_COLLISION}" ]]; then
    printf '%s\\t\\tPrimaryGroupID = (\\n    %s\\n)\\n' "\${FAKE_GID_COLLISION_NAME:-other-group}" "$search_gid"
  fi
  if [[ "$search_path" == "/Groups" && -n "\${FAKE_SEARCH_SAME_GROUP:-}" && "$search_gid" == "\${FAKE_GROUP_GID:-}" ]]; then
    printf '%s\\t\\tPrimaryGroupID = (\\n    %s\\n)\\n' "\${FAKE_GROUP_NAME:-dsh-ab-00}" "$search_gid"
  fi
  exit 0
fi
printf '%s\\n' "dscl $*" >> "$MUTATOR_LOG"
exit 97
`,
  )

  writeExecutable(
    join(dir, 'lsof'),
    `#!/bin/bash
printf '%s\\n' "lsof $*" >> "$READONLY_LOG"
if [[ -n "\${FAKE_LSOF_ERROR_PORT:-}" && "$*" == *"\${FAKE_LSOF_ERROR_PORT}"* ]]; then
  printf '%s\\n' 'lsof: fake inspection error' >&2
  exit 2
fi
if [[ -n "\${FAKE_BUSY_PORT:-}" && "$*" == *"\${FAKE_BUSY_PORT}"* ]]; then
  printf 'fake-listener 1 root 0u IPv4 TCP *:%s (LISTEN)\\n' "\${FAKE_BUSY_PORT}"
  exit 0
fi
exit 1
`,
  )

  writeExecutable(
    join(dir, 'pfctl'),
    `#!/bin/bash
printf '%s\\n' "pfctl $*" >> "$READONLY_LOG"
for arg in "$@"; do
  if [[ "$arg" == "-n" || "$arg" == "-s" ]]; then
    while IFS= read -r _; do :; done
    exit 0
  fi
done
printf '%s\\n' "pfctl $*" >> "$MUTATOR_LOG"
exit 97
`,
  )

  writeExecutable(
    join(dir, 'visudo'),
    `#!/bin/bash
printf '%s\\n' "visudo $*" >> "$READONLY_LOG"
if [[ "\${1:-}" == "-cf" ]]; then
  exit 0
fi
printf '%s\\n' "visudo $*" >> "$MUTATOR_LOG"
exit 97
`,
  )

  return {
    dir,
    mutatorLog,
    readOnlyLog,
    env: {
      PATH: `${dir}:/usr/bin:/bin:/usr/sbin:/sbin`,
      MUTATOR_LOG: mutatorLog,
      READONLY_LOG: readOnlyLog,
      ...(options.env ?? {}),
    },
  }
}

function assertNoMutations(fake) {
  if (existsSync(fake.mutatorLog)) {
    assert.equal(readFileSync(fake.mutatorLog, 'utf8'), '', 'dry-run invoked a mutating command')
  }
}

function extractHeredoc(source, delimiter) {
  const pattern = new RegExp(`<<'${delimiter}'\\r?\\n([\\s\\S]*?)\\r?\\n${delimiter}`)
  const match = pattern.exec(source)
  assert.ok(match, `missing ${delimiter} heredoc`)
  return match[1]
}

function extractSection(output, begin, end) {
  const start = output.indexOf(begin)
  assert.notEqual(start, -1, `missing section start: ${begin}`)
  const stop = output.indexOf(end, start + begin.length)
  assert.notEqual(stop, -1, `missing section end: ${end}`)
  return output.slice(start + begin.length, stop).trim()
}

test('dry-run renders a plan without invoking mutating commands', t => {
  const fake = makeFakeBin(t)
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser],
    { env: fake.env },
  )

  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  assertNoMutations(fake)
  assert.match(result.stdout, /dry-run/i)
  assert.match(result.stdout, /dsh-ab-00/)
  assert.match(result.stdout, /dsh-ab-01/)
  assert.match(result.stdout, /43120/)
  assert.match(result.stdout, /43121/)
  assert.match(result.stdout, /com\.apple\/dsh-agent-browser/)
  assert.match(result.stdout, /main_rules_managed_block=/)
  assert.match(result.stdout, /load anchor "com\.apple\/dsh-agent-browser" from "\/usr\/local\/libexec\/dsh-agent-browser\/pf-rules\.conf"/)
  assert.ok(result.stdout.includes(chromium), 'dry-run must include the exact Host Chromium executable')
})

test('dry-run rejects an existing slot group with a conflicting gid', t => {
  const fake = makeFakeBin(t, {
    env: { FAKE_GROUP_NAME: 'dsh-ab-01', FAKE_GROUP_GID: '999' },
  })
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser],
    { env: fake.env },
  )

  assert.notEqual(result.status, 0, 'conflicting group must fail closed')
  assert.match(`${result.stdout}\n${result.stderr}`, /dsh-ab-01.*(exists|conflict|gid)/i)
  assertNoMutations(fake)
})

test('dry-run refuses to take over a matching slot group without a valid reinstall receipt', t => {
  const fake = makeFakeBin(t, {
    env: { FAKE_GROUP_NAME: 'dsh-ab-00', FAKE_GROUP_GID: '42000' },
  })
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser],
    { env: fake.env },
  )
  assert.notEqual(result.status, 0, 'fresh install must not adopt or later delete a pre-existing group')
  assert.match(`${result.stdout}\n${result.stderr}`, /dsh-ab-00.*(receipt|reinstall|already exists|refus)/i)
  assertNoMutations(fake)
})

test('dry-run rejects an existing slot group with non-empty membership', t => {
  const fake = makeFakeBin(t, {
    env: { FAKE_GROUP_NAME: 'dsh-ab-00', FAKE_GROUP_GID: '42000', FAKE_GROUP_MEMBERS: 'unrelated-user' },
  })
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser],
    { env: fake.env },
  )

  assert.notEqual(result.status, 0, 'non-empty slot group membership must fail closed')
  assert.match(`${result.stdout}\n${result.stderr}`, /dsh-ab-00.*(membership|members|empty)/i)
  assertNoMutations(fake)
})

test('dry-run rejects a user primary gid collision', t => {
  const fake = makeFakeBin(t, {
    env: { FAKE_USER_GID_COLLISION: '42000', FAKE_USER_GID_COLLISION_NAME: 'unrelated-user' },
  })
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser],
    { env: fake.env },
  )
  assert.notEqual(result.status, 0, 'user primary gid collision must fail closed')
  assert.match(`${result.stdout}\n${result.stderr}`, /42000.*primary gid.*unrelated-user/i)
  assertNoMutations(fake)
})

test('dry-run fails closed when user or group gid search fails', t => {
  for (const searchPath of ['/Users', '/Groups']) {
    const fake = makeFakeBin(t, { env: { FAKE_SEARCH_FAIL_PATH: searchPath } })
    const result = runScript(
      installer,
      ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser],
      { env: fake.env },
    )
    assert.notEqual(result.status, 0, `failed ${searchPath} gid search must fail closed`)
    assert.match(`${result.stdout}\n${result.stderr}`, /cannot verify .*gid collision/i)
    assertNoMutations(fake)
  }
})

test('dscl-group helper distinguishes true absence from directory service failure', t => {
  const absentFake = makeFakeBin(t)
  const absent = runScript(dsclGroup, ['read', 'dsh-ab-00', 'PrimaryGroupID'], { env: absentFake.env })
  assert.equal(absent.status, 10, `stdout:\n${absent.stdout}\nstderr:\n${absent.stderr}`)

  const errorFake = makeFakeBin(t, {
    env: { FAKE_READ_FAIL_GROUP: 'dsh-ab-00', FAKE_READ_FAIL_ATTR: 'PrimaryGroupID' },
  })
  const failed = runScript(dsclGroup, ['read', 'dsh-ab-00', 'PrimaryGroupID'], { env: errorFake.env })
  assert.notEqual(failed.status, 0)
  assert.notEqual(failed.status, 10, 'directory service errors must not be classified as absent')
  assert.match(`${failed.stdout}\n${failed.stderr}`, /Directory Services error|cannot read group/i)
})

test('dscl-group helper treats exact GroupMembership No such key as authoritative empty', t => {
  const fake = makeFakeBin(t, {
    env: {
      FAKE_GROUP_NAME: 'dsh-ab-00',
      FAKE_GROUP_GID: '42000',
      FAKE_GROUP_MEMBERSHIP_NO_SUCH_KEY: '1',
    },
  })
  const result = runScript(dsclGroup, ['read', 'dsh-ab-00', 'GroupMembership'], { env: fake.env })
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  assert.equal(result.stdout.trim(), 'GroupMembership:')
  assert.equal(result.stderr, '')
})

test('dscl-group helper parses real multiline search output without treating values as records', t => {
  const collisionFake = makeFakeBin(t, {
    env: { FAKE_GID_COLLISION: '42000', FAKE_GID_COLLISION_NAME: 'other-group' },
  })
  const collision = runScript(dsclGroup, ['search-gid', '/Groups', '42000'], { env: collisionFake.env })
  assert.equal(collision.status, 0, `stdout:\n${collision.stdout}\nstderr:\n${collision.stderr}`)
  assert.equal(collision.stdout.trim(), 'other-group')

  const sameGroupFake = makeFakeBin(t, {
    env: {
      FAKE_GROUP_NAME: 'dsh-ab-00',
      FAKE_GROUP_GID: '42000',
      FAKE_SEARCH_SAME_GROUP: '1',
    },
  })
  const sameGroup = runScript(dsclGroup, ['search-gid', '/Groups', '42000'], { env: sameGroupFake.env })
  assert.equal(sameGroup.status, 0, `stdout:\n${sameGroup.stdout}\nstderr:\n${sameGroup.stderr}`)
  assert.equal(sameGroup.stdout.trim(), 'dsh-ab-00')
})

test('dry-run fails closed on group PrimaryGroupID read errors', t => {
  const fake = makeFakeBin(t, {
    env: { FAKE_READ_FAIL_GROUP: 'dsh-ab-00', FAKE_READ_FAIL_ATTR: 'PrimaryGroupID' },
  })
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser],
    { env: fake.env },
  )
  assert.notEqual(result.status, 0, 'group read errors must fail closed')
  assert.match(`${result.stdout}\n${result.stderr}`, /cannot read group|Directory Services error|PrimaryGroupID/i)
  assertNoMutations(fake)
})

test('dry-run fails closed when GroupMembership cannot be read', t => {
  const fake = makeFakeBin(t, {
    env: {
      FAKE_GROUP_NAME: 'dsh-ab-00',
      FAKE_GROUP_GID: '42000',
      FAKE_READ_FAIL_GROUP: 'dsh-ab-00',
      FAKE_READ_FAIL_ATTR: 'GroupMembership',
    },
  })
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser],
    { env: fake.env },
  )
  assert.notEqual(result.status, 0, 'GroupMembership read errors must fail closed')
  assert.match(`${result.stdout}\n${result.stderr}`, /cannot read group|Directory Services error|GroupMembership/i)
  assertNoMutations(fake)
})

test('dry-run rejects numeric values too large for safe Bash arithmetic', t => {
  const fake = makeFakeBin(t)
  for (const args of [
    ['--slots', '18446744073709551617'],
    ['--gid-base', '18446744073709551617'],
    ['--port-base', '18446744073709551617'],
  ]) {
    const result = runScript(
      installer,
      ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser, ...args],
      { env: fake.env },
    )
    assert.notEqual(result.status, 0, `oversized argument must fail closed: ${args.join(' ')}`)
    assert.match(`${result.stdout}\n${result.stderr}`, /(too large|range|integer|digits)/i)
  }
  assertNoMutations(fake)
})

test('existing install root must be empty or have a valid manifest and receipt', t => {
  const source = readFileSync(installer, 'utf8')
  const start = source.indexOf('check_existing_layout() {')
  const end = source.indexOf('\n}\n\nprint_dry_run()', start)
  assert.ok(start >= 0 && end > start, 'cannot extract check_existing_layout fixture')
  const functionSource = source.slice(start, end + 3)
  const dir = makeTempDir(t)
  const harness = join(dir, 'check-existing-layout.sh')
  writeExecutable(harness, `#!/bin/bash
set -euo pipefail
die() { printf 'error: %s\\n' "$*" >&2; exit 1; }
slot_id() { printf 'ab-%02d' "$1"; }
INSTALL_ROOT="$1"
RECEIPT_FILE="$2"
SLOTS=1
GID_BASE=42000
PORT_BASE=43120
${functionSource}
check_existing_layout
`)

  const emptyRoot = join(dir, 'empty-root')
  mkdirSync(emptyRoot)
  const empty = runScript(harness, [emptyRoot, join(emptyRoot, 'install-receipt.json')])
  assert.equal(empty.status, 0, `stdout:\n${empty.stdout}\nstderr:\n${empty.stderr}`)

  const dirtyRoot = join(dir, 'dirty-root')
  mkdirSync(dirtyRoot)
  writeFileSync(join(dirtyRoot, 'unlisted.txt'), 'must not survive a fresh install\n')
  const dirty = runScript(harness, [dirtyRoot, join(dirtyRoot, 'install-receipt.json')])
  assert.notEqual(dirty.status, 0, 'non-empty unowned install root must fail closed')
  assert.match(`${dirty.stdout}\n${dirty.stderr}`, /non-empty without a valid manifest and receipt/i)
})

test('dry-run refuses to grant sudoers to a non-invoking user', t => {
  const fake = makeFakeBin(t)
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', 'nobody'],
    { env: fake.env },
  )

  assert.notEqual(result.status, 0, 'sudoers target must be the invoking user')
  assert.match(`${result.stdout}\n${result.stderr}`, /(invoking|current) user|must match/i)
  assertNoMutations(fake)
})

test('dry-run rejects an occupied slot port', t => {
  const fake = makeFakeBin(t, { env: { FAKE_BUSY_PORT: '43121' } })
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser],
    { env: fake.env },
  )

  assert.notEqual(result.status, 0, 'occupied port must fail closed')
  assert.match(`${result.stdout}\n${result.stderr}`, /43121.*(occupied|in use|listener)/i)
  assertNoMutations(fake)
})

test('dry-run fails closed when lsof cannot inspect a slot port', t => {
  const fake = makeFakeBin(t, { env: { FAKE_LSOF_ERROR_PORT: '43121' } })
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser],
    { env: fake.env },
  )
  assert.notEqual(result.status, 0, 'lsof inspection errors must not be treated as an unused port')
  assert.match(`${result.stdout}\n${result.stderr}`, /43121.*(cannot|inspect|check|lsof)|lsof.*43121/i)
  assertNoMutations(fake)
})

test('dry-run rejects a port range that overflows the TCP port space', t => {
  const fake = makeFakeBin(t)
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '65535', '--user', callerUser],
    { env: fake.env },
  )

  assert.notEqual(result.status, 0, 'overflowing port range must fail closed')
  assert.match(`${result.stdout}\n${result.stderr}`, /port.*(range|overflow|65535)/i)
  assertNoMutations(fake)
})

test('dry-run rejects leading-zero numeric arguments instead of interpreting them as octal', t => {
  const fake = makeFakeBin(t)
  for (const args of [
    ['--slots', '010'],
    ['--gid-base', '042000'],
    ['--port-base', '043120'],
  ]) {
    const result = runScript(
      installer,
      ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser, ...args],
      { env: fake.env },
    )
    assert.notEqual(result.status, 0, `leading-zero argument must fail closed: ${args.join(' ')}`)
    assert.match(`${result.stdout}\n${result.stderr}`, /(unsigned integer|leading zero|decimal)/i)
  }
  assertNoMutations(fake)
})

test('dry-run sudoers grants only status, verify-install, and exact check-slot commands', t => {
  const fake = makeFakeBin(t)
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser],
    { env: fake.env },
  )

  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  const sudoers = extractSection(result.stdout, '# BEGIN SUDOERS', '# END SUDOERS')
  const lines = sudoers.split('\n').map(line => line.trim()).filter(Boolean)
  assert.deepEqual(lines, [
    `${callerUser} ALL=(root) NOPASSWD: /usr/local/libexec/dsh-agent-browser/fwctl status`,
    `${callerUser} ALL=(root) NOPASSWD: /usr/local/libexec/dsh-agent-browser/fwctl verify-install`,
    `${callerUser} ALL=(root) NOPASSWD: /usr/local/libexec/dsh-agent-browser/fwctl check-slot ab-00`,
    `${callerUser} ALL=(root) NOPASSWD: /usr/local/libexec/dsh-agent-browser/fwctl check-slot ab-01`,
  ])
  assert.doesNotMatch(sudoers, /load|clear|\*/)
  assertNoMutations(fake)
})

test('dry-run PF rules are grouped, quick, ordered, and cover inet/inet6 TCP/UDP blocks', t => {
  const fake = makeFakeBin(t)
  const result = runScript(
    installer,
    ['--dry-run', '--chromium', chromium, '--slots', '2', '--gid-base', '42000', '--port-base', '43120', '--user', callerUser],
    { env: fake.env },
  )

  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  const rules = extractSection(result.stdout, '# BEGIN PF RULES', '# END PF RULES')
  const lines = rules.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))

  for (const [index, gid] of [42000, 42001].entries()) {
    const slotRules = lines.filter(line => line.includes(`group ${gid}`))
    assert.equal(slotRules.length, 5, `slot ${index} must have one pass and four explicit blocks`)
    assert.match(slotRules[0], /^pass out quick on lo0 inet proto tcp /)
    assert.match(slotRules[0], new RegExp(`port ${43120 + index} `))
    assert.ok(slotRules.slice(1).every(line => /^block (out|in) quick inet6? proto \{ tcp, udp \}/.test(line)))
    assert.ok(slotRules.some(line => /^block out quick inet proto/.test(line)))
    assert.ok(slotRules.some(line => /^block out quick inet6 proto/.test(line)))
    assert.ok(slotRules.some(line => /^block in quick inet proto/.test(line)))
    assert.ok(slotRules.some(line => /^block in quick inet6 proto/.test(line)))
  }
  assertNoMutations(fake)
})

test('rollback dry-run rejects paths outside the exact installation roots', t => {
  const dir = makeTempDir(t)
  const fake = makeFakeBin(t)
  const manifest = join(dir, 'manifest.json')
  writeFileSync(
    manifest,
    `${JSON.stringify({
      version: 1,
      anchor: 'com.apple/dsh-agent-browser',
      mainRules: {
        path: '/etc/pf.conf',
        managedBlock: 'com.apple/dsh-agent-browser',
        backup: '/var/backups/dsh-agent-browser/test/pf.conf',
        installed: true,
      },
      paths: [{ path: '/usr/local/libexec/dsh-agent-browser/../../etc/passwd', type: 'file' }],
      groups: [{ name: 'dsh-ab-00', gid: 42000 }],
    }, null, 2)}\n`,
    'utf8',
  )

  const result = runScript(rollback, ['--dry-run', '--manifest', manifest], { env: fake.env })
  assert.notEqual(result.status, 0, 'path traversal must fail closed')
  assert.match(`${result.stdout}\n${result.stderr}`, /(outside|unsafe|invalid|escape|path)/i)
  assertNoMutations(fake)
})

test('rollback rejects a receipt mainRules target outside the exact managed config path', t => {
  const dir = makeTempDir(t)
  const fake = makeFakeBin(t)
  const manifest = join(dir, 'manifest.json')
  writeFileSync(
    manifest,
    `${JSON.stringify({
      version: 1,
      anchor: 'com.apple/dsh-agent-browser',
      mainRules: {
        path: '/etc/passwd',
        managedBlock: 'com.apple/dsh-agent-browser',
        backup: '/var/backups/dsh-agent-browser/test/pf.conf',
        installed: true,
      },
      paths: [{ path: '/usr/local/libexec/dsh-agent-browser/fwctl', type: 'file' }],
      groups: [{ name: 'dsh-ab-00', gid: 42000 }],
    }, null, 2)}\n`,
    'utf8',
  )

  const result = runScript(rollback, ['--dry-run', '--manifest', manifest], { env: fake.env })
  assert.notEqual(result.status, 0, 'invalid mainRules target must fail closed')
  assert.match(`${result.stdout}\n${result.stderr}`, /mainRules|main rules|target/i)
  assertNoMutations(fake)
})

test('rollback dry-run accepts only manifest-listed exact paths and groups', t => {
  const dir = makeTempDir(t)
  const fake = makeFakeBin(t)
  const manifest = join(dir, 'manifest.json')
  writeFileSync(
    manifest,
    `${JSON.stringify({
      version: 1,
      anchor: 'com.apple/dsh-agent-browser',
      mainRules: {
        path: '/etc/pf.conf',
        managedBlock: 'com.apple/dsh-agent-browser',
        backup: '/var/backups/dsh-agent-browser/test/pf.conf',
        installed: true,
      },
      paths: [
        { path: '/usr/local/libexec/dsh-agent-browser/fwctl', type: 'file' },
        { path: '/etc/sudoers.d/dsh-agent-browser', type: 'file' },
      ],
      groups: [{ name: 'dsh-ab-00', gid: 42000 }],
    }, null, 2)}\n`,
    'utf8',
  )

  const result = runScript(rollback, ['--dry-run', '--manifest', manifest], { env: fake.env })
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  assert.match(result.stdout, /\/usr\/local\/libexec\/dsh-agent-browser\/fwctl/)
  assert.match(result.stdout, /\/etc\/sudoers\.d\/dsh-agent-browser/)
  assert.match(result.stdout, /dsh-ab-00/)
  assert.match(result.stdout, /42000/)
  assert.match(result.stdout, /main_rules remove_managed_block/)
  assert.match(result.stdout, /\/var\/backups\/dsh-agent-browser\/test\/pf\.conf/)
  assertNoMutations(fake)
})

test('rollback treats an already absent receipt-listed group as success', t => {
  const source = readFileSync(rollback, 'utf8')
  const start = source.indexOf('verify_group() {')
  const end = source.indexOf('\n}\n\nscan_all_slot_gids()', start)
  assert.ok(start >= 0 && end > start, 'cannot extract rollback group fixture')
  const functionSource = source.slice(start, end + 3)
  const dir = makeTempDir(t)
  const helper = join(dir, 'dscl-group.sh')
  writeExecutable(helper, `#!/bin/bash
case "$1" in
  read|delete) exit 10 ;;
  *) exit 1 ;;
esac
`)
  const harness = join(dir, 'rollback-group.sh')
  writeExecutable(harness, `#!/bin/bash
set -euo pipefail
die() { printf 'error: %s\\n' "$*" >&2; exit 1; }
DSCL_GROUP_HELPER="$1"
${functionSource}
verify_group dsh-ab-00 42000
delete_group dsh-ab-00 42000
`)
  const result = runScript(harness, [helper])
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
})

test('installer publishes sudoers atomically and verifies the target user NOPASSWD grants', () => {
  const source = readFileSync(installer, 'utf8')
  assert.match(source, /mktemp \/etc\/sudoers\.d\/\.dsh-agent-browser\.XXXXXX/)
  assert.match(source, /visudo -cf "\$staging"/)
  assert.match(source, /chown root:wheel "\$staging"/)
  assert.match(source, /chmod 0440 "\$staging"/)
  assert.match(source, /mv -f -- "\$staging" "\$SUDOERS_FILE"/)
  assert.match(source, /visudo -cf "\$SUDOERS_FILE"/)
  assert.match(source, /restore.*sudoers|sudoers.*restore/i)
  assert.match(source, /sudo -n -u "\$USER_NAME"/)
  assert.match(source, /sudo -n -- "\$INSTALL_ROOT\/fwctl" status/)
  assert.match(source, /sudo -n -- "\$INSTALL_ROOT\/fwctl" verify-install/)
  assert.match(source, /sudo -n -- "\$INSTALL_ROOT\/fwctl" check-slot ab-00/)
  assert.match(source, /user_status_json/)
  assert.match(source, /user_verify_install_json/)
  assert.match(source, /user_slot_json/)
  assert.match(source, /NOPASSWD.*(failed|not|verification)|(?:failed|not|verification).*NOPASSWD/i)
  assert.match(source, /Rollback command: sudo \/bin\/bash %q/)
})

test('attestation is receipt-listed, invalidated before reinstall, and exactly removed by rollback', t => {
  const installerSource = readFileSync(installer, 'utf8')
  const fwctlSource = readFileSync(fwctl, 'utf8')
  const rollbackSource = readFileSync(rollback, 'utf8')
  assert.match(installerSource, /root-canary-attestation\.json/)
  assert.match(installerSource, /remove_stale_attestation/)
  assert.match(fwctlSource, /root-canary-attestation\.json/)
  assert.match(fwctlSource, /check_regular_file\(attestation_path, 0o644\)/)
  assert.match(rollbackSource, /root-canary-attestation\.json/)
  assert.match(rollbackSource, /remove_launch_artifacts[\s\S]*root-canary-attestation\.json/)

  const dir = makeTempDir(t)
  const fake = makeFakeBin(t)
  const receipt = join(dir, 'install-receipt.json')
  writeFileSync(receipt, `${JSON.stringify({
    version: 1,
    anchor: 'com.apple/dsh-agent-browser',
    paths: [
      { path: '/usr/local/libexec/dsh-agent-browser/install-receipt.json', type: 'file' },
      { path: '/usr/local/libexec/dsh-agent-browser/root-canary-attestation.json', type: 'file' },
    ],
    groups: [{ name: 'dsh-ab-00', gid: 42000 }],
  }, null, 2)}\n`)
  const result = runScript(rollback, ['--dry-run', '--manifest', receipt], { env: fake.env })
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  assert.match(result.stdout, /file \/usr\/local\/libexec\/dsh-agent-browser\/root-canary-attestation\.json/)
  assertNoMutations(fake)
})

test('installer bootstraps root-owned source and drops build, codesign, and gidcheck to target user', () => {
  const source = readFileSync(installer, 'utf8')
  assert.match(source, /PY_BOOTSTRAP_SOURCE_BUNDLE/)
  assert.match(source, /bootstrap_root_owned_installer/)
  assert.match(source, /run_as_target_user \/bin\/bash "\$BUILD_SCRIPT"/)
  assert.match(source, /run_as_target_user \/usr\/bin\/codesign --verify --strict/)
  assert.match(source, /run_as_target_user "\$checker" --gid/)
  assert.doesNotMatch(source, /^\s*codesign --force/m)
  assert.doesNotMatch(source, /^\s*\/bin\/bash "\$BUILD_SCRIPT"/m)
  assert.match(source, /targetUser.*name.*uid/)
  assert.match(source, /root-canary-source/)
  const rollbackSource = readFileSync(rollback, 'utf8')
  assert.match(rollbackSource, /sudo -n -u "\$TARGET_USER"/)
  assert.match(rollbackSource, /root will not execute it/)
})

test('fwctl verify-install is read-only and validates manifest, receipt, sudoers, and launchers', () => {
  const source = readFileSync(fwctl, 'utf8')
  assert.match(source, /verify-install/)
  assert.match(source, /manifest_python verify-install/)
  assert.match(source, /visudo -cf/)
  assert.match(source, /expected_sudoers/)
  assert.match(source, /SUDO_USER/)
  assert.match(source, /rootCanaryAttestation/)
  const commandStart = source.indexOf('\n  verify-install)')
  const commandEnd = source.indexOf('\n  validate)', commandStart)
  assert.ok(commandStart >= 0 && commandEnd > commandStart, 'missing verify-install command branch')
  assert.doesNotMatch(source.slice(commandStart, commandEnd), /pfctl[^\n]*-f|pfctl[^\n]*-F|load|clear/)
})

test('fwctl verify-install fixture enforces exact sudoers and attestation metadata', async t => {
  const dir = makeTempDir(t)
  const rawInstallRoot = join(dir, 'install-root')
  mkdirSync(rawInstallRoot, { recursive: true })
  const installRoot = realpathSync(rawInstallRoot)
  const currentUser = userInfo()
  const slotsRoot = join(installRoot, 'slots')
  const slotRoot = join(slotsRoot, 'ab-00')
  const sourceBundleRoot = join(installRoot, 'root-canary-source')
  const canaryBundleRoot = join(installRoot, 'root-canary-staging')
  mkdirSync(slotRoot, { recursive: true })
  mkdirSync(join(sourceBundleRoot, 'scripts'), { recursive: true })
  mkdirSync(join(sourceBundleRoot, 'packages', 'host', 'src'), { recursive: true })
  mkdirSync(join(sourceBundleRoot, 'packages', 'host', 'helper', 'build', 'SandboxChromiumHelper.app', 'Contents', 'MacOS'), { recursive: true })
  mkdirSync(join(sourceBundleRoot, 'packages', 'host', 'test', 'firewall-canary-fixtures'), { recursive: true })
  mkdirSync(join(canaryBundleRoot, 'scripts'), { recursive: true })
  const sudoersPath = join(dir, 'sudoers')
  const manifestPath = join(installRoot, 'manifest.json')
  const receiptPath = join(installRoot, 'install-receipt.json')
  const attestationPath = join(installRoot, 'root-canary-attestation.json')
  const launcherPath = join(slotRoot, 'chromium-launcher')
  writeFileSync(launcherPath, 'launcher-bytes')
  chmodSync(launcherPath, 0o2755)
  const installedRunner = join(installRoot, 'root-canary-runner.sh')
  const installedInstaller = join(installRoot, 'install-firewall.sh')
  const installedWrapper = join(installRoot, 'root-canary-wrapper.sh')
  const scriptHashesPath = join(installRoot, 'script-hashes.json')
  writeFileSync(installedRunner, 'runner-bytes')
  chmodSync(installedRunner, 0o755)
  writeFileSync(installedInstaller, 'installer-bytes')
  chmodSync(installedInstaller, 0o644)
  writeFileSync(installedWrapper, 'wrapper-bytes')
  chmodSync(installedWrapper, 0o755)
  writeFileSync(join(sourceBundleRoot, 'scripts', 'run-firewall-root-canary.sh'), 'runner-bytes')
  chmodSync(join(sourceBundleRoot, 'scripts', 'run-firewall-root-canary.sh'), 0o644)
  writeFileSync(join(sourceBundleRoot, 'scripts', 'install-firewall.sh'), 'installer-bytes')
  chmodSync(join(sourceBundleRoot, 'scripts', 'install-firewall.sh'), 0o644)
  for (const name of ['firewall-fwctl.sh', 'rollback-firewall.sh', 'dscl-group.sh', 'firewall-canary.mjs', 'firewall-lock-canary.mjs', 'firewall-host-canary.mjs']) {
    writeFileSync(join(sourceBundleRoot, 'scripts', name), `${name}-bytes`)
    chmodSync(join(sourceBundleRoot, 'scripts', name), 0o644)
  }
  writeFileSync(join(sourceBundleRoot, 'packages', 'host', 'package.json'), '{}\n')
  chmodSync(join(sourceBundleRoot, 'packages', 'host', 'package.json'), 0o644)
  writeFileSync(join(sourceBundleRoot, 'packages', 'host', 'src', 'example.js'), 'export const ok = true\n')
  chmodSync(join(sourceBundleRoot, 'packages', 'host', 'src', 'example.js'), 0o644)
  for (const name of ['build-firewall-tools.sh', 'setgid-chromium.c', 'gidcheck.c', 'sandbox-launch.mjs']) {
    writeFileSync(join(sourceBundleRoot, 'packages', 'host', 'helper', name), `${name}-bytes`)
    chmodSync(join(sourceBundleRoot, 'packages', 'host', 'helper', name), 0o644)
  }
  writeFileSync(join(sourceBundleRoot, 'packages', 'host', 'helper', 'build', 'SandboxChromiumHelper.app', 'Contents', 'MacOS', 'SandboxChromiumHelper'), 'helper-bytes')
  chmodSync(join(sourceBundleRoot, 'packages', 'host', 'helper', 'build', 'SandboxChromiumHelper.app', 'Contents', 'MacOS', 'SandboxChromiumHelper'), 0o755)
  writeFileSync(join(sourceBundleRoot, 'packages', 'host', 'test', 'firewall-canary-fixtures', 'fixture.txt'), 'fixture-bytes')
  chmodSync(join(sourceBundleRoot, 'packages', 'host', 'test', 'firewall-canary-fixtures', 'fixture.txt'), 0o644)
  writeFileSync(join(canaryBundleRoot, 'scripts', 'firewall-canary.mjs'), 'canary-bytes')
  chmodSync(join(canaryBundleRoot, 'scripts', 'firewall-canary.mjs'), 0o644)
  for (const [name, mode] of [['fwctl', 0o755], ['gidcheck', 0o755], ['chromium-allowlist.txt', 0o644], ['pf-rules.conf', 0o644]]) {
    writeFileSync(join(installRoot, name), `${name}\n`)
    chmodSync(join(installRoot, name), mode)
  }
  const launcherSha256 = createHash('sha256').update('launcher-bytes').digest('hex')
  writeFileSync(manifestPath, `${JSON.stringify({
    version: 1,
    anchor: 'com.apple/dsh-agent-browser',
    fwctl: join(installRoot, 'fwctl'),
    gidcheck: join(installRoot, 'gidcheck'),
    allowlist: join(installRoot, 'chromium-allowlist.txt'),
    slots: [{
      id: 'ab-00',
      group: 'dsh-ab-00',
      gid: 42000,
      proxyPort: 43120,
      launcher: launcherPath,
      launcherSha256,
    }],
  }, null, 2)}\n`)
  chmodSync(manifestPath, 0o644)
  const receiptPaths = [
    [installRoot, 'dir'],
    [slotsRoot, 'dir'],
    [join(installRoot, 'fwctl'), 'file'],
    [join(installRoot, 'gidcheck'), 'file'],
    [join(installRoot, 'chromium-allowlist.txt'), 'file'],
    [join(installRoot, 'pf-rules.conf'), 'file'],
    [manifestPath, 'file'],
    [receiptPath, 'file'],
    [attestationPath, 'file'],
    [installedRunner, 'file'],
    [installedInstaller, 'file'],
    [installedWrapper, 'file'],
    [scriptHashesPath, 'file'],
    [sudoersPath, 'file'],
    [slotRoot, 'dir'],
    [launcherPath, 'file'],
  ].map(([entryPath, type]) => ({ path: entryPath, type }))
  for (const bundleRoot of [sourceBundleRoot, canaryBundleRoot]) {
    const walk = directory => {
      receiptPaths.push({ path: directory, type: 'dir' })
      for (const name of fs.readdirSync(directory).sort()) {
        const child = join(directory, name)
        if (fs.lstatSync(child).isDirectory()) walk(child)
        else receiptPaths.push({ path: child, type: 'file' })
      }
    }
    walk(bundleRoot)
  }
  writeFileSync(receiptPath, `${JSON.stringify({
    version: 1,
    anchor: 'com.apple/dsh-agent-browser',
    targetUser: { name: currentUser.username, uid: currentUser.uid },
    paths: receiptPaths,
    groups: [{ name: 'dsh-ab-00', gid: 42000 }],
  }, null, 2)}\n`)
  chmodSync(receiptPath, 0o644)
  const expectedSudoers = [
    `${currentUser.username} ALL=(root) NOPASSWD: ${installRoot}/fwctl status`,
    `${currentUser.username} ALL=(root) NOPASSWD: ${installRoot}/fwctl verify-install`,
    `${currentUser.username} ALL=(root) NOPASSWD: ${installRoot}/fwctl check-slot ab-00`,
  ].join('\n') + '\n'
  writeFileSync(sudoersPath, expectedSudoers)
  chmodSync(sudoersPath, 0o440)
  const canaryBundleSha256 = createHash('sha256')
    .update(`scripts/firewall-canary.mjs\0${createHash('sha256').update('canary-bytes').digest('hex')}\n`)
    .digest('hex')
  const { computeSourceBundleSha256 } = await import(new URL('./firewall-promotion-gate.mjs', import.meta.url))
  const sourceBundleSha256 = computeSourceBundleSha256(sourceBundleRoot, { expectedUid: currentUser.uid })
  writeFileSync(scriptHashesPath, `${JSON.stringify({
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    sourceRoot: sourceBundleRoot,
    runnerPath: installedRunner,
    runnerSha256: createHash('sha256').update('runner-bytes').digest('hex'),
    installerPath: installedInstaller,
    installerSha256: createHash('sha256').update('installer-bytes').digest('hex'),
    sourceBundleSha256,
    canaryBundleRoot,
    canaryBundleSha256,
  })}\n`)
  chmodSync(scriptHashesPath, 0o644)

  const pythonPath = join(dir, 'manifest-python.py')
  const pythonSource = extractHeredoc(readFileSync(fwctl, 'utf8'), 'PY')
    .replaceAll('/etc/sudoers.d/dsh-agent-browser', sudoersPath)
    .replaceAll('st_uid != 0', 'st_uid != os.geteuid()')
    .replace("check_regular_file(slot['launcher'], 0o2755, slot['gid'])", "check_regular_file(slot['launcher'], 0o755)")
    .replace("group = grp.getgrnam(slot['group'])", "group = type('Group', (), {'gr_gid': slot['gid']})()")
  writeFileSync(pythonPath, pythonSource)
  const runVerify = () => spawnSync('/usr/bin/python3', [pythonPath, manifestPath, 'verify-install', installRoot], {
    encoding: 'utf8',
    env: { ...process.env, SUDO_USER: currentUser.username },
  })

  const beforeAttestation = runVerify()
  assert.equal(beforeAttestation.status, 0, beforeAttestation.stdout + beforeAttestation.stderr)
  assert.equal(JSON.parse(beforeAttestation.stdout).rootCanaryAttestation.present, false)

  writeFileSync(attestationPath, `${JSON.stringify({ schemaVersion: 1 })}\n`)
  chmodSync(attestationPath, 0o644)
  const withAttestation = runVerify()
  assert.equal(withAttestation.status, 0, withAttestation.stdout + withAttestation.stderr)
  assert.equal(JSON.parse(withAttestation.stdout).rootCanaryAttestation.ownerModeValid, true)

  chmodSync(attestationPath, 0o600)
  const badMode = runVerify()
  assert.notEqual(badMode.status, 0)
  assert.match(badMode.stderr, /mode is invalid|root-canary-attestation/i)
  rmSync(attestationPath)

  chmodSync(sudoersPath, 0o644)
  writeFileSync(sudoersPath, `${expectedSudoers}${currentUser.username} ALL=(root) NOPASSWD: ${installRoot}/fwctl clear\n`)
  chmodSync(sudoersPath, 0o440)
  const badSudoers = runVerify()
  assert.notEqual(badSudoers.status, 0)
  assert.match(badSudoers.stderr, /sudoers grants do not exactly match/i)
})

test('root canary wrapper clears BASH_ENV and executes only the root-owned runner argv', t => {
  const dir = makeTempDir(t)
  const source = readFileSync(installer, 'utf8')
  const match = /wrapper = f'''([\s\S]*?)'''/.exec(source)
  assert.ok(match, 'missing root canary wrapper template')
  const runnerPath = join(dir, 'root-canary-runner.sh')
  const runnerMarker = join(dir, 'runner.marker')
  const bashEnvMarker = join(dir, 'bash-env.marker')
  writeExecutable(runnerPath, `#!/bin/bash\nprintf 'ran:%s' "$SUDO_USER" > ${JSON.stringify(runnerMarker)}\n`)
  const wrapperPath = join(dir, 'root-canary-wrapper.sh')
  writeFileSync(wrapperPath, match[1].replaceAll('\\\\', '\\').replaceAll('{installed_runner}', runnerPath))
  chmodSync(wrapperPath, 0o755)
  const bashEnv = join(dir, 'bash-env.sh')
  writeExecutable(bashEnv, `#!/bin/bash\nprintf bad > ${JSON.stringify(bashEnvMarker)}\n`)
  const result = spawnSync(wrapperPath, [], {
    encoding: 'utf8',
    env: { ...process.env, BASH_ENV: bashEnv, SUDO_USER: userInfo().username },
  })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(readFileSync(runnerMarker, 'utf8'), `ran:${userInfo().username}`)
  assert.equal(existsSync(bashEnvMarker), false, 'BASH_ENV must not execute under the root wrapper')
})

test('installer publishes JSON atomically, fsyncs main-rules staging, and reports backups on failure', () => {
  const source = readFileSync(installer, 'utf8')
  assert.match(source, /publish_json_file/)
  assert.match(source, /mktemp "\$directory\/\.\$name\.XXXXXX"/)
  assert.match(source, /mv -f -- "\$staging" "\$final"/)
  assert.match(source, /os\.fsync/)
  assert.match(source, /Installation backup: %s/)
  assert.match(source, /BACKUP_DIR:-/)
})

test('root scripts clear temporary-directory environment and dscl captures use fixed sticky storage', () => {
  for (const script of [installer, fwctl, rollback]) {
    const source = readFileSync(script, 'utf8')
    assert.match(source, /unset BASH_ENV ENV CDPATH PYTHONPATH PYTHONHOME TMPDIR TMP TEMP/)
  }
  const helper = readFileSync(dsclGroup, 'utf8')
  assert.match(helper, /\/var\/tmp\/dsh-dscl-group\.stdout\.XXXXXX/)
  assert.match(helper, /\/var\/tmp\/dsh-dscl-group\.stderr\.XXXXXX/)
  assert.doesNotMatch(helper, /TMPDIR/)
})

test('fwctl fails closed when anchor ownership queries fail', () => {
  const source = readFileSync(fwctl, 'utf8')
  assert.match(source, /CURRENT_ANCHOR_RULES=.*\\\n\s*\|\| die/)
  assert.match(source, /cannot query dedicated anchor rules for ownership check/i)
  assert.doesNotMatch(source, /CURRENT_ANCHOR_RULES=.*\|\| true/)
  assert.match(source, /ANCHOR_LISTING=.*\|\| die/)
})

test('installer and rollback enforce both pre-mutation and post-launcher-removal gid scans', () => {
  const installerSource = readFileSync(installer, 'utf8')
  const installerPre = installerSource.indexOf('scan_all_slot_gids "$INSTALL_ROOT/gidcheck" "installed reinstall pre-scan"')
  const installerBackup = installerSource.indexOf('install -d -o root -g wheel -m 0700 "$BACKUP_DIR"')
  const installerStaged = installerSource.indexOf('scan_all_slot_gids "$USER_BUILD_DIR/ab-00/gidcheck" "staged pre-install"')
  const installerQuarantine = installerSource.indexOf('quarantine_existing_launch_artifacts')
  const installerSecond = installerSource.indexOf('scan_all_slot_gids "$INSTALL_ROOT/gidcheck" "post-launcher-removal reinstall"')
  const receiptInstall = installerSource.indexOf('publish_json_file "$TMP_DIR/install-receipt.json" "$RECEIPT_FILE" 0644')
  const groupCreate = installerSource.indexOf('dscl . -create "/Groups/$group"')
  assert.ok(installerPre >= 0 && installerPre < installerBackup, 'installed gidcheck pre-scan must precede backup and runtime mutation')
  assert.ok(installerStaged >= 0 && installerStaged < receiptInstall && installerStaged < groupCreate, 'staged gidcheck must scan every planned gid before group or file installation')
  assert.ok(installerQuarantine >= 0 && installerQuarantine < installerSecond, 'old manifest and launchers must be disabled before the second scan')
  assert.ok(installerSecond >= 0 && installerSecond < receiptInstall && installerSecond < groupCreate, 'reinstall second scan must pass before new artifacts are installed')
  assert.match(installerSource, /expected_gid/)
  assert.match(installerSource, /unverifiable_pids/)

  const rollbackSource = readFileSync(rollback, 'utf8')
  const rollbackFirst = rollbackSource.indexOf('scan_all_slot_gids "$GIDCHECK_SCAN" "pre-mutation rollback"')
  const receiptBackup = rollbackSource.indexOf('cp -p -- "$RECEIPT" "$rollback_receipt_backup"')
  const launchRemoval = rollbackSource.indexOf('\nremove_launch_artifacts\n')
  const rollbackSecond = rollbackSource.indexOf('scan_all_slot_gids "$GIDCHECK_SCAN" "post-launcher-removal rollback"')
  const anchorClear = rollbackSource.indexOf('"$PFCTL" -a "$ANCHOR" -F rules')
  assert.ok(rollbackFirst >= 0 && rollbackFirst < receiptBackup, 'rollback first scan must be read-only and precede the receipt backup mutation')
  assert.ok(receiptBackup >= 0 && receiptBackup < launchRemoval, 'receipt backup must remain the first mutation')
  assert.ok(launchRemoval >= 0 && launchRemoval < rollbackSecond, 'manifest and every launcher must be unlinked before the second scan')
  assert.ok(rollbackSecond >= 0 && rollbackSecond < anchorClear, 'anchor rules must remain loaded until the second full scan passes')
  assert.match(rollbackSource, /partial deletion.*retry|retry.*partial deletion/i)
})

test('installer shell-quotes every printed canary and rollback path', () => {
  const source = readFileSync(installer, 'utf8')
  assert.match(source, /printf '  node %q --slot ab-00 --chromium %q/)
  assert.match(source, /printf '  node %q/)
  assert.match(source, /printf '  node %q --chromium %q/)
  assert.match(source, /printf 'Rollback command: sudo \/bin\/bash %q/)
  assert.doesNotMatch(source, /printf '  node %s\/scripts\//)
})

test('fwctl replaces a foreign non-empty anchor only with explicit owned-reinstall authorization', () => {
  const source = readFileSync(fwctl, 'utf8')
  assert.match(source, /--replace-owned/)
  assert.match(source, /check-load\)/)
  assert.match(source, /check_anchor_ownership/)
  assert.match(source, /manifest_python replace-owned/)
  assert.match(source, /foreign non-empty (?:anchor|rules)/i)
  assert.match(source, /planned backup path:/)
  assert.match(source, /install-receipt\.json/)
  assert.match(source, /check_regular_file\(receipt_path, 0o644\)/)
  assert.match(source, /sudoers_real = os\.path\.realpath\('\/etc\/sudoers\.d\/dsh-agent-browser'\)/)
  assert.match(source, /os\.path\.realpath\(path\) != sudoers_real/)

  const installerSource = readFileSync(installer, 'utf8')
  const preflight = installerSource.indexOf('"$FWCTL_SOURCE" --install-root "$INSTALL_ROOT" check-load --replace-owned')
  const freshPreflight = installerSource.indexOf('"$FWCTL_SOURCE" check-load')
  const backup = installerSource.indexOf('install -d -o root -g wheel -m 0700 "$BACKUP_DIR"')
  const quarantine = installerSource.indexOf('\n  quarantine_existing_launch_artifacts\n')
  assert.ok(preflight >= 0 && preflight < backup && preflight < quarantine, 'owned-anchor preflight must precede backup and quarantine')
  assert.ok(freshPreflight >= 0 && freshPreflight < backup, 'fresh-anchor preflight must precede backup')
  const secondScan = installerSource.indexOf('scan_all_slot_gids "$INSTALL_ROOT/gidcheck" "post-launcher-removal reinstall"')
  const replaceLoad = installerSource.indexOf('"$INSTALL_ROOT/fwctl" load --replace-owned')
  const freshLoad = installerSource.indexOf('"$INSTALL_ROOT/fwctl" load || die')
  assert.ok(secondScan >= 0 && replaceLoad > secondScan, 'owned replacement must be requested only after reinstall quiescence succeeds')
  assert.ok(freshLoad >= 0, 'fresh install must use default load without replacement authorization')
})

test('new fwctl preflights an old install root without invoking the old installed fwctl', t => {
  const dir = makeTempDir(t)
  const installRoot = join(dir, 'installed-root')
  mkdirSync(installRoot)
  const fakePfctl = join(dir, 'pfctl')
  writeExecutable(fakePfctl, `#!/bin/bash
case "$*" in
  '-s info') printf '%s\\n' 'Status: Enabled' ;;
  '-s Anchors -v'|'-s Anchors') printf '%s\\n' 'com.apple/*' ;;
  *) printf 'unexpected pfctl argv: %s\\n' "$*" >&2; exit 2 ;;
esac
`)
  const fixture = join(dir, 'fwctl-new')
  const source = readFileSync(fwctl, 'utf8')
    .replace("readonly PFCTL='/sbin/pfctl'", `readonly PFCTL='${fakePfctl}'`)
    .replace(
      /require_root\(\) \{\n  \(\(EUID == 0\)\) \|\| die 'this fwctl operation requires root'\n\}/,
      'require_root() { :; }',
    )
  writeFileSync(fixture, source, 'utf8')
  chmodSync(fixture, 0o755)

  const result = runScript(fixture, ['--install-root', installRoot, 'check-load'], {
    env: { PATH: `${dir}:/usr/bin:/bin:/usr/sbin:/sbin` },
  })
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  const data = JSON.parse(result.stdout)
  assert.equal(data.loadAllowed, true)
  assert.equal(data.replaceOwned, false)
})

test('firewall scripts contain no forbidden pfctl operations', () => {
  for (const script of [installer, fwctl, rollback]) {
    assert.ok(existsSync(script), `missing ${script}`)
    const source = readFileSync(script, 'utf8').replace(/\$PFCTL/g, 'pfctl')
    const lines = source
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)

    for (const line of lines) {
      if (!/\bpfctl\b/.test(line)) continue
      assert.doesNotMatch(line, /(?:^|\s)-d(?:\s|$)/, `${script}: global disable is forbidden`)
      assert.doesNotMatch(line, /(?:^|\s)-F\s+(?:all|states)(?:\s|$)/, `${script}: global flush is forbidden`)
      if (/(?:^|\s)-F\s+rules(?:\s|$)/.test(line)) {
        assert.match(
          line,
          /(?:^|\s)-a\s+(?:"com\.apple\/dsh-agent-browser"|'com\.apple\/dsh-agent-browser'|"?\$(?:ANCHOR|\{ANCHOR\})"?)(?:\s|$)/,
          `${script}: filter-rule flush must be scoped to the exact dedicated anchor`,
        )
      }
      if (/(?:^|\s)-f(?:\s|$)/.test(line) && !/(?:^|\s)-n(?:\s|$)/.test(line)) {
        assert.match(line, /(?:^|\s)-a\s+(?:"[^"]+"|'[^']+'|[^\s]+)/, `${script}: main ruleset load is forbidden`)
      }
      assert.doesNotMatch(line, /-a\s+(?:"\*"|'\*'|\*)/, `${script}: wildcard anchor mutation is forbidden`)
    }
  }
})

test('rollback requires a root-owned receipt and fail-closed PF verification', () => {
  const source = readFileSync(rollback, 'utf8')
  assert.match(source, /receipt_metadata.*0 644/, 'root rollback must reject user-owned receipts')
  assert.doesNotMatch(source, /remaining=.*\|\| true/, 'PF verification errors must not be treated as empty success')
})

test('fwctl rejects extra active anchor rules by comparing the complete normalized ruleset', () => {
  const source = readFileSync(fwctl, 'utf8')
  assert.match(source, /\[\[ "\$expected" == "\$active" \]\]/, 'active rules must use exact equality')
  assert.doesNotMatch(source, /grep -Fq -- "\$line"/, 'substring rule checks can ignore extra anchor rules')
  assert.match(source, /require_anchor_reference/, 'load and check-slot must verify the active wildcard reference')
})

test('main-rules persistence uses an exact idempotent managed block and never reloads it', () => {
  const installerSource = readFileSync(installer, 'utf8')
  const rollbackSource = readFileSync(rollback, 'utf8')
  for (const source of [installerSource, rollbackSource]) {
    assert.match(source, /# BEGIN DSH AGENT BROWSER MANAGED ANCHOR/)
    assert.match(source, /# END DSH AGENT BROWSER MANAGED ANCHOR/)
    assert.match(source, /load anchor "com\.apple\/dsh-agent-browser" from "\/usr\/local\/libexec\/dsh-agent-browser\/pf-rules\.conf"/)
    assert.match(source, /"\$PFCTL" -n -f/, 'main rules copies must be syntax-checked without loading')
    assert.match(source, /mktemp \/etc\/\.pf\.conf/, 'main rules writes must use a same-directory staging file')
    assert.match(source, /mv -f -- "\$staging" "\$MAIN_RULES_FILE"/, 'main rules writes must use atomic rename')
    assert.match(source, /not at EOF/, 'managed block must remain at EOF')
    assert.match(source, /not after the com\.apple\/\* reference/, 'managed block must follow the wildcard reference')
  }
  assert.match(installerSource, /mainRules/)
  assert.match(rollbackSource, /remove_main_rules_managed_block/)
  const rulesInstall = installerSource.indexOf('"$TMP_DIR/pf-rules.conf" "$INSTALL_ROOT/pf-rules.conf"')
  const candidateValidation = installerSource.indexOf('"$PFCTL" -n -f "$TMP_DIR/pf.conf.candidate"')
  assert.ok(rulesInstall >= 0 && candidateValidation > rulesInstall, 'final main-rules candidate must be validated after pf-rules.conf exists')
  assert.match(installerSource, /final_main_rules_state=.*\n.*== 'present'/, 'installer must reassert persistence immediately before completion')
})

test('installer and rollback enforce post-load PF status and process-free gid gates', () => {
  const installerSource = readFileSync(installer, 'utf8')
  assert.match(installerSource, /pfEnabled/, 'installer must parse post-load PF status')
  assert.match(installerSource, /anchorReferenced/, 'installer must require an actively referenced anchor after load')
  assert.match(installerSource, /PF is not enabled or the dedicated anchor is not actively referenced after load/, 'installer must fail closed when PF or the anchor reference is invalid')
  assert.doesNotMatch(installerSource, /"\$PFCTL"\s+-E/, 'installer must not auto-enable PF')

  const rollbackSource = readFileSync(rollback, 'utf8')
  const gidGate = rollbackSource.indexOf('scan_all_slot_gids "$GIDCHECK_SCAN" "pre-mutation rollback"')
  assert.notEqual(gidGate, -1, 'rollback must run gidcheck before mutation')
  assert.ok(gidGate < rollbackSource.indexOf('\nremove_launch_artifacts\n'), 'gidcheck must precede launch-artifact deletion')
  assert.ok(gidGate < rollbackSource.indexOf('delete_group "$name" "$gid"'), 'gidcheck must precede group deletion')
  assert.ok(gidGate < rollbackSource.indexOf('"$PFCTL" -a "$ANCHOR" -F rules'), 'gidcheck must precede PF rule deletion')
})

test('fwctl derives active anchor references from Anchors and keeps exact anchor rule checks', () => {
  const source = readFileSync(fwctl, 'utf8')
  assert.match(source, /"\$PFCTL" -s Anchors -v/)
  assert.match(source, /"\$PFCTL" -s Anchors/)
  assert.match(source, /"\$PFCTL" -a "\$ANCHOR" -s rules/)
  assert.match(source, /mainRulesReference/)
  assert.match(source, /anchorReferenced/)
  assert.doesNotMatch(source, /-s References/, 'pfctl -s References is enable statistics, not anchor references')
  assert.match(source, /require_main_anchor_reference/)
  assert.match(source, /require_anchor_reference/)
  assert.match(source, /com\.apple\/\*/, 'active wildcard reference must come from the complete Anchors listing')
  assert.match(source, /com\.apple\/dsh-agent-browser/, 'dedicated anchor must be listed before check-slot succeeds')
  assert.match(source.slice(source.indexOf("if mode == 'status'"), source.indexOf("fail('unknown manifest query mode')")), /pf_anchors\.splitlines\(\)/)
  assert.doesNotMatch(
    source.slice(source.indexOf("if mode == 'status'"), source.indexOf("fail('unknown manifest query mode')")),
    /main_rules_reference\s*=.*pf_main_rules/,
    'pfctl -s rules truncates anchor paths and cannot prove the active wildcard reference',
  )
  const load = source.indexOf('\n  load)\n    require_root')
  const checkSlot = source.indexOf('\n  check-slot)\n    require_root')
  assert.ok(load >= 0 && checkSlot >= 0)
  assert.match(source.slice(load, load + 900), /check_anchor_ownership/, 'load must repeat the ownership check and accept an empty dedicated anchor')
  const ownershipStart = source.indexOf('check_anchor_ownership() {')
  const ownership = source.slice(ownershipStart, source.indexOf('\ncase "$COMMAND" in', ownershipStart))
  assert.match(ownership, /require_main_anchor_reference/, 'ownership check must require the active wildcard anchor listing')
  assert.match(source.slice(checkSlot, checkSlot + 900), /require_anchor_reference/, 'check-slot must require a non-empty referenced anchor')
})

test('rollback dry-run proves fresh partial install before skipping a missing gidcheck', t => {
  const dir = makeTempDir(t)
  const fake = makeFakeBin(t)
  const manifest = join(dir, 'manifest.json')
  writeFileSync(manifest, `${JSON.stringify({
    version: 1,
    anchor: 'com.apple/dsh-agent-browser',
    paths: [
      { path: '/usr/local/libexec/dsh-agent-browser/install-receipt.json', type: 'file' },
      { path: '/usr/local/libexec/dsh-agent-browser/slots/ab-00/chromium-launcher', type: 'file' },
    ],
    groups: [{ name: 'dsh-ab-00', gid: 42000 }],
  }, null, 2)}\n`, 'utf8')
  const result = runScript(rollback, ['--dry-run', '--manifest', manifest], { env: fake.env })
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  assert.match(result.stdout, /gidcheck_scan=skipped_no_manifest_no_launcher/)
  assertNoMutations(fake)

  const source = readFileSync(rollback, 'utf8')
  assert.match(source, /blocked_missing_or_unsafe_gidcheck/)
  assert.match(source, /manifest\/launchers exist; cannot prove slot gids are process-free/)
  assert.match(source, /rollback-gidcheck-skip-/)
  assert.match(source, /skipped_no_manifest_no_launcher/)
  assert.match(source, /installer-order invariant/)
  assert.match(source, /does not prove historical partial state is process-free/i)
  assert.match(source, /chmod 0600 "\$proof_file"/)
  assert.doesNotMatch(source, /\/usr\/bin\/clang/, 'rollback must not compile user-writable source as root')
  const receiptBackup = source.indexOf('cp -p -- "$RECEIPT" "$rollback_receipt_backup"')
  const mainRulesMutation = source.indexOf('remove_main_rules_managed_block "$main_rules_backup"')
  const gidcheckDeletion = source.indexOf('rm -f -- "$resolved"', source.indexOf('if grep -Fqx -- "$GIDCHECK"'))
  assert.ok(receiptBackup >= 0 && receiptBackup < mainRulesMutation && receiptBackup < gidcheckDeletion, 'receipt backup must precede every mutation and gidcheck deletion')
  assert.match(source, /Retry command:.*--manifest/)
})

test('firewall shell scripts pass bash syntax and shellcheck when available', () => {
  for (const script of [installer, fwctl, rollback, dsclGroup, runner]) {
    assert.ok(existsSync(script), `missing ${script}`)
    const syntax = spawnSync('/bin/bash', ['-n', script], { encoding: 'utf8' })
    assert.equal(syntax.status, 0, `${script}\n${syntax.stdout}\n${syntax.stderr}`)
  }

  const shellcheck = spawnSync('shellcheck', ['--version'], { encoding: 'utf8' })
  if (shellcheck.status === 0) {
    for (const script of [installer, fwctl, rollback, dsclGroup, runner]) {
      const result = spawnSync('shellcheck', ['--severity=warning', script], { encoding: 'utf8' })
      assert.equal(result.status, 0, `${script}\n${result.stdout}\n${result.stderr}`)
    }
  }
})
