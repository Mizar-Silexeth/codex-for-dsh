import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolsService from '@deepseek-ai/dsh-tools'

const artifactModule = '../dist/index-final.js'
const Artifact = await import(artifactModule)

test('production Tools export contains AB-020 fixes', async () => {
  const source = await fs.readFile(new URL('../dist/index-final.js', import.meta.url), 'utf8')
  const rootPackage = JSON.parse(await fs.readFile(new URL('../../../package.json', import.meta.url), 'utf8')) as { version?: string; scripts?: Record<string, string> }
  // 版本口径与 host 侧 exported-artifact.test.mjs 同步改造（2026-12-13 B2）：
  // 字面量 '0.2.8' 每次 bump 必红（接手态 0.2.11 下这根就已经红），改判"形态 + 下限"。
  const MIN_VERSION = [0, 2, 17] // 0.2.17 = 跨拍稳定身份 + 启动取证 + origin 影子记账（与 host 侧同步）
  assert.match(rootPackage.version ?? '', /^\d+\.\d+\.\d+$/u, `root package.json version 必须是纯数字 semver，实得 ${rootPackage.version}`)
  const versionParts = (rootPackage.version as string).split('.').map(Number)
  const versionCmp = versionParts.reduce((acc, part, index) => acc !== 0 ? acc : part - MIN_VERSION[index], 0)
  // 判决读的是 MIN_VERSION，消息也必须读同一个来源：写死的版本串在每次 bump 后都会变成一句假话
  // （0.2.16 的这条就还写着 `0.2.14`）。
  assert.ok(versionCmp >= 0, `root version ${rootPackage.version} 低于本轮合入下限 ${MIN_VERSION.join('.')}`)
  assert.equal(rootPackage.scripts?.prepack, 'npm run build && npm run check')
  const hostSource = await fs.readFile(new URL('../../host/index-final.js', import.meta.url), 'utf8')
  assert.match(hostSource, /FIREWALL_UNAVAILABLE/u)
  assert.match(hostSource, /firewallMode/u)
  assert.match(hostSource, /acquireFirewallSlot/u)
  assert.match(hostSource, /preflightFirewallSlot/u)
  assert.match(source, /pendingApprovals/u)
  assert.match(source, /snapshotTurnId/u)
  assert.match(source, /revealAfterOpen/u)
  assert.match(source, /validateTakeoverResult/u)
  assert.match(source, /navigationPolicy/u)
  assert.match(source, /approvalLifetime/u)
  assert.match(source, /allowObservationDuringUserControl/u)
  assert.match(source, /agent-browser\/control/u)
  assert.match(source, /includeUrlDetails/u)
  assert.match(source, /persist/u)
  assert.doesNotMatch(source, /userRequestedUrl|allowUserRequestedNavigation/u)
  assert.equal(Artifact.name, 'dsh-agent-browser-tools')
  assert.deepEqual(Artifact.inject, ['agentBrowser', 'agents', 'tools', 'systemPrompt'])
  assert.equal(typeof Artifact.apply, 'function')
})

test('production Tools export preserves takeover audit after a malformed Host response', async t => {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  const agents = new Map<string, Agent>()
  ctx.provide('agents', { get: (id: string) => agents.get(id) } as never)
  ctx.provide('agentBrowser', {
    async requestUserTakeover() {
      return { ok: true, control: 'user', revision: 1, fence: 1, sessionId: 'leaked-status-field' }
    },
    async status() { return { sessionId: 'artifact-takeover', url: 'about:blank', title: '', ready: false, revision: 1, fence: 1, control: 'user' } },
    async disposeSession() {},
  } as never)
  const mounted = ctx.plugin(Artifact, {})
  await mounted
  t.after(async () => {
    await mounted.dispose()
    await ctx.fiber.dispose()
  })
  const fiber = ctx.plugin({ name: 'artifact-agent', apply() {} })
  await fiber
  const agent = { id: 'artifact-takeover', session: { id: 'artifact-takeover' }, ctx: fiber.ctx } as unknown as Agent
  agents.set(agent.id, agent)
  const result = await executeToolFixture(ctx, {
    agent,
    name: 'agent_browser_request_takeover',
    arguments: { reason: 'authentication' },
    callId: ToolCallId('artifact-takeover-call'),
    signal: new AbortController().signal,
  })
  assert.equal(result.isError, true)
  assert.equal(result.concludesTurn, undefined)
  const text = result.content.map(block => block.type === 'text' ? block.text : '').join('\n')
  assert.match(text, /control=user/u)
  assert.match(text, /no rollback/iu)
})
