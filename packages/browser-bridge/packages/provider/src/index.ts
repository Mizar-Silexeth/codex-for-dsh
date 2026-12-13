import type { Context } from '@deepseek-ai/cordis'
import { BrowserUseProviderName } from '@deepseek-ai/dsh-browser-use/brand'
import { SessionResources } from '@deepseek-ai/dsh-experimental-browser-use-runtime'
import { PROVIDER_NAME } from 'dsh-browser-contracts'
import type {} from '@deepseek-ai/dsh-browser-use'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { Config as ProviderConfigSchema, resolveConfig, type Config as ProviderConfigInput } from './config.js'
import { HostConnection } from './host.js'
import { BrowserSession } from './session.js'
import { BrowserToolRuntime } from './tools.js'

/** Cordis identity for the native browser provider. */
export const name = PROVIDER_NAME

/** Diagnostic build identifier for runtime reload verification. */
export const BUILD_ID = '20261207-tabs-list-browserid'

/** Host services required before the provider can reserve browser use. */
export const inject = ['browserUse', 'agents', 'tools', 'systemPrompt']

/** Loader schema; the provider is disabled until explicitly enabled. */
export const Config = ProviderConfigSchema

/**
 * Mount the native browser provider.
 * Acquisition is lazy: no socket is opened until a Session invokes a browser tool.
 * @param ctx - Cordis context providing browser registration, Agents, tools, and prompt assembly.
 * @param input - profile-owned provider configuration.
 */
export function apply(ctx: Context, input: ProviderConfigInput): void {
  const config = resolveConfig(input)
  if (!config.enabled) return

  ctx.effect(function* () {
    // The slot is deliberately yielded first so it is released last.
    yield ctx.browserUse.register(BrowserUseProviderName(PROVIDER_NAME))

    const sessions = new WeakMap<object, BrowserSession>()
    const resources = new SessionResources<BrowserSession>(ctx, {
      label: PROVIDER_NAME,
      exclusive: false,
      async open(agent, signal) {
        signal.throwIfAborted()
        let session: BrowserSession | undefined
        const host = new HostConnection(config, {
          onDisconnect() { session?.handleDisconnect() },
          onNotification(method, data) { session?.handleNotification(method, data) },
        })
        try {
          session = new BrowserSession(agent, host, config)
          sessions.set(agent, session)
          signal.throwIfAborted()
          const owned = session
          return {
            value: owned,
            close() {
              sessions.delete(agent)
              return owned.close()
            },
          }
        } catch (error) {
          sessions.delete(agent)
          await host.close()
          throw error
        }
      },
    })

    const runtime = new BrowserToolRuntime(ctx, resources, config, agent => sessions.get(agent))
    // Child tools/listeners disappear first, then connections close, then the slot releases.
    yield () => resources.dispose()
    const child = ctx.plugin({
      name: `${PROVIDER_NAME}-tools`,
      inject: ['tools', 'systemPrompt'],
      apply(inner) { runtime.mount(inner) },
    })
    yield async () => {
      runtime.stop()
      await child.dispose()
    }
  }, `${PROVIDER_NAME}.runtime`)
}
