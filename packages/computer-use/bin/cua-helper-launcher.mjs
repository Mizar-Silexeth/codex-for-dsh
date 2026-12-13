#!/usr/bin/env node
/** Launch the real CUA helper server directly when LaunchServices is blocked by the host sandbox. */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
if (args[0] !== '--ensure-shared') {
  console.error('cua-helper-launcher only supports --ensure-shared')
  process.exit(2)
}

const value = name => {
  const index = args.indexOf(name)
  if (index < 0 || index + 1 >= args.length) throw new Error(`Missing ${name}`)
  return args[index + 1]
}

const config = JSON.parse(readFileSync(new URL('./cua-helper-config.json', import.meta.url), 'utf8'))
const helperPathEnv = config.helperPathEnv ?? 'DSH_CUA_HELPER_PATH'

/** Release helper installed and TCC-authorized by DSH itself. */
function installedHelpers() {
  const root = join(homedir(), 'Library', 'Application Support', 'DeepSeek Harness', 'Computer Use')
  const found = []
  let entries
  try { entries = readdirSync(root) } catch { return found }
  for (const entry of entries.sort()) {
    found.push(join(root, entry, 'DSH Computer Use.app', 'Contents', 'MacOS', 'dsh-cua-native'))
  }
  found.push(join(root, 'DSH Computer Use.app', 'Contents', 'MacOS', 'dsh-cua-native'))
  return found
}

/** Native helper shipped by the @deepseek-ai/dsh-experimental-cua-macos package for this architecture. */
function packagedHelpers() {
  const candidates = []
  try {
    const require = createRequire(join(fileURLToPath(new URL('../package.json', import.meta.url)), '..'))
    const manifest = require.resolve('@deepseek-ai/dsh-experimental-cua-macos/package.json')
    const packageRoot = manifest.slice(0, -'/package.json'.length)
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
    const binRoot = join(packageRoot, 'native', 'bin', `darwin-${arch}`)
    const current = JSON.parse(readFileSync(join(binRoot, 'current.json'), 'utf8'))
    if (typeof current.bundle === 'string') {
      candidates.push(join(binRoot, current.bundle, 'DSH Computer Use.app', 'Contents', 'MacOS', 'dsh-cua-native'))
    }
  } catch {
    // The optional dependency may be absent; discovery simply yields nothing.
  }
  return candidates
}

function resolveHelper() {
  const explicit = [process.env[helperPathEnv], config.helperPath]
    .find(candidate => typeof candidate === 'string' && candidate.startsWith('/'))
  if (explicit) return existsSync(explicit) ? explicit : undefined
  return [...installedHelpers(), ...packagedHelpers()].find(candidate => existsSync(candidate))
}

const helper = resolveHelper()
if (helper === undefined) {
  const pinned = config.helperPath ? `pinned config path ${config.helperPath}` : 'no pinned config path'
  throw new Error(`CUA helper not found. Set ${helperPathEnv} to the dsh-cua-native executable (${pinned}).`)
}

const runtimeKey = value('--runtime-key')
const directory = value('--runtime-directory')
const timeoutMs = Number(value('--startup-timeout-ms'))
if (!/^[a-f0-9]{64}$/.test(runtimeKey) || !directory.startsWith('/') || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
  throw new Error('Invalid CUA launcher arguments')
}

const readyPath = `${directory}/${runtimeKey}.ready`
const socketPath = `${directory}/${runtimeKey}.sock`
if (existsSync(readyPath) && existsSync(socketPath)) process.exit(0)

const child = spawn(helper, [
  '--serve',
  '--startup-id', randomUUID(),
  '--runtime-key', runtimeKey,
  '--runtime-directory', directory,
  '--startup-timeout-ms', String(timeoutMs),
], { detached: true, stdio: 'ignore' })
child.unref()

const deadline = Date.now() + timeoutMs
while (Date.now() < deadline) {
  if (existsSync(readyPath) && existsSync(socketPath)) process.exit(0)
  if (child.exitCode !== null) {
    console.error(`CUA helper exited before becoming ready (${child.exitCode})`)
    process.exit(1)
  }
  await new Promise(resolve => setTimeout(resolve, 25))
}

console.error(`CUA helper did not become ready within ${timeoutMs}ms`)
process.exit(1)
