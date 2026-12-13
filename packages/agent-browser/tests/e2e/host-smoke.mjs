import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentBrowserHost } from '../../packages/host/src/service.js'

// Playwright is reached through @playwright/mcp, hoisted by the workspace install.
// Override with PLAYWRIGHT_REQUIRE_FROM when your layout differs.
const requireFrom = process.env.PLAYWRIGHT_REQUIRE_FROM ?? import.meta.url
const require = createRequire(requireFrom)
const { chromium } = require('playwright')
const temp = await mkdtemp(join(tmpdir(), 'dsh-ab-smoke-'))
const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(`<!doctype html><title>Agent Browser smoke</title>
<style>body{font:16px sansystem;background:#f5f5f5}#box{width:80px;height:80px;background:rgb(0,120,255)}</style>
<div id="box"></div><button id="b">Click me</button><input id="i" aria-label="Message"><p id="o">initial</p>
<script>let t=0;const box=document.querySelector('#box');const animate=()=>{box.style.background='rgb('+(t++%255)+',120,255)';requestAnimationFrame(animate)};animate();document.querySelector('#b').onclick=()=>document.querySelector('#o').textContent='clicked';</script>`)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = `http://127.0.0.1:${server.address().port}`
const agent = { id: 'smoke-session' }
const agents = new Map([[agent.id, agent]])
const host = new AgentBrowserHost({
  agents,
  webServer: { getOrigin: () => 'http://dsh.invalid' },
  connection: {},
  config: {
    executablePath: chromium.executablePath(),
    profileDir: join(temp, 'profile'),
    assetRootDir: join(temp, 'assets'),
    width: 1024,
    height: 768,
    screencastQuality: 80,
    // This smoke harness serves its own loopback page, so the private-network guard is
    // disabled deliberately; production defaults keep it on.
    blockPrivateNetwork: false,
  },
  logger: { warn() {}, error() {} },
})
const frames = []
host.on('frame', (_sessionId, frame) => frames.push({ at: Date.now(), ...frame }))
// Screencast is viewer-gated: frames only flow to an attached viewer. Register the same
// kind of client object the browser pane would create over its WebSocket hello.
function attachViewer(session) {
  const viewer = {
    sessionId: session.sessionId,
    receiveFrames: true,
    closed: false,
    socket: undefined,
    sendText() {},
  }
  session.clients.add(viewer)
  return viewer
}

try {
  await host.init()
  const opened = await host.open(agent)
  assert.equal(opened.ready, false)
  attachViewer(host.sessions.get(agent.id))
  const navStart = Date.now()
  await host.navigateUser(agent, origin)
  const deadline = Date.now() + 5000
  while (frames.length < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
  assert.ok(frames.length >= 3, `expected at least 3 screencast frames, got ${frames.length}`)
  const firstFrameMs = frames[0].at - navStart
  const snapshot = await host.snapshot(agent)
  const button = snapshot.nodes.find(node => node.name === 'Click me')
  const input = snapshot.nodes.find(node => node.name === 'Message')
  assert.ok(button, 'button node missing')
  assert.ok(input, 'input node missing')
  const binding = {
    snapshotId: snapshot.snapshotId,
    sessionId: snapshot.sessionId,
    targetId: snapshot.targetId,
    generation: snapshot.generation,
    revision: snapshot.revision,
    fence: snapshot.fence,
  }
  await host.click(agent, { ...binding, nodeId: button.nodeId })
  const typedSnapshot = await host.snapshot(agent)
  const typedInput = typedSnapshot.nodes.find(node => node.name === 'Message')
  await host.type(agent, {
    snapshotId: typedSnapshot.snapshotId,
    sessionId: typedSnapshot.sessionId,
    targetId: typedSnapshot.targetId,
    generation: typedSnapshot.generation,
    revision: typedSnapshot.revision,
    fence: typedSnapshot.fence,
    nodeId: typedInput.nodeId,
    text: 'hello-dsh',
  })
  const shot = await host.screenshot(agent)
  assert.ok(shot.asset.sha256)
  assert.ok(shot.bytes.length > 0)
  // Observation and input are both denied while the user holds control (the default),
  // and they come back only after an explicit resume.
  await host.requestUserTakeover(agent, { reason: 'user_requested' })
  await assert.rejects(() => host.snapshot(agent), /user currently controls/i)
  const resumed = await (await host.resumeAgent(agent), host.snapshot(agent))
  assert.ok(resumed.snapshotId)
  const resumedButton = resumed.nodes.find(node => node.name === 'Click me')
  assert.ok(resumedButton, 'button node missing after resume')
  await host.click(agent, {
    snapshotId: resumed.snapshotId,
    sessionId: resumed.sessionId,
    targetId: resumed.targetId,
    generation: resumed.generation,
    revision: resumed.revision,
    fence: resumed.fence,
    nodeId: resumedButton.nodeId,
  })
  console.log(JSON.stringify({
    ok: true,
    firstFrameMs,
    framesObserved: frames.length,
    snapshotNodes: snapshot.nodes.length,
    screenshotBytes: shot.bytes.length,
    takeoverResume: true,
  }, null, 2))
} finally {
  await host.dispose()
  await new Promise(resolve => server.close(resolve))
  await rm(temp, { recursive: true, force: true })
}
