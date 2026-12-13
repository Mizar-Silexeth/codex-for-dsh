import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const scriptsDir = join(root, 'scripts')
const runner = join(scriptsDir, 'run-firewall-root-canary.sh')
const chromium = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
const installerSource = readFileSync(runner, 'utf8')

function runScript(script, args, options = {}) {
  return spawnSync('/bin/bash', [script, ...args], {
    cwd: options.cwd ?? root,
    encoding: 'utf8',
    env: { ...process.env, ...(options.env ?? {}) },
    timeout: options.timeout ?? 30_000,
  })
}

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-firewall-runner-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeExecutable(path, body) {
  writeFileSync(path, body, 'utf8')
  chmodSync(path, 0o755)
}

function makeRunnerFixture(t, options = {}) {
  const dir = makeTempDir(t)
  const fixtureScripts = join(dir, 'scripts')
  mkdirSync(fixtureScripts, { recursive: true })
  const installRoot = options.installRoot ?? join(dir, 'install-root')
  const pfConf = options.pfConf ?? join(dir, 'pf.conf')
  const packagePath = options.packagePath ?? join(dir, 'package.json')
  const lsofPath = options.lsofPath ?? join(dir, 'lsof')
  const dsclPath = options.dsclPath ?? join(dir, 'dscl')
  const sudoPath = options.sudoPath ?? join(dir, 'sudo')
  const socketfilterfwPath = options.socketfilterfwPath ?? join(dir, 'socketfilterfw')

  let source = installerSource
    .replaceAll('/usr/local/libexec/dsh-agent-browser', installRoot)
    .replaceAll('/etc/pf.conf', pfConf)
    .replaceAll('$HOME/.dsh/profiles/web/node_modules/codex-for-dsh-agent-browser/package.json', packagePath)
    .replaceAll('/usr/sbin/lsof', lsofPath)
    .replaceAll('/usr/bin/dscl', dsclPath)
    .replaceAll('/usr/bin/sudo', sudoPath)
    .replaceAll('/usr/libexec/ApplicationFirewall/socketfilterfw', socketfilterfwPath)

  const fixtureRunner = join(fixtureScripts, 'run-firewall-root-canary.sh')
  writeFileSync(fixtureRunner, source, 'utf8')
  writeExecutable(join(fixtureScripts, 'install-firewall.sh'), '#!/bin/bash\nexit 0\n')
  writeExecutable(join(fixtureScripts, 'rollback-firewall.sh'), '#!/bin/bash\nexit 0\n')
  const dsclGroupPath = join(fixtureScripts, 'dscl-group.sh')
  writeExecutable(dsclGroupPath, `#!/bin/bash
command="\${1:-}"
case "$command" in
  read)
    group="\${2:-}"
    attribute="\${3:-}"
    if [[ "\${FAKE_DSCL_READ_ERROR:-}" == "$group:$attribute" ]]; then
      printf 'Directory Services error\\n' >&2
      exit 1
    fi
    if [[ "$group" == "\${FAKE_GROUP_PRESENT:-}" && "$attribute" == 'PrimaryGroupID' ]]; then
      printf 'PrimaryGroupID: %s\\n' "\${FAKE_GROUP_GID:-42000}"
      exit 0
    fi
    if [[ "$group" == "\${FAKE_GROUP_PRESENT:-}" && "$attribute" == 'GroupMembership' ]]; then
      printf 'GroupMembership: %s\\n' "\${FAKE_GROUP_MEMBERS:-}"
      exit 0
    fi
    exit 10
    ;;
  search-gid)
    path="\${2:-}"
    gid="\${3:-}"
    if [[ "$path" == '/Groups' && "$gid" == '42000' && -n "\${FAKE_GROUP_COLLISION:-}" ]]; then
      printf '%s\\n' "$FAKE_GROUP_COLLISION"
    fi
    if [[ "$path" == '/Users' && "$gid" == '42000' && -n "\${FAKE_USER_COLLISION:-}" ]]; then
      printf '%s\\n' "$FAKE_USER_COLLISION"
    fi
    exit 0
    ;;
esac
exit 64
`)
  const fixtureChromium = join(dir, 'Chromium')
  writeExecutable(fixtureChromium, '#!/bin/bash\nexit 0\n')

  return {
    dir,
    runner: fixtureRunner,
    chromium: fixtureChromium,
    installRoot,
    pfConf,
    packagePath,
    lsofPath,
    dsclPath,
    dsclGroupPath,
    sudoPath,
    socketfilterfwPath,
  }
}

function extractHeredoc(source, delimiter) {
  const pattern = new RegExp(`<<'${delimiter}'\\r?\\n([\\s\\S]*?)\\r?\\n${delimiter}`)
  const match = pattern.exec(source)
  assert.ok(match, `missing ${delimiter} heredoc`)
  return match[1]
}

