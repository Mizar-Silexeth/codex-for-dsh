#!/usr/bin/env node
/** Install the Browser Bridge bundle into an isolated DSH profile and run real Chromium E2E. */
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BRIDGE = fileURLToPath(new URL('../../', import.meta.url))
const bundleManifest = JSON.parse(await readFile(join(BRIDGE, 'bundle/package.json'), 'utf8'))
// Requires a DSH source checkout (apps/cli/src/bin.ts). Set DSH_ROOT; skip honestly without it.
const DSH_ROOT = process.env.DSH_ROOT ?? ''
const DSH_BIN = join(DSH_ROOT, 'apps/cli/src/bin.ts')
const dshRequire = createRequire(join(DSH_ROOT, 'package.json'))
const tsxLoader = dshRequire.resolve('tsx/esm')
const profileName = 'browser-bridge-e2e'
const temp = await mkdtemp(join(tmpdir(), 'dshbe-bundle-e2e-'))
const dshHome = join(temp, 'dsh-home')
const profileDir = join(dshHome, 'profiles', profileName)
const evidencePath = join(temp, 'provider-boot.json')
const providerPatchPath = join(temp, 'provider.yml')
const probePath = join(temp, 'probe.mjs')
const probePatchPath = join(temp, 'probe.yml')

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: options.timeout ?? 180_000,
    env: options.env ?? process.env,
    cwd: options.cwd,
    input: options.input,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error([
      `command failed (${result.status}): ${command} ${args.join(' ')}`,
      result.stdout?.trim(),
      result.stderr?.trim(),
    ].filter(Boolean).join('\n'))
  }
  return result
}

function dshEnvironment() {
  return {
    ...process.env,
    DSH_HOME: dshHome,
    npm_config_offline: 'true',
    PNPM_CONFIG_OFFLINE: 'true',
    COREPACK_ENABLE_NETWORK: '0',
  }
}

function runDsh(args, options = {}) {
  return run(process.execPath, ['--import', tsxLoader, DSH_BIN, ...args], {
    cwd: DSH_ROOT,
    env: dshEnvironment(),
    ...options,
  })
}

function startDsh(args) {
  const child = spawn(process.execPath, ['--import', tsxLoader, DSH_BIN, ...args], {
    cwd: DSH_ROOT,
    env: dshEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk.toString() })
  child.stderr.on('data', chunk => { stderr += chunk.toString() })
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal, stdout, stderr }))
  })
  return { child, exited, output: () => `${stdout}\n${stderr}`.trim() }
}

