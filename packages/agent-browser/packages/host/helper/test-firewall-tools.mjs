import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { firewallToolchainSkipReason } from '../test/helpers/environment.mjs'

const execFileAsync = promisify(execFile)
const helperDir = path.dirname(fileURLToPath(import.meta.url))
const launcherSource = path.join(helperDir, 'setgid-chromium.c')
const gidcheckSource = path.join(helperDir, 'gidcheck.c')
const buildScript = path.join(helperDir, 'build-firewall-tools.sh')
const compileFlags = Object.freeze([
  '-std=c11',
  '-mmacosx-version-min=13.0',
  '-Wall',
  '-Wextra',
  '-Werror',
  '-O2',
  '-fstack-protector-strong',
  '-D_FORTIFY_SOURCE=2',
])

const fixtureSource = String.raw`
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/proc_info.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
static volatile sig_atomic_t stopping = 0;

static void stop_handler(int signo) {
  (void)signo;
  stopping = 1;
}

static void json_string(const char *value) {
  putchar('"');
  for (const unsigned char *p = (const unsigned char *)value; *p != '\0'; p++) {
    switch (*p) {
      case '"': fputs("\\\"", stdout); break;
      case '\\': fputs("\\\\", stdout); break;
      case '\b': fputs("\\b", stdout); break;
      case '\f': fputs("\\f", stdout); break;
      case '\n': fputs("\\n", stdout); break;
      case '\r': fputs("\\r", stdout); break;
      case '\t': fputs("\\t", stdout); break;
      default:
        if (*p < 0x20) printf("\\u%04x", (unsigned int)*p);
        else putchar((int)*p);
    }
  }
  putchar('"');
}

static void emit_fixture_json(int argc, char **argv) {
  int open_fds[64];
  size_t open_count = 0;
  for (int fd = 0; fd < 64 && open_count < sizeof(open_fds) / sizeof(open_fds[0]); fd++) {
    errno = 0;
    if (fcntl(fd, F_GETFD) != -1 || errno != EBADF) open_fds[open_count++] = fd;
  }

  struct proc_bsdinfo info;
  if (proc_pidinfo(getpid(), PROC_PIDTBSDINFO, 0, &info, (int)sizeof(info)) != (int)sizeof(info)) _exit(70);

  fputs("FIXTURE_JSON=", stdout);
  fputs("{\"pid\":", stdout);
  printf("%ld", (long)getpid());
  fputs(",\"ppid\":", stdout);
  printf("%ld", (long)getppid());
  fputs(",\"uid\":", stdout);
  printf("%ld", (long)getuid());
  fputs(",\"euid\":", stdout);
  printf("%ld", (long)geteuid());
  fputs(",\"gid\":", stdout);
  printf("%ld", (long)getgid());
  fputs(",\"egid\":", stdout);
  printf("%ld", (long)getegid());
  fputs(",\"svuid\":", stdout);
  printf("%lu", (unsigned long)info.pbi_svuid);
  fputs(",\"svgid\":", stdout);
  printf("%lu", (unsigned long)info.pbi_svgid);
  fputs(",\"argv\":[", stdout);
  for (int i = 0; i < argc; i++) {
    if (i != 0) putchar(',');
    json_string(argv[i]);
  }
  fputs("],\"env_names\":[", stdout);
  bool first = true;
  for (char **entry = environ; entry != NULL && *entry != NULL; entry++) {
    const char *equals = strchr(*entry, '=');
    if (equals == NULL || equals == *entry) continue;
    size_t length = (size_t)(equals - *entry);
    char *name = malloc(length + 1);
    if (name == NULL) _exit(70);
    memcpy(name, *entry, length);
    name[length] = '\0';
    if (!first) putchar(',');
    first = false;
    json_string(name);
    free(name);
  }
  fputs("],\"open_fds\":[", stdout);
  for (size_t i = 0; i < open_count; i++) {
    if (i != 0) putchar(',');
    printf("%d", open_fds[i]);
  }
  fputs("]}\n", stdout);
  fflush(stdout);
}

static int run_tree(void) {
  pid_t child = fork();
  if (child < 0) return 70;
  if (child == 0) {
    pid_t grandchild = fork();
    if (grandchild < 0) _exit(70);
    if (grandchild == 0) {
      printf("TREE_GRAND=%ld\n", (long)getpid());
      fflush(stdout);
      while (!stopping) pause();
      _exit(0);
    }
    printf("TREE_CHILD=%ld\n", (long)getpid());
    fflush(stdout);
    while (!stopping) pause();
    kill(grandchild, SIGTERM);
    waitpid(grandchild, NULL, 0);
    _exit(0);
  }
  printf("TREE_ROOT=%ld\n", (long)getpid());
  fflush(stdout);
  signal(SIGTERM, stop_handler);
  signal(SIGINT, stop_handler);
  while (!stopping) pause();
  kill(child, SIGTERM);
  waitpid(child, NULL, 0);
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--fork-tree") == 0) return run_tree();
  emit_fixture_json(argc, argv);
  return 0;
}
`

