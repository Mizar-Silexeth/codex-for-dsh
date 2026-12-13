/** Lazy, per-Session MCP runtime with idle reclamation and a global concurrency cap. */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000
const DEFAULT_MAX_CONCURRENT = 4
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000

function positiveInteger(value, fallback, label) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive safe integer`)
  return value
}

function abortReason(signal) {
  return signal?.reason instanceof Error ? signal.reason : new Error('operation aborted')
}

async function withDeadline(promise, timeoutMs, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Mount MCP tools whose server process starts only on the first tool call.
 *
 * The provider registers static tool definitions immediately, so the model can
 * discover browser tools without a per-Session child process. Each live Agent
 * owns at most one runtime; idle runtimes close and release their global slot.
 */
export async function mountLazySessionMcp(ctx, options) {
  if (!options || typeof options.name !== 'string' || options.name === '') throw new Error('lazy MCP requires a server name')
  if (!Array.isArray(options.tools) || options.tools.length === 0) throw new Error('lazy MCP requires a static tool catalog')
  const idleTimeoutMs = positiveInteger(options.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS, 'idleTimeoutMs')
  const maxConcurrent = positiveInteger(options.maxConcurrent, DEFAULT_MAX_CONCURRENT, 'maxConcurrent')
  const startupTimeoutMs = positiveInteger(options.startupTimeoutMs, DEFAULT_STARTUP_TIMEOUT_MS, 'startupTimeoutMs')
  const closeTimeoutMs = positiveInteger(options.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS, 'closeTimeoutMs')
  const toolCallTimeoutMs = positiveInteger(options.toolCallTimeoutMs, 60_000, 'toolCallTimeoutMs')

  const dshRequire = createRequire(join(process.env.DSH_INSTALL_DIR ?? process.cwd(), 'package.json'))
  const mcpClientEntry = dshRequire.resolve('@deepseek-ai/dsh-mcp-client')
  const mcpRequire = createRequire(mcpClientEntry)
  const [{ Client }, { StdioClientTransport }, { scrubbedParentEnv }, { createMcpToolDefinition }] = await Promise.all([
    import(pathToFileURL(mcpRequire.resolve('@modelcontextprotocol/client')).href),
    import(pathToFileURL(mcpRequire.resolve('@modelcontextprotocol/client/stdio')).href),
    import(pathToFileURL(mcpRequire.resolve('@deepseek-ai/dsh-subprocess')).href),
    import(pathToFileURL(mcpClientEntry).href),
  ])

  const workingDirectory = ctx.get('workingDirectory')
  if (workingDirectory === undefined) throw new Error(`${options.name}: lazy MCP requires a working-directory provider`)
  if (ctx.browserUse === undefined) throw new Error(`${options.name}: lazy MCP requires browser-use`)

  const states = new Map()
  const runtimes = new Set()
  const waiters = []
  let activeRuntimes = 0
  let stopping = false

  function releaseSlot() {
    activeRuntimes = Math.max(0, activeRuntimes - 1)
    while (activeRuntimes < maxConcurrent && waiters.length > 0) {
      const waiter = waiters.shift()
      activeRuntimes += 1
      waiter.resolve()
    }
  }

  function oldestIdleRuntime() {
    return [...runtimes]
      .filter(item => !item.runtime.closing && item.runtime.activeCalls === 0)
      .sort((a, b) => a.runtime.lastUsedAt - b.runtime.lastUsedAt)[0]
  }

  function makeRoomForWaiters() {
    if (waiters.length === 0 || activeRuntimes < maxConcurrent) return
    const victim = oldestIdleRuntime()
    if (victim !== undefined) void closeRuntime(victim.state, victim.runtime)
  }

  async function acquireSlot(signal) {
    if (signal?.aborted) throw abortReason(signal)
    if (activeRuntimes < maxConcurrent) {
      activeRuntimes += 1
      let released = false
      return () => {
        if (released) return
        released = true
        releaseSlot()
      }
    }

    const victim = oldestIdleRuntime()
    if (victim !== undefined) {
      await closeRuntime(victim.state, victim.runtime)
      return acquireSlot(signal)
    }

    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject }
      const onAbort = () => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
        reject(abortReason(signal))
      }
      waiters.push(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
      waiter.resolve = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      waiter.reject = (error) => {
        signal?.removeEventListener('abort', onAbort)
        reject(error)
      }
    })
    let released = false
    return () => {
      if (released) return
      released = true
      releaseSlot()
    }
  }

  function touchRuntime(state, runtime) {
    if (runtime.closing || state.disposed) return
    runtime.lastUsedAt = Date.now()
    if (runtime.idleTimer !== undefined) clearTimeout(runtime.idleTimer)
    runtime.idleTimer = setTimeout(() => {
      runtime.idleTimer = undefined
      if (runtime.activeCalls === 0) void closeRuntime(state, runtime)
    }, idleTimeoutMs)
    runtime.idleTimer.unref?.()
  }

  function closeRuntime(state, runtime) {
    if (runtime.closing) return runtime.closing
    runtime.closing = (async () => {
      if (runtime.idleTimer !== undefined) clearTimeout(runtime.idleTimer)
      runtime.idleTimer = undefined
      runtime.abort.abort(new Error(`${options.name}: browser runtime closed`))
      try {
        await withDeadline(runtime.client.close(), closeTimeoutMs, `${options.name}: client close`)
      } catch (error) {
        ctx.logger.warn(`${options.name}: client close failed: ${String(error)}`)
      }
      try {
        await withDeadline(runtime.transport.close(), closeTimeoutMs, `${options.name}: transport close`)
      } catch (error) {
        ctx.logger.warn(`${options.name}: transport close failed: ${String(error)}`)
      }
      runtime.release()
      runtimes.delete(runtime)
      if (state.runtime === runtime) state.runtime = undefined
    })()
    return runtime.closing
  }

  async function ensureRuntime(state, signal) {
    if (state.disposed) throw new Error(`${options.name}: Session is disposed`)
    if (state.runtime && !state.runtime.closing) {
      touchRuntime(state, state.runtime)
      return state.runtime
    }
    if (state.starting) return state.starting

    state.starting = (async () => {
      const release = await acquireSlot(signal)
      let released = false
      const releaseOnce = () => {
        if (released) return
        released = true
        release()
      }
      let client
      let transport
      try {
        signal.throwIfAborted()
        const cwd = await workingDirectory.ensure(state.agent, signal)
        transport = new StdioClientTransport({
          command: options.command,
          args: options.args,
          env: { ...scrubbedParentEnv(), ...options.env },
          cwd,
        })
        client = new Client(
          { name: 'dsh-lazy-browser', version: '0.0.1' },
          { capabilities: {}, versionNegotiation: { mode: 'auto' } },
        )
        await withDeadline(client.connect(transport, { signal }), startupTimeoutMs, `${options.name}: connect`)
        const listed = await withDeadline(
          client.listTools(undefined, { cacheMode: 'refresh', signal }),
          startupTimeoutMs,
          `${options.name}: tools/list`,
        )
        const runtime = {
          client,
          transport,
          tools: new Map(listed.tools.map(tool => [tool.name, tool])),
          instructions: client.getInstructions() ?? '',
          abort: new AbortController(),
          activeCalls: 0,
          lastUsedAt: Date.now(),
          idleTimer: undefined,
          closing: undefined,
          release: releaseOnce,
        }
        state.runtime = runtime
        runtimes.add({ state, runtime })
        if (state.disposed) {
          await closeRuntime(state, runtime)
          throw new Error(`${options.name}: Session disposed during startup`)
        }
        touchRuntime(state, runtime)
        return runtime
      } catch (error) {
        if (client !== undefined) await client.close().catch(() => {})
        else if (transport !== undefined) await transport.close().catch(() => {})
        releaseOnce()
        throw error
      }
    })().finally(() => {
      state.starting = undefined
    })
    return state.starting
  }

  async function disposeState(state) {
    if (state.disposed) return
    state.disposed = true
    states.delete(state.agent)
    for (const dispose of state.disposers.values()) {
      try { dispose() } catch (error) { ctx.logger.warn(`${options.name}: tool unregister failed: ${String(error)}`) }
    }
    state.disposers.clear()
    if (state.runtime) await closeRuntime(state, state.runtime)
    if (state.starting) await state.starting.catch(() => {})
    if (state.runtime) await closeRuntime(state, state.runtime)
  }

  function attachAgent(agent) {
    if (stopping || states.has(agent)) return
    const state = { agent, disposers: new Map(), runtime: undefined, starting: undefined, disposed: false }
    states.set(agent, state)

    for (const tool of options.tools) {
      const publicName = `mcp__${options.name}__${tool.name}`
      const definition = createMcpToolDefinition(agent.ctx, {
        name: publicName,
        rawName: tool.name,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema,
        call: async (args, exec) => {
          if (exec.agent !== agent) throw new Error(`${options.name}: browser tool belongs to another Session`)
          const runtime = await ensureRuntime(state, exec.signal)
          const upstream = runtime.tools.get(tool.name)
          if (upstream === undefined) throw new Error(`${options.name}: server did not advertise tool "${tool.name}"`)
          runtime.activeCalls += 1
          try {
            return await runtime.client.callTool(
              { name: tool.name, arguments: args },
              {
                signal: AbortSignal.any([exec.signal, runtime.abort.signal]),
                timeout: toolCallTimeoutMs,
                toolDefinition: upstream,
              },
            )
          } finally {
            runtime.activeCalls -= 1
            touchRuntime(state, runtime)
            makeRoomForWaiters()
          }
        },
      })
      state.disposers.set(publicName, agent.ctx.tools.register(definition))
    }

    agent.ctx.effect(() => async () => {
      await disposeState(state)
    }, `${options.name}.lazy-activation`)

    if (typeof agent.ctx.inject === 'function') {
      agent.ctx.inject(['systemPrompt'], (inner) => {
        inner.systemPrompt.section({
          name: `mcp:${options.name}`,
          order: inner.systemPrompt.getSectionOrder('MCP_SERVERS'),
          interpolate: false,
          text: () => states.get(agent)?.runtime?.instructions ?? '',
        })
      })
    }
  }

  ctx.effect(function* () {
    yield ctx.browserUse.register(options.name)
    const offCreated = ctx.on('agent/created', ({ agent }) => { attachAgent(agent) })
    yield () => offCreated()
    yield async () => {
      stopping = true
      await Promise.allSettled([...states.values()].map(disposeState))
      states.clear()
    }
  }, `${options.name}.lazy-sessions`)

  for (const agent of ctx.agents.list()) attachAgent(agent)
}
