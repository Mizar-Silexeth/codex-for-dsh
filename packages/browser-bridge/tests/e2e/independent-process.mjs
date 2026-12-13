#!/usr/bin/env node
/** Run a command through LaunchServices so Chromium can initialize its own macOS sandbox. */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [script, ...args] = process.argv.slice(2)
if (script === undefined) {
  console.error('usage: node tests/e2e/independent-process.mjs <script> [args...]')
  process.exit(2)
}
if (process.platform !== 'darwin') {
  console.error('independent-process.mjs is macOS-only')
  process.exit(2)
}

function quote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

const root = await mkdtemp(join(tmpdir(), 'dshbe-independent-'))
const app = join(root, 'CommandHelper.app')
const contents = join(app, 'Contents')
const macos = join(contents, 'MacOS')
const helper = join(macos, 'helper')
const pidPath = join(root, 'command.pid')
const commandPidPath = join(root, 'command-child.pid')
const donePath = join(root, 'done')
const stdoutPath = join(root, 'stdout')
const stderrPath = join(root, 'stderr')
let helperPid
let commandPid

async function readOptional(path) {
  try { return await readFile(path, 'utf8') } catch { return '' }
}

async function waitFor(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try { return await readFile(path, 'utf8') } catch {}
    await delay(25)
  }
  throw new Error(`Timed out waiting for ${path}`)
}

function killIfAlive(pid, signal) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  try { process.kill(pid, signal) } catch (error) { if (error?.code !== 'ESRCH') throw error }
}

try {
  await mkdir(macos, { recursive: true })
  const bundleId = `dev.dsh.browser-bridge.e2e.${process.pid}.${randomBytes(6).toString('hex')}`
  await writeFile(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>helper</string><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>\n`, 'utf8')
  const command = [process.execPath, script, ...args].map(quote).join(' ')
  const envExports = Object.entries(process.env)
    .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key))
    .map(([key, value]) => `export ${key}=${quote(value)}`)
    .join('\n')
  await writeFile(helper, `#!/bin/sh\n${envExports}\nprintf '%s\\n' "$$" > ${quote(pidPath)}\ncd ${quote(process.cwd())} || exit 125\n${command} >${quote(stdoutPath)} 2>${quote(stderrPath)} &\nchild=$!\nprintf '%s\\n' "$child" > ${quote(commandPidPath)}\nwait "$child"\ncode=$?\nprintf '%s\\n' "$code" > ${quote(donePath)}\nexit "$code"\n`, 'utf8')
  await chmod(helper, 0o700)
  const opened = spawnSync('/usr/bin/open', ['-n', '-g', app], { encoding: 'utf8', timeout: 10_000 })
  if (opened.error) throw opened.error
  if (opened.status !== 0) throw new Error(`open failed (${opened.status}): ${opened.stderr.trim() || opened.stdout.trim()}`)
  helperPid = Number((await waitFor(pidPath, 10_000)).trim())
  commandPid = Number((await waitFor(commandPidPath, 10_000)).trim())
  const timeoutMs = Number(process.env.DSH_BROWSER_E2E_INDEPENDENT_TIMEOUT_MS ?? 240_000)
  const code = Number((await waitFor(donePath, timeoutMs)).trim())
  if (!Number.isInteger(code)) throw new Error(`Invalid command exit code: ${code}`)
  commandPid = undefined
  process.stdout.write(await readOptional(stdoutPath))
  process.stderr.write(await readOptional(stderrPath))
  process.exitCode = code
} catch (error) {
  console.error(error?.stack ?? error)
  const stderr = await readOptional(stderrPath)
  if (stderr) process.stderr.write(stderr)
  process.exitCode = 1
} finally {
  killIfAlive(commandPid, 'SIGKILL')
  killIfAlive(helperPid, 'SIGKILL')
  if (!root.startsWith(`${tmpdir()}${sep}`)) throw new Error(`Refusing to remove unexpected temp path: ${root}`)
  await rm(root, { recursive: true, force: true })
}