let root
let gidcheck
let fixturePath
let allowlistPath
let baseLauncher
const activeProcessGroups = new Set()

async function compile(sourcePath, outputPath, extraFlags = []) {
  await execFileAsync('/usr/bin/clang', [...compileFlags, ...extraFlags, sourcePath, '-o', outputPath], { timeout: 120_000 })
  await fs.chmod(outputPath, 0o755)
  await execFileAsync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', outputPath], { timeout: 30_000 })
  await execFileAsync('/usr/bin/codesign', ['--verify', '--strict', outputPath], { timeout: 30_000 })
}

async function compileLauncher(name, {
  uid = process.getuid(),
  gid = process.getgid(),
  launcherOwnerUid = process.getuid(),
  allowlistOwnerUid = process.getuid(),
  launcherMode = 0o755,
  allowlist = allowlistPath,
} = {}) {
  const outputPath = path.join(root, name)
  await compile(launcherSource, outputPath, [
    '-DDSH_FIREWALL_TESTING=1',
    `-DEXPECTED_UID=${uid}`,
    `-DEXPECTED_GID=${gid}`,
    `-DDSH_FIREWALL_TEST_LAUNCHER_UID=${launcherOwnerUid}`,
    `-DDSH_FIREWALL_TEST_ALLOWLIST_UID=${allowlistOwnerUid}`,
    `-DDSH_FIREWALL_TEST_LAUNCHER_MODE=0${launcherMode.toString(8)}`,
    `-DCHROMIUM_ALLOWLIST_PATH="${allowlist}"`,
  ])
  await fs.chmod(outputPath, launcherMode)
  await execFileAsync('/usr/bin/codesign', ['--verify', '--strict', outputPath], { timeout: 30_000 })
  return outputPath
}

