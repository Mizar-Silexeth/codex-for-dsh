import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const moduleUrl = new URL('../packages/host/src/firewall-slots.js', import.meta.url).href
const manifestPath = process.argv[2] ?? '/usr/local/libexec/dsh-agent-browser/manifest.json'
const lockRoot = path.join(os.homedir(), 'Library', 'Application Support', 'dsh-agent-browser', 'firewall-locks')
const childCode = `
import { loadFirewallManifest, FirewallSlotAllocator } from ${JSON.stringify(moduleUrl)};
const [manifestPath, sessionId] = process.argv.slice(1);
const manifest = await loadFirewallManifest(manifestPath);
const allocator = new FirewallSlotAllocator(manifest, { hostGids: new Set([process.getgid(), process.getegid()]) });
const slot = await allocator.acquire(sessionId);
process.stdout.write(JSON.stringify({ type: 'ready', sessionId, slot }) + '\\n');
await new Promise(resolve => {
  const timer = setTimeout(resolve, 15000);
  process.stdin.once('data', () => { clearTimeout(timer); resolve(); });
  process.stdin.resume();
});
allocator.release(slot);
process.stdout.write(JSON.stringify({ type: 'released', sessionId, slotId: slot.id }) + '\\n');
`
const children = []
function start(sessionId) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, manifestPath, sessionId], { stdio: ['pipe', 'pipe', 'pipe'] })
  const state = { child, sessionId, ready: null, released: null, stderr: '', exited: null }
  child.stderr.on('data', chunk => { state.stderr += chunk.toString() })
  child.stdout.on('data', chunk => {
    for (const line of chunk.toString().split('\n').filter(Boolean)) {
      const record = JSON.parse(line)
      if (record.type === 'ready') state.ready = record
      if (record.type === 'released') state.released = record
    }
  })
  child.once('exit', (code, signal) => { state.exited = { code, signal } })
  children.push(state)
  return state
}
async function waitFor(predicate, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`timeout waiting for ${label}`)
}
const report = { status: 'UNVER', manifestPath, children: [], lockRoot, errors: [] }
try {
  const first = start('lock-canary-a')
  const second = start('lock-canary-b')
  await waitFor(() => first.ready && second.ready, 'both allocators')
  if (first.ready.slot.id === second.ready.slot.id) throw new Error('two Host processes acquired the same slot')
  if (first.ready.slot.gid === second.ready.slot.gid) throw new Error('two Host processes acquired the same gid')
  if (first.ready.slot.proxyPort === second.ready.slot.proxyPort) throw new Error('two Host processes acquired the same proxy port')
  report.children = [first, second].map(state => ({ sessionId: state.sessionId, slot: state.ready.slot }))
  first.child.stdin.write('release\n')
  second.child.stdin.write('release\n')
  await waitFor(() => first.released && second.released && first.exited && second.exited, 'clean release')
  if (first.exited.code !== 0 || second.exited.code !== 0) throw new Error(`child exit failure: ${JSON.stringify([first.exited, second.exited])}`)
  for (const state of [first, second]) {
    const lockPath = path.join(lockRoot, `${state.ready.slot.id}.lock`)
    if (await fs.access(lockPath).then(() => true).catch(() => false)) throw new Error(`lock remains after release: ${lockPath}`)
  }
  report.status = 'PASS'
} catch (error) {
  report.errors.push(error instanceof Error ? error.message : String(error))
  for (const state of children) {
    if (state.stderr) report.errors.push(`${state.sessionId} stderr: ${state.stderr.trim()}`)
    if (state.exited) report.errors.push(`${state.sessionId} exit: ${JSON.stringify(state.exited)}`)
  }
} finally {
  for (const state of children) {
    if (!state.exited) state.child.kill('SIGKILL')
  }
}
console.log(JSON.stringify(report, null, 2))
if (report.status !== 'PASS' || report.errors.length > 0) process.exitCode = 1