test('root runner sanitizes the privileged environment before resolving paths', () => {
  const rootBlock = /if \(\(EUID == 0\)\); then\n([\s\S]*?)\nfi/.exec(installerSource)
  assert.ok(rootBlock, 'missing EUID=0 environment sanitization block')
  assert.match(rootBlock[1], /export PATH='\/usr\/bin:\/bin:\/usr\/sbin:\/sbin'/)
  for (const name of ['BASH_ENV', 'ENV', 'CDPATH', 'PYTHONPATH', 'PYTHONHOME', 'TMPDIR', 'NODE_OPTIONS']) {
    assert.match(rootBlock[1], new RegExp(`\\b${name}\\b`), `root environment must unset ${name}`)
  }
  assert.ok(
    rootBlock.index < installerSource.indexOf('ROOT='),
    'environment sanitization must happen before path discovery or external commands',
  )
})

test('root evidence uses a root-only staging directory and one finalized tarball', () => {
  assert.match(installerSource, /\/var\/backups\/dsh-agent-browser/)
  assert.match(installerSource, /tempfile\.mkdtemp\(prefix='root-canary-'/)
  assert.match(installerSource, /mode=0o700/)
  assert.match(installerSource, /rootEvidenceDir/)
  assert.match(installerSource, /reportDir/)
  assert.match(installerSource, /root-canary-evidence\.json/)
  assert.match(installerSource, /summary_tool init\s+\\?\s*"\$SUMMARY"/)
  assert.match(installerSource, /\.tar\.gz/)
  assert.match(installerSource, /tarballPath/)
  assert.match(installerSource, /[Ss]ha256/)
  assert.match(installerSource, /O_EXCL/)
  assert.match(installerSource, /O_NOFOLLOW/)
  assert.match(installerSource, /directory_flags = os\.O_RDONLY \| getattr\(os, 'O_DIRECTORY', 0\)/)
  assert.match(installerSource, /directory_flags \|= os\.O_NOFOLLOW/)
  assert.match(installerSource, /os\.open\(report_root, directory_flags\)/)
  assert.match(installerSource, /FINALIZE_TARBALL_WRITE_FAILED/)
  assert.doesNotMatch(installerSource, /SUMMARY="\$REPORT_DIR\/summary\.json"/)
})

test('root runner binds the finalized evidence to a root-owned attestation and exact candidate', () => {
  assert.match(installerSource, /--candidate/)
  assert.match(installerSource, /root-canary-attestation\.json/)
  for (const field of [
    'schemaVersion',
    'createdAt',
    'runToken',
    'tarballName',
    'tarballSha256',
    'summarySha256',
    'payloadManifestSha256',
    'rootEvidenceDir',
    'targetUser',
    'canaries',
    'runnerSha256',
    'installerSha256',
    'canaryBundleSha256',
    'candidateTarballName',
    'candidateTarballSha256',
  ]) {
    assert.match(installerSource, new RegExp(`['\"]${field}['\"]`), `attestation missing ${field}`)
  }
  assert.match(installerSource, /PY_ROOT_ATTESTATION/)
  assert.match(installerSource, /PY_VERIFY_SCRIPT_HASHES/)
  assert.match(installerSource, /root-canary-staging/)
  assert.match(installerSource, /NODE_BIN=''/)
  assert.doesNotMatch(installerSource, /NODE_BIN="\$\{NODE_BIN/)
  assert.match(installerSource, /os\.fchown\(file_fd, uid, gid\)/)
  assert.match(installerSource, /"\$CANDIDATE_SHA256" "\$CANARY_BUNDLE_SHA256" 0 0 <<'PY_ROOT_ATTESTATION'/)
  assert.match(installerSource, /os\.fchmod\([^\n]*0o644\)/)
  assert.match(installerSource, /os\.replace\(temp_name, output_name/)
  const finalizeIndex = installerSource.indexOf('if ! finalize_report; then', installerSource.indexOf('summary_tool finish'))
  const attestationIndex = installerSource.indexOf('if ! write_root_attestation; then')
  const successIndex = installerSource.indexOf('ALL_CANARIES_PASS: production promotion may proceed')
  assert.ok(finalizeIndex >= 0 && attestationIndex > finalizeIndex && successIndex > attestationIndex)
  assert.match(installerSource, /CANARIES_ONLY == 1\)\)[\s\S]*canaries-only evidence complete; production promotion is blocked[\s\S]*exit 0[\s\S]*if ! write_root_attestation/)
  assert.match(installerSource, /attestation.*failed|ATTESTATION.*FAILED/i)
})

test('attestation writer emits canonical hashes, candidate binding, and mode 0644', t => {
  const dir = makeTempDir(t)
  const installRoot = join(dir, 'install-root')
  mkdirSync(installRoot)
  const summaryPath = join(dir, 'summary.json')
  const token = 'abc123def456'
  const tarballName = `firewall-root-canary-${token}.tar.gz`
  const summary = {
    schemaVersion: 1,
    status: 'PASS',
    installExit: 0,
    canariesOnly: false,
    rootEvidenceDir: '/var/backups/dsh-agent-browser/root-canary-abc123def456',
    tarballPath: `/tmp/${tarballName}`,
    targetUser: { name: 'mac', uid: 501, gid: 20 },
    canaries: [
      { name: 'network-and-host-crash', status: 'PASS', exitCode: 0, timedOut: false },
      { name: 'multi-host-lock', status: 'PASS', exitCode: 0, timedOut: false },
      { name: 'host-end-to-end', status: 'PASS', exitCode: 0, timedOut: false },
    ],
  }
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
  const writer = join(dir, 'attestation-writer.py')
  writeFileSync(writer, extractHeredoc(installerSource, 'PY_ROOT_ATTESTATION'), 'utf8')
  const output = join(installRoot, 'root-canary-attestation.json')
  const args = [
    output,
    summaryPath,
    'd'.repeat(64),
    'e'.repeat(64),
    'a'.repeat(64),
    'c'.repeat(64),
    'b'.repeat(64),
    token,
    'dsh-agent-browser-0.2.8.tgz',
    'f'.repeat(64),
    '1'.repeat(64),
    String(process.getuid()),
    String(process.getgid()),
  ]
  const written = spawnSync('/usr/bin/python3', [writer, ...args], { encoding: 'utf8' })
  assert.equal(written.status, 0, `stdout:\n${written.stdout}\nstderr:\n${written.stderr}`)
  const attestation = JSON.parse(readFileSync(output, 'utf8'))
  assert.equal(attestation.schemaVersion, 1)
  assert.equal(attestation.runToken, token)
  assert.equal(attestation.tarballName, tarballName)
  assert.equal(attestation.tarballSha256, 'a'.repeat(64))
  assert.equal(attestation.summarySha256, 'b'.repeat(64))
  assert.equal(attestation.payloadManifestSha256, 'c'.repeat(64))
  assert.equal(attestation.runnerSha256, 'd'.repeat(64))
  assert.equal(attestation.installerSha256, 'e'.repeat(64))
  assert.equal(attestation.canaryBundleSha256, '1'.repeat(64))
  assert.equal(attestation.candidateTarballName, 'dsh-agent-browser-0.2.8.tgz')
  assert.equal(attestation.candidateTarballSha256, 'f'.repeat(64))
  assert.equal(statSync(output).mode & 0o777, 0o644)

  const withoutCandidate = spawnSync('/usr/bin/python3', [
    writer,
    ...args.slice(0, 8),
    '',
    '',
    ...args.slice(10),
  ], { encoding: 'utf8' })
  assert.equal(withoutCandidate.status, 0, withoutCandidate.stdout + withoutCandidate.stderr)
  const nullCandidate = JSON.parse(readFileSync(output, 'utf8'))
  assert.equal(nullCandidate.candidateTarballName, null)
  assert.equal(nullCandidate.candidateTarballSha256, null)

  summary.status = 'FAIL'
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
  const rejected = spawnSync('/usr/bin/python3', [writer, ...args], { encoding: 'utf8' })
  assert.notEqual(rejected.status, 0, 'attestation writer must reject a non-PASS summary')
})

test('candidate hashing rejects symlinks and binds the exact regular file bytes', t => {
  const dir = makeTempDir(t)
  const candidate = join(dir, 'candidate.tgz')
  writeFileSync(candidate, 'candidate-bytes')
  const hasher = join(dir, 'candidate-sha256.py')
  writeFileSync(hasher, extractHeredoc(installerSource, 'PY_CANDIDATE_SHA256'), 'utf8')
  const hashed = spawnSync('/usr/bin/python3', [hasher, candidate], { encoding: 'utf8' })
  assert.equal(hashed.status, 0, hashed.stderr)
  assert.equal(hashed.stdout.trim(), createHash('sha256').update('candidate-bytes').digest('hex'))
  const linked = join(dir, 'candidate-link.tgz')
  symlinkSync(candidate, linked)
  const rejected = spawnSync('/usr/bin/python3', [hasher, linked], { encoding: 'utf8' })
  assert.notEqual(rejected.status, 0)
  assert.match(rejected.stderr, /symlink|symbolic link|regular/i)
})

test('root trust verifier rejects modified repo installer, installed runner, and canary bundle', t => {
  const dir = makeTempDir(t)
  const sourceRoot = join(dir, 'source')
  const installedRoot = join(dir, 'installed')
  const bundleRoot = join(dir, 'bundle')
  mkdirSync(join(sourceRoot, 'scripts'), { recursive: true })
  mkdirSync(installedRoot)
  mkdirSync(join(bundleRoot, 'scripts'), { recursive: true })
  const runnerPath = join(installedRoot, 'root-canary-runner.sh')
  const installerPath = join(installedRoot, 'install-firewall.sh')
  const repoInstallerPath = join(sourceRoot, 'scripts', 'install-firewall.sh')
  const runnerBytes = 'runner-bytes'
  const installerBytes = 'installer-bytes'
  writeFileSync(runnerPath, runnerBytes)
  chmodSync(runnerPath, 0o755)
  writeFileSync(installerPath, installerBytes)
  chmodSync(installerPath, 0o644)
  writeFileSync(repoInstallerPath, installerBytes)
  chmodSync(repoInstallerPath, 0o644)
  const canaryPath = join(bundleRoot, 'scripts', 'firewall-canary.mjs')
  writeFileSync(canaryPath, 'canary-bytes')
  chmodSync(canaryPath, 0o644)
  const bundleHash = createHash('sha256')
    .update(`scripts/firewall-canary.mjs\0${createHash('sha256').update('canary-bytes').digest('hex')}\n`)
    .digest('hex')
  const manifestPath = join(installedRoot, 'script-hashes.json')
  const manifest = {
    schemaVersion: 1,
    sourceRoot,
    runnerPath,
    runnerSha256: createHash('sha256').update(runnerBytes).digest('hex'),
    installerPath,
    installerSha256: createHash('sha256').update(installerBytes).digest('hex'),
    canaryBundleRoot: bundleRoot,
    canaryBundleSha256: bundleHash,
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`)
  chmodSync(manifestPath, 0o644)
  const verifier = join(dir, 'verify.py')
  const verifierSource = extractHeredoc(installerSource, 'PY_VERIFY_SCRIPT_HASHES')
    .replaceAll('st_uid != 0', 'st_uid != os.geteuid()')
  writeFileSync(verifier, verifierSource)
  const runVerify = () => spawnSync('/usr/bin/python3', [
    verifier,
    manifestPath,
    runnerPath,
    runnerPath,
    installerPath,
    bundleRoot,
  ], { encoding: 'utf8' })
  const valid = runVerify()
  assert.equal(valid.status, 0, valid.stdout + valid.stderr)

  writeFileSync(repoInstallerPath, 'tampered-installer')
  const badInstaller = runVerify()
  assert.notEqual(badInstaller.status, 0)
  assert.match(badInstaller.stderr, /installer hash does not match/i)
  writeFileSync(repoInstallerPath, installerBytes)

  writeFileSync(runnerPath, 'tampered-runner')
  const badRunner = runVerify()
  assert.notEqual(badRunner.status, 0)
  assert.match(badRunner.stderr, /installed trust file hash mismatch|runner hash does not match/i)
  writeFileSync(runnerPath, runnerBytes)
  chmodSync(runnerPath, 0o755)

  writeFileSync(canaryPath, 'tampered-canary')
  const badBundle = runVerify()
  assert.notEqual(badBundle.status, 0)
  assert.match(badBundle.stderr, /canary bundle hash mismatch/i)
})

test('tarball names come from fresh random tokens rather than placeholders', t => {
  assert.doesNotMatch(installerSource, /__FGS_MASK_|____FGS_MASK_/)
  assert.match(installerSource, /secrets\.token_hex\(8\)/)
  const dir = makeTempDir(t)
  const tokenTool = join(dir, 'token.py')
  writeFileSync(tokenTool, extractHeredoc(installerSource, 'PY_TARBALL_TOKEN'), 'utf8')
  const first = spawnSync('/usr/bin/python3', [tokenTool], { encoding: 'utf8' })
  const second = spawnSync('/usr/bin/python3', [tokenTool], { encoding: 'utf8' })
  assert.equal(first.status, 0, first.stderr)
  assert.equal(second.status, 0, second.stderr)
  assert.match(first.stdout.trim(), /^[0-9a-f]{16}$/)
  assert.match(second.stdout.trim(), /^[0-9a-f]{16}$/)
  assert.notEqual(first.stdout, second.stdout)
})

test('canaries use sudo/env argv arrays and never a login shell command string', () => {
  assert.doesNotMatch(installerSource, /\bsu\s+-c\b/)
  assert.doesNotMatch(installerSource, /\bSU_BIN\b/)
  assert.match(installerSource, /network_canary_argv=\(/)
  assert.match(installerSource, /lock_canary_argv=\(/)
  assert.match(installerSource, /host_canary_argv=\(/)
  assert.match(installerSource, /"\$SUDO_BIN" -n -u "\$USER_NAME" -- "\$ENV_BIN" -i/)
  assert.match(installerSource, /"HOME=\$TARGET_HOME"/)
  assert.match(installerSource, /"USER=\$USER_NAME"/)
  assert.match(installerSource, /"LOGNAME=\$USER_NAME"/)
  assert.match(installerSource, /['"]PATH=\/usr\/bin:\/bin:\/usr\/sbin:\/sbin['"]/)
  assert.match(installerSource, /['"]TMPDIR=\/tmp['"]/)
  assert.match(installerSource, /"\$\{CANARY_ARGV\[@\]\}"/)
})

test('dry-run renders the staged evidence plan and hostile report-root safely', () => {
  const hostileReportRoot = '/tmp/dsh runner "quoted" \\path'
  const result = runScript(runner, [
    '--dry-run',
    '--chromium',
    chromium,
    '--user',
    'mac',
    '--report-root',
    hostileReportRoot,
    '--candidate',
    '/tmp/dsh-agent-browser-0.2.8.tgz',
  ])
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  assert.match(result.stdout, /DRY_RUN report_dir=/)
  assert.match(result.stdout, /ROOT_EVIDENCE_DIR=\/var\/backups\/dsh-agent-browser\/root-canary-/)
  assert.match(result.stdout, /^CANDIDATE=/m)
  assert.match(result.stdout, /root-canary-attestation\.json/)
  assert.match(result.stdout, /\/usr\/bin\/sudo -n -u mac -- \/usr\/bin\/env -i/)
  assert.match(result.stdout, /HOME=/)
  assert.match(result.stdout, /TMPDIR=\/tmp/)
  assert.match(result.stdout, /^CANARY network-and-host-crash .*firewall-canary\.mjs/m)
  assert.match(result.stdout, /^CANARY multi-host-lock .*firewall-lock-canary\.mjs/m)
  assert.match(result.stdout, /^CANARY host-end-to-end .*firewall-host-canary\.mjs/m)
  assert.doesNotMatch(result.stdout, /host-crash-and-cross-slot/)
  assert.match(result.stdout, /^ROLLBACK:.*rollback-firewall\.sh/m)
  assert.equal((result.stdout.match(/^CANARY /gmu) ?? []).length, 3)
})

test('timeout supervisor starts a new session, kills the process group, and records evidence', t => {
  assert.match(installerSource, /start_new_session=True/)
  assert.match(installerSource, /communicate\(timeout=timeout\)/)
  assert.match(installerSource, /os\.killpg\(proc\.pid, signal\.SIGKILL\)/)
  assert.match(installerSource, /timedOut/)

  const dir = makeTempDir(t)
  const supervisor = join(dir, 'supervisor.py')
  writeFileSync(supervisor, extractHeredoc(installerSource, 'PY_CANARY_SUPERVISOR'), 'utf8')

  const timeoutResult = join(dir, 'timeout-result.json')
  const timeoutOut = join(dir, 'timeout.stdout')
  const timeoutErr = join(dir, 'timeout.stderr')
  const started = Date.now()
  const timedOut = spawnSync('/usr/bin/python3', [
    supervisor,
    '0.2',
    timeoutResult,
    timeoutOut,
    timeoutErr,
    '/bin/sh',
    '-c',
    'sleep 2 & wait',
  ], { encoding: 'utf8', timeout: 5_000 })
  assert.equal(timedOut.status, 0, `stdout:\n${timedOut.stdout}\nstderr:\n${timedOut.stderr}`)
  assert.ok(Date.now() - started < 1_500, 'timeout supervisor returned too slowly')
  const timeoutData = JSON.parse(readFileSync(timeoutResult, 'utf8'))
  assert.equal(timeoutData.timedOut, true)
  assert.notEqual(timeoutData.exitCode, 0)

  const successResult = join(dir, 'success-result.json')
  const successOut = join(dir, 'success.stdout')
  const successErr = join(dir, 'success.stderr')
  const succeeded = spawnSync('/usr/bin/python3', [
    supervisor,
    '2',
    successResult,
    successOut,
    successErr,
    '/bin/sh',
    '-c',
    'printf ok',
  ], { encoding: 'utf8', timeout: 5_000 })
  assert.equal(succeeded.status, 0, `stdout:\n${succeeded.stdout}\nstderr:\n${succeeded.stderr}`)
  const successData = JSON.parse(readFileSync(successResult, 'utf8'))
  assert.equal(successData.timedOut, false)
  assert.equal(successData.exitCode, 0)
  assert.equal(readFileSync(successOut, 'utf8'), 'ok')
})

test('tarball writer uses an exclusive no-follow dirfd and verifies metadata', t => {
  const dir = makeTempDir(t)
  const writer = join(dir, 'tarball-writer.py')
  writeFileSync(writer, extractHeredoc(installerSource, 'PY_TARBALL_WRITE'), 'utf8')
  const source = join(dir, 'source.tar.gz')
  writeFileSync(source, 'evidence-payload', 'utf8')
  const reportRoot = join(dir, 'reports')
  mkdirSync(reportRoot)
  const destination = join(reportRoot, 'firewall-root-canary-direct.tar.gz')
  const direct = spawnSync('/usr/bin/python3', [
    writer,
    source,
    destination,
    String(process.getuid()),
    String(process.getgid()),
  ], { encoding: 'utf8' })
  assert.equal(direct.status, 0, `stdout:\n${direct.stdout}\nstderr:\n${direct.stderr}`)
  assert.equal(readFileSync(destination, 'utf8'), 'evidence-payload')

  const linkedRoot = join(dir, 'linked-reports')
  symlinkSync(reportRoot, linkedRoot)
  const viaSymlink = join(linkedRoot, 'firewall-root-canary-linked.tar.gz')
  const rejected = spawnSync('/usr/bin/python3', [
    writer,
    source,
    viaSymlink,
    String(process.getuid()),
    String(process.getgid()),
  ], { encoding: 'utf8' })
  assert.notEqual(rejected.status, 0, 'writer must reject a symlinked report root')
  assert.match(rejected.stderr, /symlink|too many levels|not a directory/i)
})

test('summary updates use json.dump and preserve quotes, backslashes, and newlines', t => {
  assert.doesNotMatch(installerSource, /printf[^\n]*\{\s*"/, 'summary JSON must not be assembled with printf')
  assert.ok((installerSource.match(/json\.dump\(/g) ?? []).length >= 3, 'summary and manifest must use json.dump')

  const dir = makeTempDir(t)
  const summaryTool = join(dir, 'summary-tool.py')
  writeFileSync(summaryTool, extractHeredoc(installerSource, 'PY_SUMMARY'), 'utf8')
  const summaryPath = join(dir, 'summary.json')
  const rootEvidenceDir = '/var/backups/dsh-agent-browser/root-canary-fixture'
  const hostileReportDir = '/tmp/report "quoted" \\path\nnext-line'
  const initialized = spawnSync('/usr/bin/python3', [
    summaryTool,
    'init',
    summaryPath,
    rootEvidenceDir,
    hostileReportDir,
    '1',
    '180',
    'mac',
    '501',
    '20',
    '/tmp/firewall-root-canary-fixture.tar.gz',
  ], { encoding: 'utf8' })
  assert.equal(initialized.status, 0, `stdout:\n${initialized.stdout}\nstderr:\n${initialized.stderr}`)
  const summary = JSON.parse(readFileSync(summaryPath, 'utf8'))
  assert.equal(summary.rootEvidenceDir, rootEvidenceDir)
  assert.equal(summary.reportDir, hostileReportDir)
  assert.equal(summary.canariesOnly, true)
  assert.deepEqual(summary.canaries, [])

  const updatedReportDir = '/tmp/second "report" \\path'
  const updated = spawnSync('/usr/bin/python3', [
    summaryTool,
    'tarball',
    summaryPath,
    updatedReportDir,
    'a'.repeat(64),
  ], { encoding: 'utf8' })
  assert.equal(updated.status, 0, `stdout:\n${updated.stdout}\nstderr:\n${updated.stderr}`)
  const updatedSummary = JSON.parse(readFileSync(summaryPath, 'utf8'))
  assert.equal(updatedSummary.tarballPath, updatedReportDir)
  assert.equal(updatedSummary.payloadManifestSha256, 'a'.repeat(64))
})

test('canaries-only validates the manifest before root checks or staging', t => {
  const fixture = makeRunnerFixture(t)
  writeExecutable(fixture.sudoPath, '#!/bin/bash\nexit 0\n')
  const result = runScript(fixture.runner, [
    '--canaries-only',
    '--chromium',
    fixture.chromium,
    '--user',
    'mac',
  ])
  assert.equal(result.status, 66, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  assert.match(`${result.stdout}\n${result.stderr}`, /manifest.*missing|missing.*manifest/i)
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /ROOT_EVIDENCE_DIR=/)
})

test('preflight checks UDP occupancy, exact managed blocks, and noninteractive fwctl status', t => {
  const fixture = makeRunnerFixture(t)
  const managedBegin = '# BEGIN DSH AGENT BROWSER MANAGED ANCHOR'
  const managedEnd = '# END DSH AGENT BROWSER MANAGED ANCHOR'
  const managedLine = `load anchor "com.apple/dsh-agent-browser" from "${fixture.installRoot}/pf-rules.conf"`
  const validPf = `anchor "com.apple/*"\n\n${managedBegin}\n${managedLine}\n${managedEnd}\n`
  writeFileSync(fixture.pfConf, validPf, 'utf8')
  writeFileSync(fixture.packagePath, JSON.stringify({ version: '0.2.8' }), 'utf8')
  mkdirSync(fixture.installRoot, { recursive: true })
  writeFileSync(join(fixture.installRoot, 'manifest.json'), '{}\n', 'utf8')

  writeExecutable(fixture.lsofPath, `#!/bin/bash
case "$*" in
  *-iUDP:43120-43135*) printf 'fake-listener 1 root 0u IPv4 UDP *:43120\\n'; exit 0 ;;
  *) exit 1 ;;
esac
`)
  writeExecutable(fixture.dsclPath, '#!/bin/bash\nexit 1\n')
  writeExecutable(fixture.socketfilterfwPath, '#!/bin/bash\nprintf "Firewall is enabled\\n"\n')
  const sudoLog = join(fixture.dir, 'sudo.log')
  writeExecutable(fixture.sudoPath, `#!/bin/bash
printf '%s\\n' "$@" > "$FAKE_SUDO_LOG"
printf '%s\\n' '{"valid":true,"pfEnabled":true,"anchorReferenced":true,"anchor":"com.apple/dsh-agent-browser","rules":["pass"]}'
`)

  const env = { FAKE_SUDO_LOG: sudoLog }
  const valid = runScript(fixture.runner, [
    '--preflight',
    '--chromium',
    fixture.chromium,
    '--user',
    'mac',
  ], { env })
  assert.ok(valid.status === 0 || valid.status === 1, `stdout:\n${valid.stdout}\nstderr:\n${valid.stderr}`)
  const validData = JSON.parse(valid.stdout)
  for (const key of [
    'user',
    'node',
    'tools',
    'chromium',
    'disk',
    'applicationFirewall',
    'proxyPorts',
    'udpProxyPorts',
    'groups',
    'gidCollisions',
    'mainRules',
    'installRoot',
    'fwctlStatus',
    'productionVersion',
  ]) {
    assert.ok(Object.hasOwn(validData.checks, key), `missing preflight check: ${key}`)
  }
  assert.equal(validData.checks.udpProxyPorts.ok, false)
  assert.match(validData.checks.udpProxyPorts.sockets.join('\n'), /43120/)
  assert.equal(validData.checks.mainRules.state, 'present')
  assert.equal(validData.checks.mainRules.contentValid, true)
  assert.equal(validData.checks.mainRules.advisory, false)
  assert.equal(validData.checks.mainRules.exact, true)
  assert.equal(validData.checks.groups.items.length, 16)
  assert.equal(validData.checks.groups.ok, true)
  assert.equal(validData.checks.gidCollisions.items.length, 16)
  assert.equal(validData.checks.gidCollisions.ok, true)
  assert.equal(validData.checks.fwctlStatus.installed, true)
  assert.equal(validData.checks.fwctlStatus.anchorReferenced, true)
  assert.equal(validData.checks.fwctlStatus.ok, true)
  const sudoArgs = readFileSync(sudoLog, 'utf8').trim().split('\n')
  assert.equal(sudoArgs[0], '-n')
  assert.equal(sudoArgs.at(-1), 'status')

  writeFileSync(fixture.pfConf, `${validPf}unexpected trailing line\n`, 'utf8')
  const invalid = runScript(fixture.runner, [
    '--preflight',
    '--chromium',
    fixture.chromium,
    '--user',
    'mac',
  ], { env })
  assert.ok(invalid.status === 0 || invalid.status === 1, `stdout:\n${invalid.stdout}\nstderr:\n${invalid.stderr}`)
  const invalidData = JSON.parse(invalid.stdout)
  assert.equal(invalidData.checks.mainRules.state, 'invalid')
  assert.equal(invalidData.checks.mainRules.contentValid, false)
  assert.match(invalidData.checks.mainRules.error, /not at EOF/i)

  const directoryError = runScript(fixture.runner, [
    '--preflight',
    '--chromium',
    fixture.chromium,
    '--user',
    'mac',
  ], { env: { ...env, FAKE_DSCL_READ_ERROR: 'dsh-ab-00:PrimaryGroupID' } })
  assert.ok(directoryError.status === 0 || directoryError.status === 1, `stdout:\n${directoryError.stdout}\nstderr:\n${directoryError.stderr}`)
  const directoryErrorData = JSON.parse(directoryError.stdout)
  assert.equal(directoryErrorData.checks.groups.items[0].state, 'error')
  assert.equal(directoryErrorData.checks.groups.items[0].ok, false)
  assert.match(directoryErrorData.checks.groups.items[0].error, /directory-service failure is not absence/i)

  const membershipError = runScript(fixture.runner, [
    '--preflight',
    '--chromium',
    fixture.chromium,
    '--user',
    'mac',
  ], {
    env: {
      ...env,
      FAKE_GROUP_PRESENT: 'dsh-ab-00',
      FAKE_GROUP_GID: '42000',
      FAKE_DSCL_READ_ERROR: 'dsh-ab-00:GroupMembership',
    },
  })
  assert.ok(membershipError.status === 0 || membershipError.status === 1, `stdout:\n${membershipError.stdout}\nstderr:\n${membershipError.stderr}`)
  const membershipErrorData = JSON.parse(membershipError.stdout)
  assert.equal(membershipErrorData.checks.groups.items[0].state, 'error')
  assert.match(membershipErrorData.checks.groups.items[0].error, /GroupMembership/)

  const collisions = runScript(fixture.runner, [
    '--preflight',
    '--chromium',
    fixture.chromium,
    '--user',
    'mac',
  ], {
    env: {
      ...env,
      FAKE_GROUP_COLLISION: 'other-group',
      FAKE_USER_COLLISION: 'other-user',
    },
  })
  assert.ok(collisions.status === 0 || collisions.status === 1, `stdout:\n${collisions.stdout}\nstderr:\n${collisions.stderr}`)
  const collisionsData = JSON.parse(collisions.stdout)
  assert.equal(collisionsData.checks.gidCollisions.ok, false)
  assert.deepEqual(collisionsData.checks.gidCollisions.items[0].otherGroupMatches, ['other-group'])
  assert.deepEqual(collisionsData.checks.gidCollisions.items[0].userMatches, ['other-user'])
})

test('status and canaries-only dry-run remain read-only and preserve the CLI', t => {
  assert.match(installerSource, /st_mtime_ns/)
  const status = runScript(runner, ['--status'])
  assert.equal(status.status, 0, `stdout:\n${status.stdout}\nstderr:\n${status.stderr}`)
  const statusData = JSON.parse(status.stdout)
  assert.equal(statusData.installRootExists, existsSync('/usr/local/libexec/dsh-agent-browser'))
  assert.equal(statusData.manifestExists, existsSync('/usr/local/libexec/dsh-agent-browser/manifest.json'))
  assert.equal(statusData.receiptExists, existsSync('/usr/local/libexec/dsh-agent-browser/install-receipt.json'))
  assert.ok(statusData.latestReportPath === null || typeof statusData.latestReportPath === 'string')

  const reportDir = makeTempDir(t)
  writeFileSync(join(reportDir, 'summary.json'), JSON.stringify({ status: 'SECRET' }), 'utf8')
  const targetTarball = join(reportDir, 'secret-target.tar.gz')
  const packed = spawnSync('/usr/bin/tar', ['-czf', targetTarball, '-C', reportDir, 'summary.json'], {
    encoding: 'utf8',
  })
  assert.equal(packed.status, 0, packed.stderr)
  symlinkSync(targetTarball, join(reportDir, 'firewall-root-canary-link.tar.gz'))
  const symlinkStatus = runScript(runner, ['--status', '--report-root', reportDir])
  assert.equal(symlinkStatus.status, 0, `stdout:\n${symlinkStatus.stdout}\nstderr:\n${symlinkStatus.stderr}`)
  const symlinkData = JSON.parse(symlinkStatus.stdout)
  assert.match(symlinkData.latestReport.error, /symlink|non-regular/i)

  const canariesOnly = runScript(runner, [
    '--dry-run',
    '--canaries-only',
    '--chromium',
    chromium,
    '--user',
    'mac',
  ])
  assert.equal(canariesOnly.status, 0, `stdout:\n${canariesOnly.stdout}\nstderr:\n${canariesOnly.stderr}`)
  assert.doesNotMatch(canariesOnly.stdout, /^INSTALL:/m)
  assert.equal((canariesOnly.stdout.match(/^CANARY /gmu) ?? []).length, 3)
})

test('root runner rejects SUDO_USER mismatch before exporting the target user', t => {
  const fixture = makeRunnerFixture(t)
  const source = readFileSync(fixture.runner, 'utf8')
    .replace('if ((EUID == 0 || INSTALLED_RUNNER == 1)); then', 'if true; then')
  writeFileSync(fixture.runner, source)
  const result = runScript(fixture.runner, [
    '--dry-run',
    '--chromium',
    fixture.chromium,
    '--user',
    'other-user',
  ], { env: { SUDO_USER: 'mac' } })
  assert.equal(result.status, 64, result.stdout + result.stderr)
  assert.match(result.stderr, /SUDO_USER must match --user=other-user/)
})

test('runner passes bash syntax validation', () => {
  const result = spawnSync('/bin/bash', ['-n', runner], { encoding: 'utf8' })
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
})
