import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { connectCodexCua } from '../codex-cua-facade.js'
import { installCuaHelper } from './fixtures/install-cua-helper.mjs'

// Host-present suite. It needs the DSH host's own dependency tree (agent-loop testkit,
// attachment/subprocess locals), which only exists inside a DSH install or source checkout.
// Set DSH_INSTALL_DIR to that install; without it the suite skips instead of pretending to pass.
const installDirectory = process.env.DSH_INSTALL_DIR ?? ''
const DSH_ROOT = installDirectory.endsWith('/apps/cli') ? resolve(installDirectory, '../..') : installDirectory
const cliManifest = join(DSH_ROOT, 'apps', 'cli', 'package.json')
const hostPresent = isAbsolute(installDirectory) && existsSync(cliManifest)
const skipReason = hostPresent
  ? false
  : installDirectory === ''
    ? 'requires a DSH install: set DSH_INSTALL_DIR to a DSH install or source checkout'
    : `requires a DSH install: no apps/cli/package.json under DSH_INSTALL_DIR=${installDirectory}`

let Context, Loader, mountAgentLoopTestDependencies, mountAgentLoopTestHarness
let executeToolFixture, ToolCallId, SessionId, ComputerUseRegistry, SubprocessLocal
let LocalAttachmentStore, LlmAdapter, cuaProvider, VisionFixture
if (hostPresent) {
  const requireCli = createRequire(cliManifest)
  const load = specifier => import(pathToFileURL(requireCli.resolve(specifier)).href)
  const local = path => import(pathToFileURL(path).href)
  ;[
    { Context },
    { default: Loader },
    { mountAgentLoopTestDependencies, mountAgentLoopTestHarness },
    { executeToolFixture },
    { ToolCallId },
    { SessionId },
    { default: ComputerUseRegistry },
    { default: SubprocessLocal },
    { LocalAttachmentStore },
    { LlmAdapter },
  ] = await Promise.all([
    load('@deepseek-ai/cordis'),
    load('@deepseek-ai/cordis-plugin-loader'),
    load('@deepseek-ai/dsh-agent-loop-testkit'),
    load('@deepseek-ai/dsh-tool-testkit'),
    load('@deepseek-ai/dsh-llm'),
    load('@deepseek-ai/dsh-session'),
    load('@deepseek-ai/dsh-computer-use'),
    load('@deepseek-ai/dsh-subprocess-local'),
    load('@deepseek-ai/dsh-attachment-local'),
    load('@deepseek-ai/dsh-llm'),
  ])
  cuaProvider = await local(fileURLToPath(new URL('../cua-provider.js', import.meta.url)))
  VisionFixture = class VisionFixture extends LlmAdapter {
    resolveModel(provider, model) {
      return Promise.resolve({ provider, id: model, name: model, inputModalities: ['text', 'image'] })
    }
    async *stream() { throw new Error('The integration fixture never calls a model') }
  }
}

test('facade drives the real DSH CUA tool, managed helper channel, AX diff, screenshot, and usage', {
  skip: skipReason,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-cu-facade-integration-'))
  const helperPath = await installCuaHelper(root)
  process.env.DSH_INSTALL_DIR = DSH_ROOT
  process.env.CUA_FIXTURE_EVENT_LOG = join(root, 'helper-events.ndjson')

  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(root).href + '/'
  let agent
  t.after(async () => {
    try { await agent?.dispose?.() }
    finally {
      try { await ctx.fiber.dispose() }
      finally { await rm(root, { recursive: true, force: true }) }
    }
  })

  await ctx.plugin(Loader)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(LocalAttachmentStore, { dshHome: join(root, 'home') })
  await ctx.plugin(ComputerUseRegistry)
  await ctx.plugin(SubprocessLocal, [])
  // The synthetic fixture cannot rely on LaunchServices registering an unsigned
  // temp app. Execute the same helper argv directly while keeping the provider's
  // managed-channel, handshake, and cleanup logic under test.
  const subprocess = ctx.get('subprocess')
  const originalSpawn = subprocess.spawn.bind(subprocess)
  subprocess.spawn = options => {
    if (options.argv[0] !== '/usr/bin/open') return originalSpawn(options)
    const appPath = options.argv[options.argv.indexOf('-a') + 1]
    const argsIndex = options.argv.indexOf('--args') + 1
    return originalSpawn({
      ...options,
      argv: [join(appPath, 'Contents', 'MacOS', 'cua-helper.mjs'), ...options.argv.slice(argsIndex)],
    })
  }
  ctx.llm.registerAdapter(['facade-fixture'], new VisionFixture())
  await ctx.plugin(cuaProvider, {
    agentPreset: false,
    requireSystemPointerApproval: true,
    connectTimeoutMs: 5_000,
    helperPath,
    helperSearchRoot: root,
    allowedApps: [{ id: 'a'.repeat(64), name: 'Fixture', executablePath: '/fixture/app' }],
  })

  const harness = await mountAgentLoopTestHarness(ctx)
  agent = await harness.create(SessionId('codex-cua-facade-integration'), {
    provider: 'facade-fixture', model: 'vision-fixture',
  }, { cwd: root })
  const deadline = Date.now() + 5_000
  while (!ctx.tools.get('cua', agent) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.ok(ctx.tools.get('cua', agent), 'the real DSH CUA tool must be registered')

  let sequence = 0
  const signal = new AbortController().signal
  const binding = async operation => {
    const result = await executeToolFixture(ctx, {
      agent,
      name: 'cua',
      arguments: operation,
      callId: ToolCallId(`facade-integration-${++sequence}`),
      signal,
    })
    if (result.isError) {
      const events = await readFile(process.env.CUA_FIXTURE_EVENT_LOG, 'utf8').catch(() => '')
      throw new Error(`${result.error?.message ?? JSON.stringify(result.content)}${events ? `\nFixture events:\n${events}` : ''}`)
    }
    return result.value
  }
  const cua = connectCodexCua(() => binding)

  const first = await cua.getAppState('Fixture', { windowId: 7 })
  assert.equal(first.app.appHandle, 'fixture-app')
  assert.match(first.state.tree, /AXTextField value=""/)
  assert.equal(first.screenshot.mimeType, 'image/png')
  assert.ok(first.screenshot.encodedBytes > 0)
  assert.equal(first.revision.revision, 1)
  assert.equal(first.revision.diff.kind, 'baseline')
  assert.equal(first.usage.local.frequency, 1)
  assert.equal(first.usage.system.status, 'UNVER')

  const unchanged = await cua.getAppState('Fixture', { windowId: 7, screenshot: false })
  assert.equal(unchanged.revision.revision, 1)
  assert.equal(unchanged.revision.changed, false)

  const key = await binding({ method: 'pressKey', params: { appHandle: first.app.appHandle, key: 'F8' } })
  assert.equal(key.dispatched, true)
  const changed = await cua.getAppState('Fixture', { windowId: 7, screenshot: false })
  assert.equal(changed.revision.revision, 2)
  assert.equal(changed.revision.changed, true)
  assert.ok(changed.revision.diff.changed.some(change => change.after.includes('value="hello"')))
  assert.equal(changed.usage.local.frequency, 3)

  const [running] = await cua.listApps()
  assert.equal(running.displayName, 'Fixture')
  assert.equal(running.usage.local.frequency, 3)
  assert.equal(running.usage.system.status, 'UNVER')

  await assert.rejects(cua.getAppState('Missing', { windowId: 7 }), /Select the running Fixture application/)
  assert.equal(cua.getAppUsage('Missing').local, null)
})
