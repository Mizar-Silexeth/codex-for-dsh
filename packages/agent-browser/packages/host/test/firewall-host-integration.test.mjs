import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AgentBrowserHost } from '../src/service.js'
import { ERROR_CODES } from '../src/errors.js'

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-host-'))
  const agent = { id: options.agentId ?? 'firewall-host-session' }
  const events = []
  const browser = {
    launch: { ready: { chromiumPid: 424242, helperPid: 424241 } },
    firewallActive: false,
    async start() { events.push('browser:start') },
    async close() { events.push('browser:close') },
  }
  const host = new AgentBrowserHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: {
      assetRootDir: path.join(root, 'assets'),
      browserProcessScope: 'session',
      egressProxy: true,
      firewallMode: options.firewallMode ?? 'required',
      ...(options.firewallManifest ? { firewallManifest: options.firewallManifest } : {}),
    },
    logger: { warn: (...args) => events.push(['warn', ...args]) },
  })
  await host.init()
  t.after(async () => {
    await host.dispose().catch(() => {})
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  })
  const slot = options.slot ?? { id: 'ab-00', gid: 42000, proxyPort: 43120, launcher: '/usr/local/libexec/dsh-agent-browser/slots/ab-00/chromium-launcher' }
  const calls = { acquire: 0, preflight: 0, release: 0, verify: 0, createBrowser: [] }
  host.acquireFirewallSlot = async () => {
    calls.acquire += 1
    events.push('firewall:acquire')
    if (options.acquireError) throw options.acquireError
    return slot
  }
  host.preflightFirewallSlot = async value => {
    calls.preflight += 1
    events.push('firewall:preflight')
    assert.equal(value, slot)
    if (options.preflightError) throw options.preflightError
  }
  host.releaseFirewallSlot = async () => {
    calls.release += 1
    events.push('firewall:release')
    return true
  }
  host.verifyFirewallSlot = async () => {
    calls.verify += 1
    events.push('firewall:verify')
    if (options.verifyError) throw options.verifyError
    browser.firewallActive = true
    browser.firewallPolicy = 'enforced'
    browser.firewallSlot = slot
  }
  host.createBrowser = (createAgent, createOptions) => {
    calls.createBrowser.push(createOptions)
    events.push('browser:create')
    return browser
  }
  host.runFirewallTool = async (tool, args) => {
    if (tool === 'gidcheck' && args.includes('--root-pid')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          root_pid: 424242,
          expected_gid: slot.gid,
          processes: [{ pid: 424242, gid: slot.gid, rgid: slot.gid, svgid: slot.gid }],
        }),
      }
    }
    if (tool === 'gidcheck') {
      return { stdout: JSON.stringify({ ok: true, expected_gid: slot.gid, processes: [], unverifiable_pids: 0 }) }
    }
    return { stdout: '{}' }
  }
  return { host, agent, browser, slot, calls, events }
}

test('required firewall rejects shared Chromium during construction', () => {
  assert.throws(() => new AgentBrowserHost({
    agents: new Map(),
    config: { firewallMode: 'required', browserProcessScope: 'shared' },
  }), { code: ERROR_CODES.INVALID_ARGUMENT })
})

test('required firewall rejects an injected browser during construction', () => {
  assert.throws(() => new AgentBrowserHost({
    agents: new Map(),
    config: { firewallMode: 'required', browserProcessScope: 'session' },
    browser: { async close() {} },
  }), { code: ERROR_CODES.INVALID_ARGUMENT })
})

test('required firewall revalidates mutable configuration during init', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-init-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const host = new AgentBrowserHost({
    agents: new Map(),
    config: { assetRootDir: path.join(root, 'assets'), firewallMode: 'required', browserProcessScope: 'session', egressProxy: false },
  })
  host.config.browserProcessScope = 'shared'
  await assert.rejects(host.init(), { code: ERROR_CODES.INVALID_ARGUMENT })
  await host.dispose()
})

