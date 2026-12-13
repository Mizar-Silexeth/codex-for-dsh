import type { Context } from '@deepseek-ai/cordis'
import { Config as ConfigSchema, type Config as ConfigInput } from './config.js'
import { AgentBrowserError, AGENT_BROWSER_ERROR_CODES } from './errors.js'
import type { AgentBrowserService } from './host-contract.js'
import { AgentBrowserToolRuntime } from './runtime.js'
import { registerAgentBrowserSkill } from './skill.js'
import { parseHttpUrl } from './validation.js'

export const name = 'dsh-agent-browser-tools'
export const inject = ['agentBrowser', 'agents', 'tools', 'systemPrompt']
export const Config = ConfigSchema

export type {
  AgentBrowserActionResult,
  AgentBrowserAssetRef,
  AgentBrowserClickInput,
  AgentBrowserNode,
  AgentBrowserOpenInput,
  AgentBrowserPressInput,
  AgentBrowserScreenshot,
  AgentBrowserScreenshotInput,
  AgentBrowserScrollInput,
  AgentBrowserService,
  AgentBrowserSnapshot,
  AgentBrowserStatus,
  AgentBrowserTakeoverInput,
  AgentBrowserTakeoverReason,
  AgentBrowserTakeoverResult,
  AgentBrowserTypeInput,
  NavigationApproval,
} from './host-contract.js'

/** Mount the independent agent_browser_* tool namespace without touching browserUse. */
export function apply(ctx: Context, input: ConfigInput): void {
  const config = Config(input)
  for (const origin of config.blockedOrigins) {
    if (parseHttpUrl(origin).origin !== origin) {
      throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'blockedOrigins entries must be canonical HTTP(S) origins')
    }
  }
  if (!config.enabled) return

  registerAgentBrowserSkill(ctx)

  ctx.effect(function* () {
    const runtime = new AgentBrowserToolRuntime(ctx, config, () => ctx.get('agentBrowser' as never) as AgentBrowserService | undefined)
    const child = ctx.plugin({
      name: 'dsh-agent-browser-tools-runtime',
      inject: ['tools', 'systemPrompt', 'agents'],
      apply(inner) { runtime.mount(inner) },
    })
    yield async () => {
      runtime.stop()
      await child.dispose()
      await runtime.disposeAll()
    }
  }, 'dsh-agent-browser-tools')
}
