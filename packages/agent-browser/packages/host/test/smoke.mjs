import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { AgentBrowserHost } from '../src/service.js'
import { discoverChromium } from '../src/chromium.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function percentile(values, p) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)
  return sorted[index]
}

function linearSlopeBytes(samples, valueOf) {
  if (samples.length < 2) return 0
  const n = samples.length
  const sumX = samples.reduce((sum, sample) => sum + sample.atMs, 0)
  const sumY = samples.reduce((sum, sample) => sum + valueOf(sample), 0)
  const sumXY = samples.reduce((sum, sample) => sum + sample.atMs * valueOf(sample), 0)
  const sumXX = samples.reduce((sum, sample) => sum + sample.atMs * sample.atMs, 0)
  return (n * sumXY - sumX * sumY) / (n * sumXX - sumX * sumX || 1)
}

const page = `<!doctype html>
<html><head><meta charset="utf-8"><title>DSH Agent Browser Smoke</title>
<style>
body{font:16px system-ui;margin:24px} #box{width:120px;height:120px;background:#4c8dff;animation:spin 1s linear infinite} @keyframes spin{to{transform:rotate(360deg)}}
</style></head><body>
<h1>DSH Agent Browser Smoke</h1>
<div id="box"></div>
<button id="submit">Submit</button>
<input id="message" aria-label="Message" placeholder="Message">
<pre id="result">ready</pre>
<pre id="tick">0</pre>
<script>
const button=document.getElementById('submit');const input=document.getElementById('message');const result=document.getElementById('result');const tick=document.getElementById('tick');
button.addEventListener('click',()=>{result.textContent='clicked:'+input.value});
input.addEventListener('input',()=>{result.textContent='typing:'+input.value});
let counter=0;setInterval(()=>{tick.textContent=String(++counter)},50);
</script></body></html>`

