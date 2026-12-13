import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mountLazySessionMcp } from '../lazy-mcp.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(HERE, 'fixtures', 'lazy-mcp-server.mjs')
const tools = [
  { name: 'visit', description: 'Visit the fixture page.', inputSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false } },
  { name: 'disconnect', description: 'Disconnect the fixture.', inputSchema: { type: 'object', properties: {} } },
]

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const events = root => existsSync(join(root, 'events.ndjson'))
  ? readFileSync(join(root, 'events.ndjson'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  : []

async function waitFor(predicate, timeoutMs = 5_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await sleep(20)
  }
  throw new Error('condition timed out')
}

function harness(root, { maxConcurrent = 4, idleTimeoutMs = 600_000, delayMs = 0 } = {}) {
  const agents = []
  const listeners = new Map()
  const providerCleanups = []
  const effectCleanups = []
  const ctx = {
    get(name) {
      if (name === 'workingDirectory') return { ensure: async () => root }
      return undefined
    },
    browserUse: {
      register() {
        const dispose = () => {}
        providerCleanups.push(dispose)
        return dispose
      },
    },
    agents: { list: () => agents },
    on(name, callback) {
      listeners.set(name, callback)
      return () => listeners.delete(name)
    },
    effect(factory) {
      if (factory.constructor.name === 'GeneratorFunction') {
        const iterator = factory()
        const disposers = []
        let step = iterator.next()
        while (!step.done) {
          disposers.push(step.value)
          step = iterator.next()
        }
        const dispose = async () => {
          for (const cleanup of disposers.reverse()) if (typeof cleanup === 'function') await cleanup()
        }
        effectCleanups.push(dispose)
        return dispose
      }
      const dispose = factory()
      effectCleanups.push(dispose)
      return dispose
    },
    logger: { warn() {}, error() {} },
  }

  function createAgent(id) {
    const definitions = new Map()
    const cleanups = []
    const agentCtx = {
      tools: {
        register(definition) {
          definitions.set(definition.name, definition)
          return () => definitions.delete(definition.name)
        },
      },
      effect(factory) {
        const dispose = factory()
        cleanups.push(dispose)
        return dispose
      },
      inject(_names, callback) {
        callback({ systemPrompt: { section() {}, getSectionOrder: () => 0 } })
      },
    }
    const agent = { id, ctx: agentCtx }
    agents.push(agent)
    listeners.get('agent/created')?.({ agent })
    return {
      agent,
      definitions,
      async dispose() {
        for (const cleanup of cleanups.reverse()) await cleanup?.()
      },
    }
  }

  return { ctx, createAgent, providerCleanups, effectCleanups }
}

async function mount(root, options = {}) {
  const h = harness(root, options)
  await mountLazySessionMcp(h.ctx, {
    name: 'fixture',
    command: process.execPath,
    args: [FIXTURE, root, String(options.delayMs ?? 0)],
    env: {},
    tools,
    maxConcurrent: options.maxConcurrent,
    idleTimeoutMs: options.idleTimeoutMs,
    startupTimeoutMs: 5_000,
    closeTimeoutMs: 5_000,
    toolCallTimeoutMs: 5_000,
  })
  return h
}

function execute(definition, agent, args) {
  return definition.execute(args, { agent, signal: new AbortController().signal })
}

test('registers tools without starting MCP, starts on first call, reuses, and reclaims on idle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-lazy-mcp-'))
  const h = await mount(root, { idleTimeoutMs: 150 })
  const a = h.createAgent('agent-a')
  assert.ok(a.definitions.has('mcp__fixture__visit'))
  assert.deepEqual(events(root), [])

  const first = await execute(a.definitions.get('mcp__fixture__visit'), a.agent, { label: 'one' })
  const second = await execute(a.definitions.get('mcp__fixture__visit'), a.agent, { label: 'two' })
  assert.equal(first.content[0].text, 'Visit 1: one')
  assert.equal(second.content[0].text, 'Visit 2: two')
  assert.equal(first.structuredContent.pid, second.structuredContent.pid)
  assert.equal(events(root).filter(event => event.event === 'initialize').length, 1)

  await waitFor(() => events(root).some(event => event.event === 'exit'))
  assert.equal(events(root).filter(event => event.event === 'initialize').length, 1)

  const third = await execute(a.definitions.get('mcp__fixture__visit'), a.agent, { label: 'three' })
  assert.equal(third.content[0].text, 'Visit 1: three')
  assert.notEqual(third.structuredContent.pid, first.structuredContent.pid)
  assert.equal(events(root).filter(event => event.event === 'initialize').length, 2)
  await a.dispose()
})

test('caps concurrent runtimes and queues the second Session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-lazy-mcp-cap-'))
  const h = await mount(root, { maxConcurrent: 1, delayMs: 250 })
  const a = h.createAgent('agent-a')
  const b = h.createAgent('agent-b')

  const first = execute(a.definitions.get('mcp__fixture__visit'), a.agent, { label: 'a' })
  await waitFor(() => events(root).some(event => event.event === 'initialize'))
  const second = execute(b.definitions.get('mcp__fixture__visit'), b.agent, { label: 'b' })
  await sleep(80)
  assert.equal(events(root).filter(event => event.event === 'initialize').length, 1)
  await Promise.all([first, second])
  assert.equal(events(root).filter(event => event.event === 'initialize').length, 2)
  await Promise.all([a.dispose(), b.dispose()])
})

test('agent disposal and provider unload close owned runtimes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-lazy-mcp-dispose-'))
  const h = await mount(root)
  const a = h.createAgent('agent-a')
  await execute(a.definitions.get('mcp__fixture__visit'), a.agent, { label: 'a' })
  await a.dispose()
  await waitFor(() => events(root).some(event => event.event === 'exit'))

  const b = h.createAgent('agent-b')
  await execute(b.definitions.get('mcp__fixture__visit'), b.agent, { label: 'b' })
  for (const cleanup of h.effectCleanups) await cleanup()
  await waitFor(() => events(root).filter(event => event.event === 'exit').length >= 2)
})
