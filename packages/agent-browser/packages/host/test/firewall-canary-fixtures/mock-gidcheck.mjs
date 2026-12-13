#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

function usage() {
  console.error('usage: mock-gidcheck --root-pid <pid> --expected-gid <gid> --json')
  process.exit(64)
}

const args = process.argv.slice(2)
let rootPid
let expectedGid
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--root-pid') rootPid = Number(args[++index])
  else if (args[index] === '--expected-gid') expectedGid = Number(args[++index])
  else if (args[index] === '--json') continue
  else usage()
}
if (!Number.isInteger(rootPid) || rootPid <= 0 || !Number.isInteger(expectedGid)) usage()
if (process.env.FIREWALL_FIXTURE_GIDCHECK_INVALID === '1') {
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

const runtimeDir = process.env.FIREWALL_FIXTURE_RUNTIME_DIR
if (!runtimeDir) {
  console.log(JSON.stringify({ root_pid: rootPid, expected_gid: expectedGid, ok: false, processes: [], error: 'fixture runtime dir missing' }))
  process.exit(66)
}

let registry
try {
  const files = fs.readdirSync(runtimeDir).filter(name => name.endsWith('-processes.json'))
  for (const file of files) {
    const candidate = JSON.parse(fs.readFileSync(path.join(runtimeDir, file), 'utf8'))
    if (candidate.rootPid === rootPid) {
      registry = candidate
      break
    }
  }
} catch (error) {
  console.log(JSON.stringify({ root_pid: rootPid, expected_gid: expectedGid, ok: false, processes: [], error: String(error) }))
  process.exit(66)
}

if (!registry) {
  console.log(JSON.stringify({ root_pid: rootPid, expected_gid: expectedGid, ok: false, processes: [], error: 'root process missing from fixture registry' }))
  process.exit(65)
}

const gid = process.getgid()
const uid = process.getuid()
const processes = [
  { pid: registry.rootPid, ppid: process.ppid, uid, gid, comm: 'mock-chromium' },
  ...(Number.isInteger(registry.childPid) ? [{ pid: registry.childPid, ppid: registry.rootPid, uid, gid, comm: 'mock-chromium-child' }] : []),
]
for (const entry of processes) {
  try {
    process.kill(entry.pid, 0)
  } catch (error) {
    if (error.code !== 'EPERM') {
      console.log(JSON.stringify({ root_pid: rootPid, expected_gid: expectedGid, ok: false, processes, error: `process ${entry.pid} missing` }))
      process.exit(65)
    }
  }
}
const ok = processes.every(entry => entry.gid === expectedGid)
console.log(JSON.stringify({ root_pid: rootPid, expected_gid: expectedGid, ok, processes }))
process.exit(ok ? 0 : 67)
