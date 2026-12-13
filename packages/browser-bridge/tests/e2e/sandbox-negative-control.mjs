#!/usr/bin/env node
/** Real Chromium controls for the no --no-sandbox acceptance gate. */
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const BRIDGE = fileURLToPath(new URL('../../', import.meta.url))
const DSH_ROOT = process.env.DSH_ROOT ?? ''
const guardUrl = pathToFileURL(join(BRIDGE, 'tests/e2e/sandbox-guard.mjs')).href
const temp = await mkdtemp(join(tmpdir(), 'dshbe-sandbox-control-'))
const probePath = join(temp, 'probe.mjs')
const probeSource = String.raw`
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { assertSandboxedCommandLine } from ${JSON.stringify(guardUrl)}
const require = createRequire(${JSON.stringify(process.env.PLAYWRIGHT_REQUIRE_FROM ?? import.meta.url)})
const { chromium } = require('playwright')
const mode = process.env.PROBE_MODE
const root = await mkdtemp(join(tmpdir(), 'dshbe-sandbox-probe-'))
let context
try {
  context = await chromium.launchPersistentContext(join(root, 'profile'), {
    headless: true,
    channel: 'chromium',
    chromiumSandbox: mode === 'sandboxed',
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--enable-automation'],
  })
  const page = await context.newPage()
  await page.goto('data:text/html,<title>sandbox-control</title>')
  const cdp = await context.newCDPSession(page)
  const { arguments: commandLine } = await cdp.send('Browser.getBrowserCommandLine')
  let guard
  try { guard = { rejected: false, ...assertSandboxedCommandLine(commandLine) } }
  catch (error) { guard = { rejected: true, message: error.message } }
  console.log(JSON.stringify({ ok: true, mode, commandLine, guard, version: context.browser()?.version() }))
} catch (error) {
  console.error(error?.stack ?? error)
  process.exitCode = 1
} finally {
  await Promise.race([context?.close().catch(() => {}), delay(2_000)])
  await rm(root, { recursive: true, force: true })
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref()
}
`

function run(args, env = {}) {
  return spawnSync(process.execPath, args, {
    cwd: BRIDGE,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, ...env },
  })
}

try {
  await writeFile(probePath, probeSource, 'utf8')

  const directSandboxed = run(['--input-type=module', '-e', probeSource], {
    DEBUG: 'pw:browser',
    PROBE_MODE: 'sandboxed',
  })
  const directSandboxedOutput = `${directSandboxed.stdout ?? ''}\n${directSandboxed.stderr ?? ''}`
  if (directSandboxed.status === 0 || !/sandbox initialization failed: Operation not permitted/u.test(directSandboxedOutput)) {
    throw new Error(`direct sandboxed control failed for the wrong reason (status=${directSandboxed.status}):\n${directSandboxedOutput}`)
  }

  const independentSandboxed = run([join(BRIDGE, 'tests/e2e/independent-process.mjs'), probePath], {
    PROBE_MODE: 'sandboxed',
  })
  const independentSandboxedOutput = `${independentSandboxed.stdout ?? ''}\n${independentSandboxed.stderr ?? ''}`
  if (independentSandboxed.status !== 0) {
    throw new Error(`independent sandboxed control failed (status=${independentSandboxed.status}):\n${independentSandboxedOutput}`)
  }
  const independentJson = JSON.parse(independentSandboxed.stdout.trim().split('\n').at(-1))
  if (independentJson.guard?.rejected !== false || independentJson.guard?.noSandbox !== false) {
    throw new Error(`independent sandboxed control did not prove a clean command line: ${independentSandboxed.stdout}`)
  }

  const unsandboxed = run(['--input-type=module', '-e', probeSource], {
    PROBE_MODE: 'unsandboxed',
  })
  const unsandboxedOutput = `${unsandboxed.stdout ?? ''}\n${unsandboxed.stderr ?? ''}`
  if (unsandboxed.status !== 0) throw new Error(`unsandboxed control failed to launch: ${unsandboxedOutput}`)
  const unsandboxedJson = JSON.parse(unsandboxed.stdout.trim().split('\n').at(-1))
  if (!unsandboxedJson.commandLine.includes('--no-sandbox') || unsandboxedJson.guard?.rejected !== true) {
    throw new Error(`unsandboxed control was not detected: ${unsandboxed.stdout}`)
  }

  console.log(JSON.stringify({
    ok: true,
    result: 'PASS',
    controls: {
      directSandboxed: {
        expected: 'fail with sandbox initialization failed',
        observedExit: directSandboxed.status,
        observedSignal: directSandboxed.signal,
        sandboxInitializationFailed: true,
      },
      independentSandboxed: {
        expected: 'pass with Chromium sandbox enabled',
        observedExit: independentSandboxed.status,
        version: independentJson.version,
        noSandboxFlag: false,
        guardRejected: false,
      },
      unsandboxed: {
        expected: 'launch but be rejected by the sandbox guard',
        observedExit: unsandboxed.status,
        noSandboxFlag: true,
        guardRejected: true,
      },
    },
  }, null, 2))
} finally {
  if (!temp.startsWith(`${tmpdir()}/`)) throw new Error(`Refusing to remove unexpected temp path: ${temp}`)
  await rm(temp, { recursive: true, force: true })
}