test('required firewall failure happens before proxy or browser startup and releases nothing silently', async t => {
  const { host, agent, browser, calls } = await fixture(t, {
    acquireError: Object.assign(new Error('manifest missing'), { code: ERROR_CODES.FIREWALL_UNAVAILABLE }),
  })
  await assert.rejects(host.ensureSessionBrowser(agent), { code: ERROR_CODES.FIREWALL_UNAVAILABLE })
  assert.equal(calls.acquire, 1)
  assert.equal(calls.createBrowser.length, 0)
  assert.equal(calls.verify, 0)
  assert.equal(browser.firewallActive, false)
})

test('required firewall preflights the allocator and PF slot before proxy or browser startup', async t => {
  const { host, agent, browser, slot, calls, events } = await fixture(t)
  const result = await host.ensureSessionBrowser(agent)
  assert.equal(result, browser)
  assert.equal(calls.acquire, 1)
  assert.equal(calls.preflight, 1)
  assert.equal(calls.createBrowser.length, 1)
  assert.equal(calls.createBrowser[0].firewallSlot, slot)
  assert.equal(calls.createBrowser[0].proxyServer, `127.0.0.1:${slot.proxyPort}`)
  assert.equal(calls.verify, 1)
  assert.ok(events.indexOf('firewall:preflight') < events.indexOf('browser:create'))
  assert.equal(browser.firewallActive, true)
  assert.equal(browser.firewallPolicy, 'enforced')
  assert.equal(host.egressProxies.size, 1)
  const proxy = [...host.egressProxies][0]
  assert.equal(proxy.port, slot.proxyPort)
})

test('required firewall preflight failure releases the slot before proxy or browser startup', async t => {
  const { host, agent, browser, calls, events } = await fixture(t, {
    preflightError: Object.assign(new Error('pf slot unavailable'), { code: ERROR_CODES.FIREWALL_UNAVAILABLE }),
  })
  await assert.rejects(host.ensureSessionBrowser(agent), { code: ERROR_CODES.FIREWALL_UNAVAILABLE })
  assert.equal(calls.acquire, 1)
  assert.equal(calls.preflight, 1)
  assert.equal(calls.release, 1)
  assert.equal(calls.createBrowser.length, 0)
  assert.equal(calls.verify, 0)
  assert.deepEqual(events, ['firewall:acquire', 'firewall:preflight', 'firewall:release'])
  assert.equal(browser.firewallActive, false)
  assert.equal(host.egressProxies.size, 0)
  assert.equal(host.sessionBrowsers.size, 0)
})

test('best-effort preflight failure releases the slot and continues UNVER without a launcher', async t => {
  const { host, agent, browser, calls } = await fixture(t, {
    firewallMode: 'best-effort',
    preflightError: new Error('fwctl unavailable'),
  })
  const result = await host.ensureSessionBrowser(agent)
  assert.equal(result, browser)
  assert.equal(calls.acquire, 1)
  assert.equal(calls.preflight, 1)
  assert.equal(calls.release, 1)
  assert.equal(calls.verify, 0)
  assert.equal(calls.createBrowser.length, 1)
  assert.equal(calls.createBrowser[0].firewallSlot, undefined)
  assert.equal(browser.firewallSlot, undefined)
  assert.equal(browser.firewallActive, false)
  assert.equal(browser.firewallPolicy, 'UNVER')
  assert.equal(host.egressProxies.size, 1)
})

test('required firewall verification failure closes browser and proxy and releases the slot', async t => {
  const { host, agent, browser, calls, events } = await fixture(t, {
    verifyError: Object.assign(new Error('gid mismatch'), { code: ERROR_CODES.FIREWALL_UNAVAILABLE }),
  })
  await assert.rejects(host.ensureSessionBrowser(agent), { code: ERROR_CODES.FIREWALL_UNAVAILABLE })
  assert.equal(calls.release, 1)
  assert.equal(calls.verify, 1)
  assert.equal(events.includes('browser:close'), true)
  assert.equal(host.egressProxies.size, 0)
  assert.equal(host.sessionBrowsers.size, 0)
})

test('off mode never acquires or verifies a firewall slot', async t => {
  const { host, agent, browser, calls } = await fixture(t, { firewallMode: 'off' })
  await host.ensureSessionBrowser(agent)
  assert.equal(calls.acquire, 0)
  assert.equal(calls.verify, 0)
  assert.equal(browser.firewallActive, false)
  assert.equal(calls.createBrowser[0].firewallSlot, undefined)
})