try {
  await writeFile(probePath, `import { writeFileSync } from 'node:fs'\nexport const inject = ['browserUse', 'tools']\nexport function apply(ctx, config) {\n  setTimeout(() => {\n    const evidence = {\n      providerName: ctx.browserUse.providerName,\n      tools: ctx.tools.schemas().filter(tool => tool.name.startsWith('browser_')).map(tool => tool.name).sort(),\n      services: {\n        agents: Boolean(ctx.get('agents')),\n        tools: Boolean(ctx.get('tools')),\n        systemPrompt: Boolean(ctx.get('systemPrompt')),\n        browserUse: Boolean(ctx.get('browserUse')),\n      },\n    }\n    writeFileSync(config.evidencePath, JSON.stringify(evidence, null, 2) + '\\n')\n    process.exit(0)\n  }, 750)\n}\n`, 'utf8')

  runDsh([
    '--profile', profileName,
    '--from-default-profile', 'sdk',
    '--dump-config',
  ])

  const installed = runDsh([
    'plugin', '--profile', profileName, 'add', '--offline', '--ignore-scripts', join(BRIDGE, 'bundle'),
  ])
  const profileManifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
  if (!profileManifest.dsh?.profile?.bundles?.includes('dsh-browser-bridge-bundle')) {
    throw new Error(`Installed profile did not select the bundle: ${JSON.stringify(profileManifest.dsh?.profile)}`)
  }

  const requireFromProfile = createRequire(join(profileDir, 'package.json'))
  const providerModule = requireFromProfile.resolve('dsh-browser-bridge-bundle')
  await realpath(providerModule)

  const runtimeDir = join(temp, 'runtime')
  await writeFile(providerPatchPath, [
    '- insert:',
    '    - id: browser-bridge-e2e-registry',
    "      name: '@deepseek-ai/dsh-browser-use'",
    '- id: browser-bridge-provider',
    "  name: 'dsh-browser-bridge-bundle'",
    '  config:',
    '    enabled: true',
    `    runtimeDir: ${JSON.stringify(runtimeDir)}`,
    '    heartbeatIntervalMs: 50',
    '    heartbeatTimeoutMs: 200',
    '    requestTimeoutMs: 15000',
    '    connectTimeoutMs: 10000',
    '    maxReconnectDelayMs: 500',
    '',
  ].join('\n'), 'utf8')
  await writeFile(probePatchPath, [
    '- insert:',
    '    - id: browser-bridge-e2e-probe',
    `      name: ${JSON.stringify(probePath)}`,
    '      config:',
    `        evidencePath: ${JSON.stringify(evidencePath)}`,
    '',
  ].join('\n'), 'utf8')

  const boot = startDsh([
    '--profile', profileName,
    '--patch', providerPatchPath,
    '--patch', probePatchPath,
  ])
  const bootTimer = setTimeout(() => boot.child.kill('SIGKILL'), 30_000)
  let booted
  try {
    booted = await boot.exited
  } finally {
    clearTimeout(bootTimer)
  }
  if (booted.code !== 0) {
    throw new Error(`isolated profile boot failed (${booted.code ?? booted.signal}): ${boot.output()}`)
  }
  const providerBoot = JSON.parse(await readFile(evidencePath, 'utf8'))
  if (providerBoot.providerName !== 'dsh-browser-extension') {
    throw new Error(`Provider slot was not registered: ${JSON.stringify(providerBoot)}`)
  }
  if (providerBoot.tools.length !== 10) {
    throw new Error(`Expected 10 browser tools, got ${providerBoot.tools.length}: ${JSON.stringify(providerBoot)}`)
  }

  const e2eModuleDir = join(temp, 'provider-module')
  await mkdir(e2eModuleDir, { recursive: true })
  await writeFile(join(e2eModuleDir, 'package.json'), '{"type":"module"}\n', 'utf8')
  await symlink(join(BRIDGE, 'packages/provider/node_modules'), join(e2eModuleDir, 'node_modules'), 'dir')
  const e2eProviderModule = join(e2eModuleDir, 'provider.js')
  await copyFile(providerModule, e2eProviderModule)

  const chromium = run(process.execPath, [
    join(BRIDGE, 'tests/e2e/independent-process.mjs'),
    join(BRIDGE, 'packages/provider/tests/real-chromium.e2e.mjs'),
  ], {
    cwd: join(BRIDGE, 'packages/provider'),
    timeout: 300_000,
    env: {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${tsxLoader}`.trim(),
      DSH_BROWSER_E2E_NO_HEARTBEAT_SHIM: '1',
      DSH_BROWSER_E2E_NATIVE_MANIFEST_MODE: 'local-only-trust',
      DSH_BROWSER_PROVIDER_MODULE: e2eProviderModule,
      DSH_ROOT,
    },
  })
  const chromiumResult = JSON.parse(chromium.stdout)
  if (chromiumResult.ok !== true || chromiumResult.result !== 'PASS') {
    throw new Error(`Chromium E2E did not pass: ${chromium.stdout}`)
  }
  if (chromiumResult.testOnlyRelaxations?.localOnlyTrust !== true) {
    throw new Error('Chromium E2E did not exercise local-only trust')
  }

  console.log(JSON.stringify({
    ok: true,
    result: 'PASS',
    bundle: {
      name: 'dsh-browser-bridge-bundle',
      version: bundleManifest.version,
      installSpec: profileManifest.dependencies?.['dsh-browser-bridge-bundle'] ?? 'file:./bundle',
      isolatedProfile: profileDir,
      selectedByProfile: true,
      defaultDisabled: true,
      registryProvidedByTestOverlay: true,
      providerModule,
      chromiumProviderModule: e2eProviderModule,
    },
    install: {
      offline: true,
      ignoreScripts: true,
      outputTail: `${installed.stdout}\n${installed.stderr}`.trim().split('\n').slice(-4),
    },
    providerBoot,
    bootOutputTail: `${booted.stdout}\n${booted.stderr}`.trim().split('\n').slice(-4),
    nativeManifest: {
      mode: 'local-only-ad-hoc',
      browsers: ['chrome', 'chromium'],
      productionAdmission: false,
    },
    chromiumE2E: chromiumResult,
    remainingProductionGates: [
      'Developer ID signed and notarized native host release bundle',
      'trusted release manifest with exact host path, SHA-256, and Team ID',
      'published Chromium extension identity and native messaging manifest',
      'explicit production provider enablement after native host installation',
    ],
  }, null, 2))
} finally {
  await rm(temp, { recursive: true, force: true })
}