async function main() {
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(page)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const url = `http://127.0.0.1:${address.port}/`
  const assetRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-agent-browser-smoke-assets-'))
  const executablePath = await discoverChromium(process.env.DSH_AGENT_BROWSER_CHROMIUM)
  const agent = { id: 'smoke-session' }
  const agents = new Map([[agent.id, agent]])
  const host = new AgentBrowserHost({
    agents,
    webServer: { getOrigin: () => 'http://dsh.invalid' },
    connection: {},
    config: {
      executablePath,
      ephemeralProfile: true,
      assetRootDir,
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      screencastQuality: 80,
      navigationTimeoutMs: 10_000,
      // The smoke page is served on loopback by this script, so the private-network guard
      // is turned off deliberately; production defaults keep it on.
      blockPrivateNetwork: false,
    },
    logger: { warn() {} },
  })
  const frameTimes = []
  const frameListener = (_sessionId, frame) => {
    frameTimes.push({ atMs: Date.now(), bytes: Buffer.byteLength(frame.data, 'base64') })
  }
  host.on('frame', frameListener)
  await host.init()

  try {
    await host.open(agent)
    // Screencast is viewer-gated, so attach the kind of viewer client the in-app pane
    // would register over its WebSocket hello.
    const viewer = { sessionId: agent.id, receiveFrames: true, closed: false, socket: undefined, sendText() {} }
    host.sessions.get(agent.id).clients.add(viewer)
    await sleep(100)

    const navigationStart = Date.now()
    const status = await host.navigateUser(agent, url)
    assert.equal(status.url, url)
    assert.equal(status.control, 'agent')
    let firstFrameAfterNavigation
    const firstFrameDeadline = Date.now() + 1000
    while (!firstFrameAfterNavigation && Date.now() < firstFrameDeadline) {
      firstFrameAfterNavigation = frameTimes.find(frame => frame.atMs >= navigationStart)
      if (!firstFrameAfterNavigation) await sleep(10)
    }
    assert.ok(firstFrameAfterNavigation, 'screencast did not emit a frame within 1s after navigation')
    const firstFrameLatencyMs = firstFrameAfterNavigation.atMs - navigationStart

    await sleep(150)
    const snapshot = await host.snapshot(agent)
    const button = snapshot.nodes.find(node => node.role === 'button' && node.name === 'Submit')
    const input = snapshot.nodes.find(node => node.role === 'textbox')
    assert.ok(button, 'snapshot did not contain the Submit button')
    assert.ok(input, 'snapshot did not contain the Message input')
    const snapshotArgs = {
      snapshotId: snapshot.snapshotId,
      sessionId: snapshot.sessionId,
      targetId: snapshot.targetId,
      generation: snapshot.generation,
      revision: snapshot.revision,
      fence: snapshot.fence,
    }

    const inputLatencies = []
    for (let index = 0; index < 20; index += 1) {
      const framePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          host.off('frame', listener)
          reject(new Error('input did not produce a screencast frame within 1s'))
        }, 1000)
        const listener = (_sessionId, frame) => {
          clearTimeout(timer)
          host.off('frame', listener)
          resolve(frame)
        }
        host.on('frame', listener)
      })
      const started = Date.now()
      await host.type(agent, { ...snapshotArgs, nodeId: input.nodeId, text: index % 2 === 0 ? 'a' : 'b' })
      await framePromise
      inputLatencies.push(Date.now() - started)
    }

    await host.click(agent, { ...snapshotArgs, nodeId: button.nodeId })
    let afterClick
    const clickDeadline = Date.now() + 3000
    while (Date.now() < clickDeadline) {
      await sleep(25)
      afterClick = await host.snapshot(agent)
      if (afterClick.nodes.some(node => node.name?.includes('clicked:'))) break
    }
    assert.ok(afterClick.nodes.some(node => node.name?.includes('clicked:')), 'click did not update the page within 3s')

    const shot = await host.screenshot(agent)
    assert.equal(shot.asset.mime, 'image/jpeg')
    assert.ok(shot.bytes.length > 100)
    assert.equal(shot.bytes[0], 0xff)
    assert.equal(shot.bytes[1], 0xd8)

    const fpsWindowStart = Date.now()
    const fpsWindowStartIndex = frameTimes.length
    await sleep(5000)
    const fpsWindowEnd = Date.now()
    const fpsFrames = frameTimes.slice(fpsWindowStartIndex)
    const intervals = fpsFrames.slice(1).map((frame, index) => frame.atMs - fpsFrames[index].atMs)
    const sustainedFps = intervals.length > 0 ? (intervals.length * 1000) / (fpsWindowEnd - fpsWindowStart) : 0
    const frameIntervalP95Ms = percentile(intervals, 0.95)

    const memorySamples = []
    const childPid = host.browser.child.pid
    let childRssAvailable = true
    const sampleMemory = () => {
      let rssBytes = null
      try {
        const rssKb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(childPid)], { encoding: 'utf8' }).trim())
        rssBytes = rssKb * 1024
      } catch (error) {
        childRssAvailable = false
        rssBytes = null
      }
      const usage = process.memoryUsage()
      memorySamples.push({
        atMs: Date.now() - fpsWindowStart,
        rssBytes,
        heapUsedBytes: usage.heapUsed,
        externalBytes: usage.external,
      })
    }
    sampleMemory()
    for (let index = 1; index <= 6; index += 1) {
      await sleep(5000)
      sampleMemory()
    }
    const memoryValue = sample => childRssAvailable ? sample.rssBytes : sample.heapUsedBytes
    const memoryGrowthBytes = memoryValue(memorySamples.at(-1)) - memoryValue(memorySamples[0])
    const memorySlopeBytesPerSecond = linearSlopeBytes(memorySamples, memoryValue)

    const spawnArgs = host.browser.launch?.context?.chromiumArgs ?? host.browser.child?.spawnargs ?? []
    assert.ok(spawnArgs.includes('--remote-debugging-pipe'))
    assert.ok(spawnArgs.includes('--password-store=basic'))
    assert.ok(spawnArgs.includes('--use-mock-keychain'))
    assert.ok(!spawnArgs.some(arg => arg.startsWith('--remote-debugging-port')))

    const report = {
      ok: true,
      chromium: executablePath,
      pageUrl: url,
      targetId: status.targetId,
      generation: status.generation,
      screencast: {
        firstFrameLatencyMs,
        sustainedFps: Number(sustainedFps.toFixed(2)),
        frameIntervalP95Ms: Number(frameIntervalP95Ms.toFixed(2)),
        inputFeedbackP95Ms: Number(percentile(inputLatencies, 0.95).toFixed(2)),
        framesInWindow: fpsFrames.length,
        maxFrameBytes: Math.max(...frameTimes.map(frame => frame.bytes)),
        thresholds: {
          firstFrameMaxMs: 1000,
          minFps: 15,
          frameIntervalP95MaxMs: 100,
          inputFeedbackP95MaxMs: 150,
        },
      },
      memory30s: {
        metric: childRssAvailable ? 'chromium-rss' : 'host-heap-used',
        childRssAvailable,
        samples: memorySamples,
        growthBytes: memoryGrowthBytes,
        slopeBytesPerSecond: Number(memorySlopeBytesPerSecond.toFixed(2)),
        monotonicGrowth: memorySamples.every((sample, index) => index === 0 || memoryValue(sample) >= memoryValue(memorySamples[index - 1])),
      },
      functional: {
        snapshotNodes: snapshot.nodes.length,
        clicked: true,
        typed: true,
        screenshotBytes: shot.bytes.length,
        noTcpDebuggingPort: true,
      },
    }
    report.screencast.pass = report.screencast.firstFrameLatencyMs <= 1000
      && report.screencast.sustainedFps >= 15
      && report.screencast.frameIntervalP95Ms <= 100
      && report.screencast.inputFeedbackP95Ms <= 150
    console.log(JSON.stringify(report, null, 2))
    if (!report.screencast.pass) process.exitCode = 1
  } finally {
    host.off('frame', frameListener)
    await host.dispose()
    await new Promise(resolve => server.close(resolve))
    await fs.rm(assetRootDir, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
