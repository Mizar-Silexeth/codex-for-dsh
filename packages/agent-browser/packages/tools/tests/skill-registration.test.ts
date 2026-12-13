import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerAgentBrowserSkill } from '../src/skill.js'

test('registers the canonical model-invocable Agent Browser skill', () => {
  let registered: Record<string, unknown> | undefined
  const ctx = {
    get(name: string) {
      if (name !== 'skills') return undefined
      return {
        register(skill: Record<string, unknown>) {
          registered = skill
          return () => {}
        },
      }
    },
    effect(effect: () => unknown) { return effect() },
  } as unknown as Parameters<typeof registerAgentBrowserSkill>[0]
  registerAgentBrowserSkill(ctx)
  assert.ok(registered)
  assert.equal(registered.name, 'agent-browser')
  assert.equal(registered.source, 'runtime')
  assert.deepEqual(registered.invocation, { modelInvocable: true, userInvocable: true })
  assert.ok(String(registered.description).length <= 500)
  assert.match(String(registered.content), /## Decision tree/u)
  assert.match(String(registered.content), /Temporary screenshots/u)
})

test('skill registration is safe when the skills service is absent', () => {
  const ctx = {
    get() { return undefined },
    effect() { throw new Error('effect should not run without skills') },
  } as unknown as Parameters<typeof registerAgentBrowserSkill>[0]
  assert.doesNotThrow(() => registerAgentBrowserSkill(ctx))
})
