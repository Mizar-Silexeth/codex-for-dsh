#!/usr/bin/env node
import path from 'node:path'
import { AgentBrowserHost } from '../../src/service.js'

function argValue(name) {
  const index = process.argv.indexOf(name)
  if (index < 0 || !process.argv[index + 1]) throw new Error(`missing ${name}`)
  return process.argv[index + 1]
}

const manifest = argValue('--manifest')
const executablePath = argValue('--chromium')
const assetRootDir = argValue('--asset-root')
const agent = { id: 'firewall-canary-host-crash' }
let host
let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  let failed = false
  try { await host?.dispose() } catch { failed = true }
  process.exit(failed ? 1 : 0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

try {
  host = new AgentBrowserHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.invalid' },
    connection: {},
    config: {
      executablePath,
      ephemeralProfile: true,
      assetRootDir,
      browserProcessScope: 'session',
      egressProxy: true,
      firewallMode: 'required',
      firewallManifest: manifest,
      blockWebRtcScripts: false,
      serviceWorkerPolicy: 'block',
      navigationTimeoutMs: 5_000,
    },
    logger: { warn: (...args) => console.error(...args) },
  })
  await host.init()
  const browser = await host.ensureSessionBrowser(agent)
  console.log(JSON.stringify({
    type: 'ready',
    slot: browser.firewallSlot,
    chromiumPid: browser.launch?.ready?.chromiumPid,
    helperPid: browser.launch?.ready?.helperPid,
    profileDir: browser.profileDir,
    runtimeDir: browser.launch?.context?.runtimeDir,
    assetRootDir: path.resolve(assetRootDir),
  }))
  setInterval(() => {}, 1_000)
} catch (error) {
  console.log(JSON.stringify({ type: 'error', error: error?.stack ?? String(error) }))
  process.exit(1)
}