test('best-effort mode keeps the acquired slot reserved while an unverified browser is running', async t => {
  const { host, agent, browser, slot, calls } = await fixture(t, {
    firewallMode: 'best-effort',
    verifyError: new Error('fwctl unavailable'),
  })
  const result = await host.ensureSessionBrowser(agent)
  assert.equal(result, browser)
  assert.equal(calls.acquire, 1)
  assert.equal(calls.verify, 1)
  assert.equal(calls.release, 0)
  assert.equal(browser.firewallSlot, slot)
  assert.equal(browser.firewallActive, false)
  assert.equal(browser.firewallPolicy, 'UNVER')
  await host.dispose()
  assert.equal(calls.release, 1)
})

test('required mode fails closed when the fixed installer manifest is absent', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-missing-'))
  const agent = { id: 'firewall-missing-session' }
  const host = new AgentBrowserHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: {
      assetRootDir: path.join(root, 'assets'),
      browserProcessScope: 'session',
      egressProxy: true,
      firewallMode: 'required',
    },
    logger: { warn() {} },
  })
  await host.init()
  t.after(async () => {
    await host.dispose().catch(() => {})
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  })
  await assert.rejects(host.ensureSessionBrowser(agent), { code: ERROR_CODES.FIREWALL_UNAVAILABLE })
  assert.equal(host.egressProxies.size, 0)
  assert.equal(host.sessionBrowsers.size, 0)
})

test('releaseBrowserFirewall keeps the slot reserved when residual gid processes remain', async () => {
  const host = new AgentBrowserHost({ agents: new Map(), config: { firewallMode: 'required' } })
  const slot = { id: 'ab-00', gid: 42000 }
  const browser = { firewallSlot: slot, firewallActive: true }
  let released = 0
  host.runFirewallTool = async () => { throw new Error('gidcheck exit 67') }
  host.releaseFirewallSlot = async () => { released += 1 }
  assert.equal(await host.releaseBrowserFirewall(browser), false)
  assert.equal(released, 0)
  assert.equal(browser.firewallSlot, slot)
  assert.equal(browser.firewallActive, true)
  assert.equal(browser.firewallRetained, true)
  assert.equal(host.proxyCapabilities(browser, { browser }).firewallPolicy, 'retained')
})

test('releaseBrowserFirewall retains the slot after allocator failure and retries successfully', async () => {
  const host = new AgentBrowserHost({ agents: new Map(), config: { firewallMode: 'required' } })
  const slot = { id: 'ab-00', gid: 42000 }
  const browser = { firewallSlot: slot, firewallActive: true, firewallPolicy: 'enforced' }
  let attempts = 0
  host.runFirewallTool = async () => ({
    stdout: JSON.stringify({ ok: true, expected_gid: slot.gid, processes: [], unverifiable_pids: 0 }),
  })
  host.releaseFirewallSlot = async value => {
    assert.equal(value, slot)
    attempts += 1
    if (attempts === 1) throw new Error('lock release failed')
    return true
  }
  assert.equal(await host.releaseBrowserFirewall(browser), false)
  assert.equal(attempts, 1)
  assert.equal(browser.firewallSlot, slot)
  assert.equal(browser.firewallActive, true)
  assert.equal(browser.firewallRetained, true)
  assert.equal(await host.releaseBrowserFirewall(browser), true)
  assert.equal(attempts, 2)
  assert.equal(browser.firewallSlot, undefined)
  assert.equal(browser.firewallActive, false)
  assert.equal(browser.firewallRetained, false)
})

test('releaseFirewallSlot propagates allocator failures instead of swallowing them', async () => {
  const host = new AgentBrowserHost({ agents: new Map(), config: { firewallMode: 'required' } })
  const failure = new Error('allocator unavailable')
  host.firewallAllocator = { release: async () => { throw failure } }
  await assert.rejects(host.releaseFirewallSlot({ id: 'ab-00', gid: 42000 }), error => error === failure)
})