function spawnCollect(command, args, options = {}) {
  const child = spawn(command, args, {
    detached: options.detached ?? false,
    env: options.env ?? process.env,
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', chunk => { stdout += chunk.toString('utf8') })
  child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8') })
  const completion = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  if (options.detached) activeProcessGroups.add(child.pid)
  return { child, completion, get stdout() { return stdout }, get stderr() { return stderr } }
}

async function run(command, args, options = {}) {
  const running = spawnCollect(command, args, options)
  const result = await running.completion
  return { ...result, pid: running.child.pid, stdout: running.stdout, stderr: running.stderr }
}

function launcherArgs(chromiumPath, args = []) {
  return ['--helper-pid', String(process.pid), chromiumPath, ...args]
}

async function waitFor(predicate, timeoutMs = 5_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for ${label}`)
}

async function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function stopProcessGroup(child) {
  if (!child?.pid) return
  if (await pidAlive(child.pid)) {
    try { process.kill(-child.pid, 'SIGTERM') } catch {}
  }
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline && await pidAlive(child.pid)) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  if (await pidAlive(child.pid)) {
    try { process.kill(-child.pid, 'SIGKILL') } catch {}
  }
  activeProcessGroups.delete(child.pid)
}

function fixtureJson(stdout) {
  const line = stdout.split('\n').find(value => value.startsWith('FIXTURE_JSON='))
  assert.ok(line, `fixture JSON line missing from stdout: ${stdout}`)
  return JSON.parse(line.slice('FIXTURE_JSON='.length))
}

function treePids(stdout) {
  const rootMatch = stdout.match(/^TREE_ROOT=(\d+)$/m)
  const childMatch = stdout.match(/^TREE_CHILD=(\d+)$/m)
  const grandchildMatch = stdout.match(/^TREE_GRAND=(\d+)$/m)
  assert.ok(rootMatch && childMatch && grandchildMatch, `incomplete tree output: ${stdout}`)
  return {
    root: Number(rootMatch[1]),
    child: Number(childMatch[1]),
    grandchild: Number(grandchildMatch[1]),
  }
}

before(async () => {
  // The compiled-fixture build below is macOS-only (clang rejects
  // -mmacosx-version-min on Linux), and a `before` hook runs BEFORE any test
  // body can decline, so gating only the test bodies still failed 24 tests
  // (run 49091721978). Skip the build here instead; each gated body then
  // reports the reason itself.
  if (firewallToolchainSkipReason()) return
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ab-firewall-tools-'))
  await fs.chmod(root, 0o700)
  for (const source of [launcherSource, gidcheckSource, buildScript]) await fs.access(source)

  gidcheck = path.join(root, 'gidcheck')
  await compile(gidcheckSource, gidcheck)

  const fixtureSourcePath = path.join(root, 'fixture.c')
  await fs.writeFile(fixtureSourcePath, fixtureSource, { mode: 0o600 })
  fixturePath = path.join(root, 'fake-chromium')
  await compile(fixtureSourcePath, fixturePath)
  fixturePath = await fs.realpath(fixturePath)

  allowlistPath = path.join(root, 'chromium-allowlist.txt')
  await fs.writeFile(allowlistPath, `${fixturePath}\n`, { mode: 0o600 })
  await fs.chmod(allowlistPath, 0o600)
  baseLauncher = await compileLauncher('chromium-launcher')
})

after(async () => {
  for (const pid of [...activeProcessGroups]) {
    try { process.kill(-pid, 'SIGKILL') } catch {}
  }
  activeProcessGroups.clear()
  if (root) await fs.rm(root, { recursive: true, force: true })
})

export function registerFirewallToolTests() {
  // These register the macOS C toolchain suites (setgid launcher + gidcheck,
  // both compiled with -mmacosx-version-min). Linux has no such compiler line
  // and no setgid/pf story, so each test prints its reason and skips there;
  // on macOS macFirewallSkipReason is null and every body runs unchanged.
  const macFirewallSkipReason = firewallToolchainSkipReason()
  const macTest = (name, fn) => test(name, async t => {
    if (macFirewallSkipReason) {
      t.diagnostic(`SKIP ${name}: ${macFirewallSkipReason}`)
      t.skip(macFirewallSkipReason)
      return
    }
    return fn(t)
  })
  macTest('F2P: build script creates both signed tools in a new output directory', async () => {
    const outputDir = path.join(root, 'build-output')
    const result = await run('/bin/bash', [
      buildScript,
      '--uid', String(process.getuid()),
      '--gid', String(process.getgid()),
      '--allowlist', allowlistPath,
      '--output-dir', outputDir,
    ])
    assert.equal(result.code, 0, result.stderr)
    for (const name of ['chromium-launcher', 'gidcheck']) {
      const artifact = path.join(outputDir, name)
      const stat = await fs.stat(artifact)
      assert.equal(stat.isFile(), true)
      assert.equal(stat.mode & 0o111, 0o111)
      await execFileAsync('/usr/bin/codesign', ['--verify', '--strict', artifact], { timeout: 30_000 })
    }
    const script = await fs.readFile(buildScript, 'utf8')
    for (const flag of ['-Wall', '-Wextra', '-Werror', '-O2', '-fstack-protector-strong', '-D_FORTIFY_SOURCE=2']) {
      assert.ok(script.includes(flag), `build script missing ${flag}`)
    }
    assert.match(script, /codesign\s+--force\s+--sign\s+-\s+--timestamp=none/)
    assert.doesNotMatch(script, /DSH_FIREWALL_TESTING/)
  })

  macTest('F2P: launcher source forbids setuid, shell and process-spawn APIs', async () => {
    const source = await fs.readFile(launcherSource, 'utf8')
    assert.match(source, /#define REQUIRED_LAUNCHER_MODE 02755/)
    assert.doesNotMatch(source, /\bsetuid\s*\(/)
    assert.doesNotMatch(source, /\bsetreuid\s*\(/)
    assert.doesNotMatch(source, /\bsetresuid\s*\(/)
    assert.doesNotMatch(source, /\bsystem\s*\(/)
    assert.doesNotMatch(source, /\bpopen\s*\(/)
    assert.doesNotMatch(source, /\bexecvpe?\s*\(/)
    assert.match(source, /\bexecv\s*\(/)
    const checker = await fs.readFile(gidcheckSource, 'utf8')
    assert.match(checker, /proc_listpids\s*\(/)
    assert.match(checker, /PROC_PIDTBSDINFO/)
    assert.doesNotMatch(checker, /\bsystem\s*\(/)
    assert.doesNotMatch(checker, /\bpopen\s*\(/)
  })

  macTest('F2P: gid matching covers real/effective/saved and fails closed on unverifiable pids', async () => {
    const harnessSource = path.join(root, 'gid-logic-test.c')
    const harnessBinary = path.join(root, 'gid-logic-test')
    const includePath = gidcheckSource.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
    await fs.writeFile(harnessSource, `#define main gidcheck_program_main
#include "${includePath}"
#undef main
int main(void) {
  struct process_record record;
  memset(&record, 0, sizeof(record));
  record.rgid = 42000;
  record.gid = 20;
  record.svgid = 20;
  if (!record_matches_any_gid(&record, 42000)) return 1;
  if (record_gids_match(&record, 42000)) return 2;

  record.rgid = 20;
  record.gid = 20;
  record.svgid = 42000;
  if (!record_matches_any_gid(&record, 42000)) return 3;
  if (record_gids_match(&record, 42000)) return 4;

  record.rgid = 20;
  record.gid = 42000;
  record.svgid = 20;
  if (!record_matches_any_gid(&record, 42000)) return 5;
  if (record_gids_match(&record, 42000)) return 6;

  record.rgid = 42000;
  record.gid = 42000;
  record.svgid = 42000;
  if (!record_gids_match(&record, 42000)) return 7;

  struct check_report report;
  memset(&report, 0, sizeof(report));
  report.unverifiable_count = 1;
  if (finalize_gid_report(&report) != 66) return 8;
  report.unverifiable_count = 0;
  report.process_count = 1;
  if (finalize_gid_report(&report) != 67) return 9;
  report.process_count = 0;
  if (finalize_gid_report(&report) != 0) return 10;
  return 0;
}
`, { mode: 0o600 })
    await compile(harnessSource, harnessBinary)
    const result = await run(harnessBinary, [])
    assert.equal(result.code, 0, result.stderr)
  })

  macTest('F2P negative: wrong expected uid fails before exec', async () => {
    const launcher = await compileLauncher('launcher-wrong-uid', { uid: process.getuid() + 1 })
    const result = await run(launcher, launcherArgs(fixturePath, ['--probe']))
    assert.notEqual(result.code, 0)
    assert.doesNotMatch(result.stdout, /FIXTURE_JSON=/)
  })

  macTest('F2P negative: wrong expected gid fails before exec', async () => {
    const launcher = await compileLauncher('launcher-wrong-gid', { gid: process.getgid() + 1 })
    const result = await run(launcher, launcherArgs(fixturePath, ['--probe']))
    assert.notEqual(result.code, 0)
    assert.doesNotMatch(result.stdout, /FIXTURE_JSON=/)
  })

  macTest('F2P negative: launcher mode other than the required mode fails before exec', async () => {
    const launcher = path.join(root, 'launcher-wrong-mode')
    await fs.copyFile(baseLauncher, launcher)
    await fs.chmod(launcher, 0o700)
    const result = await run(launcher, launcherArgs(fixturePath, ['--probe']))
    assert.notEqual(result.code, 0)
    assert.doesNotMatch(result.stdout, /FIXTURE_JSON=/)
  })

  macTest('F2P negative: non-root launcher owner is rejected', async () => {
    const launcher = await compileLauncher('launcher-wrong-owner', { launcherOwnerUid: 0 })
    const result = await run(launcher, launcherArgs(fixturePath, ['--probe']))
    assert.notEqual(result.code, 0)
    assert.doesNotMatch(result.stdout, /FIXTURE_JSON=/)
  })

  macTest('F2P negative: non-root allowlist owner is rejected', async () => {
    const launcher = await compileLauncher('launcher-wrong-allowlist-owner', { allowlistOwnerUid: 0 })
    const result = await run(launcher, launcherArgs(fixturePath, ['--probe']))
    assert.notEqual(result.code, 0)
    assert.doesNotMatch(result.stdout, /FIXTURE_JSON=/)
  })

  macTest('F2P negative: group/world-writable allowlist is rejected', async () => {
    const writableAllowlist = path.join(root, 'writable-allowlist.txt')
    await fs.writeFile(writableAllowlist, `${fixturePath}\n`, { mode: 0o666 })
    await fs.chmod(writableAllowlist, 0o666)
    const launcher = await compileLauncher('launcher-writable-allowlist', { allowlist: writableAllowlist })
    const result = await run(launcher, launcherArgs(fixturePath, ['--probe']))
    assert.notEqual(result.code, 0)
    assert.doesNotMatch(result.stdout, /FIXTURE_JSON=/)
  })

  macTest('F2P negative: disallowed, relative and empty Chromium paths fail closed', async () => {
    for (const candidate of ['/bin/echo', 'relative/chromium', '']) {
      const result = await run(baseLauncher, launcherArgs(candidate, ['--probe']))
      assert.notEqual(result.code, 0, `candidate unexpectedly accepted: ${JSON.stringify(candidate)}`)
      assert.doesNotMatch(result.stdout, /FIXTURE_JSON=/)
    }
  })

  macTest('F2P negative: launcher invoked through a symlink is rejected', async () => {
    const linkPath = path.join(root, 'launcher-link')
    await fs.symlink(baseLauncher, linkPath)
    const result = await run(linkPath, launcherArgs(fixturePath, ['--probe']))
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /symlink/i)
    assert.doesNotMatch(result.stdout, /FIXTURE_JSON=/)
  })

  macTest('F2P: allowed symlink is canonicalized to the allowlisted Chromium', async () => {
    const linkPath = path.join(root, 'chromium-link')
    await fs.symlink(fixturePath, linkPath)
    const result = await run(baseLauncher, launcherArgs(linkPath, ['--probe']))
    assert.equal(result.code, 0, result.stderr)
    assert.equal(fixtureJson(result.stdout).argv[0], fixturePath)
  })

  macTest('F2P: dangerous environment variables are removed and safe environment survives', async t => {
    const dangerous = [
      'DYLD_INSERT_LIBRARIES',
      'DYLD_LIBRARY_PATH',
      'LD_PRELOAD',
      'LD_LIBRARY_PATH',
      'NODE_OPTIONS',
      'PYTHONPATH',
      'BASH_ENV',
    ]
    const env = { ...process.env, DSH_FIREWALL_SAFE: 'kept' }
    for (const name of dangerous) env[name] = name === 'DYLD_INSERT_LIBRARIES' ? '' : '/nonexistent-dsh-firewall-probe'
    const result = await run(baseLauncher, launcherArgs(fixturePath, ['--probe']), { env })
    assert.equal(result.code, 0, result.stderr)
    const record = fixtureJson(result.stdout)
    for (const name of dangerous) assert.equal(record.env_names.includes(name), false, `${name} survived`)
    assert.equal(record.env_names.includes('DSH_FIREWALL_SAFE'), true)
    t.diagnostic(`env-scrub ${JSON.stringify({ dangerousRemoved: dangerous.every(name => !record.env_names.includes(name)), safePreserved: record.env_names.includes('DSH_FIREWALL_SAFE') })}`)
  })

  macTest('F2P: fd 0/1/2/3/4 survive and all other inherited descriptors close', async t => {
    const extra = await fs.open(path.join(root, 'extra-fd'), 'w+')
    try {
      const stdio = ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', extra.fd]
      const result = await run(baseLauncher, launcherArgs(fixturePath, ['--probe']), { stdio })
      assert.equal(result.code, 0, result.stderr)
      const record = fixtureJson(result.stdout)
      for (const fd of [0, 1, 2, 3, 4]) assert.equal(record.open_fds.includes(fd), true, `fd ${fd} missing`)
      for (const fd of record.open_fds) assert.ok(fd <= 4, `unexpected fd ${fd} survived`)
      t.diagnostic(`fd-policy ${JSON.stringify({ openFds: record.open_fds, inheritedFd9Closed: !record.open_fds.includes(9) })}`)
    } finally {
      await extra.close()
    }
  })

  macTest('F2P negative: --helper-pid is required', async () => {
    const result = await run(baseLauncher, [fixturePath, '--probe'])
    assert.equal(result.code, 64)
    assert.match(result.stderr, /usage:/i)
    assert.doesNotMatch(result.stdout, /FIXTURE_JSON=/)
  })

  macTest('F2P negative: wrong helper parent pid is rejected', async () => {
    const result = await run(baseLauncher, ['--helper-pid', String(process.pid + 1), fixturePath, '--probe'])
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /parent/i)
    assert.doesNotMatch(result.stdout, /FIXTURE_JSON=/)
  })

  macTest('F2P: same-gid launcher exec preserves pid, argv and locks real/effective gid', async t => {
    const running = spawnCollect(baseLauncher, launcherArgs(fixturePath, ['--probe', 'argument with spaces']))
    t.after(() => stopProcessGroup(running.child))
    const result = await running.completion
    assert.equal(result.code, 0, running.stderr)
    const record = fixtureJson(running.stdout)
    assert.equal(record.pid, running.child.pid)
    assert.equal(record.uid, process.getuid())
    assert.equal(record.euid, process.getuid())
    assert.equal(record.gid, process.getgid())
    assert.equal(record.egid, process.getgid())
    assert.equal(record.svuid, process.getuid())
    assert.equal(record.svgid, process.getgid())
    assert.deepEqual(record.argv, [fixturePath, '--probe', 'argument with spaces'])
    t.diagnostic(`same-gid ${JSON.stringify({ pid: record.pid, uid: record.uid, euid: record.euid, svuid: record.svuid, gid: record.gid, egid: record.egid, svgid: record.svgid, argv: record.argv })}`)
    await waitFor(async () => !(await pidAlive(record.pid)), 3_000, 'fixture natural exit')
  })

  macTest('F2P: gidcheck --self --json reports real/effective/saved uid and gid', async t => {
    const result = await run(gidcheck, ['--self', '--json'])
    assert.equal(result.code, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, true)
    assert.equal(report.pid, result.pid)
    assert.equal(report.ruid, process.getuid())
    assert.equal(report.euid, process.geteuid())
    assert.equal(report.svuid, process.getuid())
    assert.equal(report.rgid, process.getgid())
    assert.equal(report.egid, process.getegid())
    assert.equal(report.svgid, process.getgid())
    t.diagnostic(`gidcheck-self ${JSON.stringify(report)}`)
  })

  macTest('F2P: gidcheck enumerates root, child and grandchild with stable JSON schema', async t => {
    const running = spawnCollect(fixturePath, ['--fork-tree'], { detached: true })
    t.after(() => stopProcessGroup(running.child))
    await waitFor(() => ['TREE_ROOT=', 'TREE_CHILD=', 'TREE_GRAND='].every(marker => running.stdout.includes(marker)), 5_000, 'complete fixture tree')
    const pids = treePids(running.stdout)
    const result = await run(gidcheck, ['--root-pid', String(pids.root), '--expected-gid', String(process.getgid()), '--json'], {
      env: { PATH: '/nonexistent' },
    })
    assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`)
    const report = JSON.parse(result.stdout)
    assert.equal(report.root_pid, pids.root)
    assert.equal(report.expected_gid, process.getgid())
    assert.equal(report.ok, true)
    assert.equal(report.error, undefined)
    assert.deepEqual(new Set(report.processes.map(entry => entry.pid)), new Set([pids.root, pids.child, pids.grandchild]))
    for (const entry of report.processes) {
      assert.equal(entry.uid, process.getuid())
      assert.equal(entry.rgid, process.getgid())
      assert.equal(entry.gid, process.getgid())
      assert.equal(entry.svgid, process.getgid())
      assert.equal(typeof entry.ppid, 'number')
      assert.equal(typeof entry.comm, 'string')
    }
    assert.equal(report.processes.find(entry => entry.pid === pids.child).ppid, pids.root)
    assert.equal(report.processes.find(entry => entry.pid === pids.grandchild).ppid, pids.child)
    t.diagnostic(`gidcheck-tree ${JSON.stringify(report)}`)
    await stopProcessGroup(running.child)
    for (const pid of [pids.root, pids.child, pids.grandchild]) {
      await waitFor(async () => !(await pidAlive(pid)), 3_000, `pid ${pid} cleanup`)
    }
  })

  macTest('F2P negative: gidcheck reports every tree member and fails on gid mismatch', async t => {
    const running = spawnCollect(fixturePath, ['--fork-tree'], { detached: true })
    t.after(() => stopProcessGroup(running.child))
    await waitFor(() => ['TREE_ROOT=', 'TREE_CHILD=', 'TREE_GRAND='].every(marker => running.stdout.includes(marker)), 5_000, 'complete fixture tree')
    const pids = treePids(running.stdout)
    const expectedGid = process.getgid() + 1
    const result = await run(gidcheck, ['--root-pid', String(pids.root), '--expected-gid', String(expectedGid), '--json'])
    assert.equal(result.code, 67)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, false)
    assert.equal(report.expected_gid, expectedGid)
    assert.equal(report.processes.length, 3)
    assert.match(report.error, /gid/i)
    await stopProcessGroup(running.child)
  })

  macTest('F2P: gidcheck --gid reports matching processes and fails while the fixture tree is alive', async t => {
    const running = spawnCollect(fixturePath, ['--fork-tree'], { detached: true })
    t.after(() => stopProcessGroup(running.child))
    await waitFor(() => ['TREE_ROOT=', 'TREE_CHILD=', 'TREE_GRAND='].every(marker => running.stdout.includes(marker)), 5_000, 'complete fixture tree')
    const pids = treePids(running.stdout)
    const result = await run(gidcheck, ['--gid', String(process.getgid()), '--json'])
    assert.notEqual(result.code, 0, `${result.stderr}\n${result.stdout}`)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, false)
    assert.equal(report.expected_gid, process.getgid())
    assert.equal(typeof report.unverifiable_pids, 'number')
    if (report.unverifiable_pids > 0) assert.equal(result.code, 66)
    else assert.equal(result.code, 67)
    const reportedPids = new Set(report.processes.map(entry => entry.pid))
    for (const pid of [pids.root, pids.child, pids.grandchild]) assert.equal(reportedPids.has(pid), true)
    await stopProcessGroup(running.child)
  })

  macTest('F2P: gidcheck --gid succeeds only when no process and no unverifiable pid remain', async () => {
    const result = await run(gidcheck, ['--gid', '42000', '--json'])
    const report = JSON.parse(result.stdout)
    assert.equal(report.expected_gid, 42000)
    assert.equal(typeof report.unverifiable_pids, 'number')
    if (report.unverifiable_pids > 0) {
      assert.equal(result.code, 66, `${result.stderr}\n${result.stdout}`)
      assert.equal(report.ok, false)
      assert.match(report.error, /unverifiable|permission|denied/i)
    } else {
      assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`)
      assert.equal(report.ok, true)
      assert.deepEqual(report.processes, [])
    }
  })

  macTest('F2P negative: gidcheck fails when root pid is missing', async () => {
    const result = await run(gidcheck, ['--root-pid', '99999999', '--expected-gid', String(process.getgid()), '--json'])
    assert.equal(result.code, 65)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, false)
    assert.match(report.error, /root|missing|not found/i)
  })

  macTest('F2P negative: gidcheck rejects invalid CLI with usage exit 64', async () => {
    const result = await run(gidcheck, [])
    assert.equal(result.code, 64)
    assert.match(result.stderr, /usage:/i)
  })
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) registerFirewallToolTests()