test('releaseBrowserFirewall rejects malformed or non-clear gidcheck JSON', async t => {
  const reports = [
    { ok: true, expected_gid: 42000, processes: [{ pid: 7 }], unverifiable_pids: 0 },
    { ok: true, expected_gid: 42000, processes: [], unverifiable_pids: 1 },
    { ok: true, expected_gid: 42001, processes: [], unverifiable_pids: 0 },
    { ok: false, expected_gid: 42000, processes: [], unverifiable_pids: 0 },
  ]
  for (const report of reports) {
    await t.test(JSON.stringify(report), async () => {
      const host = new AgentBrowserHost({ agents: new Map(), config: { firewallMode: 'required' } })
      const slot = { id: 'ab-00', gid: 42000 }
      const browser = { firewallSlot: slot, firewallActive: true }
      let released = 0
      host.runFirewallTool = async () => ({ stdout: JSON.stringify(report) })
      host.releaseFirewallSlot = async () => { released += 1 }
      assert.equal(await host.releaseBrowserFirewall(browser), false)
      assert.equal(released, 0)
      assert.equal(browser.firewallSlot, slot)
      assert.equal(browser.firewallRetained, true)
    })
  }
})

test('preflightFirewallSlot verifies installation files and the active PF slot', async () => {
  const host = new AgentBrowserHost({ agents: new Map(), config: { firewallMode: 'required' } })
  const slot = { id: 'ab-00', gid: 42000 }
  const calls = []
  host.firewallAllocator = { verifySlot: async value => calls.push(['allocator', value.id]) }
  host.runFirewallTool = async (tool, args, options) => calls.push([tool, args, options])
  await host.preflightFirewallSlot(slot)
  assert.deepEqual(calls, [
    ['allocator', 'ab-00'],
    ['fwctl', ['check-slot', 'ab-00'], { sudo: true }],
  ])
})

test('verifyFirewallSlot rejects process reports missing real or saved gid fields', async () => {
  const host = new AgentBrowserHost({ agents: new Map(), config: { firewallMode: 'required' } })
  const slot = { id: 'ab-00', gid: 42000 }
  const browser = { launch: { ready: { chromiumPid: 424242 } } }
  const calls = []
  host.firewallAllocator = { verifySlot: async () => {} }
  host.runFirewallTool = async (tool, args) => {
    calls.push(tool)
    return {
      stdout: JSON.stringify({
        ok: true,
        root_pid: 424242,
        expected_gid: slot.gid,
        processes: [{ pid: 424242, gid: slot.gid }],
      }),
    }
  }
  await assert.rejects(host.verifyFirewallSlot(slot, browser), { code: ERROR_CODES.FIREWALL_UNAVAILABLE })
  assert.deepEqual(calls, ['gidcheck'])
  assert.equal(browser.firewallActive, undefined)
})

test('verifyFirewallSlot checks the allocator, process-tree gid and active pf slot before enforcing', async () => {
  const host = new AgentBrowserHost({ agents: new Map(), config: { firewallMode: 'required' } })
  const slot = { id: 'ab-00', gid: 42000 }
  const browser = { launch: { ready: { chromiumPid: 424242 } } }
  const calls = []
  host.firewallAllocator = { verifySlot: async value => calls.push(['allocator', value.id]) }
  host.runFirewallTool = async (tool, args, options) => {
    calls.push([tool, args, options])
    if (tool === 'gidcheck') {
      return {
        stdout: JSON.stringify({
          ok: true,
          root_pid: 424242,
          expected_gid: slot.gid,
          processes: [{ pid: 424242, gid: slot.gid, rgid: slot.gid, svgid: slot.gid }],
        }),
      }
    }
    return { stdout: '{}' }
  }
  await host.verifyFirewallSlot(slot, browser)
  assert.deepEqual(calls, [
    ['allocator', 'ab-00'],
    ['gidcheck', ['--root-pid', '424242', '--expected-gid', '42000', '--json'], {}],
    ['fwctl', ['check-slot', 'ab-00'], { sudo: true }],
  ])
  assert.equal(browser.firewallActive, true)
  assert.equal(browser.firewallPolicy, 'enforced')
})
