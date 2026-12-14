#!/usr/bin/env node
/**
 * measure-snapshot-sweep.mjs · 0.2.14 降载的**真实页面**账（不是夹具账）
 *
 * 为什么要有这个件：单测只能证明"判据形状对"，证不了"在真页面上省了多少"。
 * 本件用真 headless Chromium（`--headless=new --remote-debugging-pipe`，与 client 侧 E2E 同形状）
 * 抓一次真实 CDP AX 树，然后对**同一棵树**跑接手态与降载态，量三样：
 *   ① 进快照的节点数   ② 可见文本字符数   ③ 逐节点 CDP 往返数（describeNode + getBoxModel）
 * 数据源只用 data: URL，**零对外请求**（本机网络纪律）。
 *
 * 跑法：node scripts/measure-snapshot-sweep.mjs
 * 退出码：0 = 量到了；1 = 起不来浏览器/抓不到树（不猜数）。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { discoverChromium } from '../packages/host/src/chromium.js'
import { CdpPipeClient } from '../packages/host/src/cdp-pipe.js'
import { captureSnapshot } from '../packages/host/src/snapshot.js'

// 一页"像真页面"的结构：套壳 group、同型 list 嵌套、被内联元素切碎的段落、禁用的空控件。
const PAGE = `<!doctype html><meta charset="utf-8"><title>Sweep Measure</title>
<style>body{font:14px system-ui} .gone{display:none}</style>
<button disabled></button><button disabled aria-label=""></button>
<div role="group"><div role="group"><button>唯一按钮</button></div></div>
<ul><ul><li>第一项</li><li>第二项</li></ul></ul>
<p>这段话被<span>内联元素</span>切成了<span>很多</span>零碎的片段，真实网页几乎全是这样。</p>
<p>另一段也有<span>三段</span>文字被<span>标签</span>拆开。</p>
<div class="gone"><span>隐藏区里的文字不该进快照</span></div>
<a href="#x">一个链接</a><input type="text" value="随便"><input type="password" value="s3cr3t">
${Array.from({ length: 25 }, (_, i) => `<div role="group"><span>第 ${i} 块</span></div>`).join('')}
`

async function waitForLoad(cdp, sessionId, timeoutMs = 15_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const ready = await cdp.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, sessionId)
    if (ready?.result?.value === 'complete') return true
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  return false
}

function sessionShell(cdpSessionId) {
  return {
    cdpSessionId, sessionId: 'measure', targetId: 'measure', generation: 1, revision: 1, fence: 1,
    snapshotCounter: 0,
    status: { origin: 'https://measure.local', url: 'https://measure.local/page', title: 'Sweep Measure' },
  }
}

function countingCdp(cdp, sessionId) {
  const calls = []
  return {
    calls,
    send: async (method, params, sid, signal) => {
      calls.push(method)
      return cdp.send(method, params, sid ?? sessionId, signal)
    },
  }
}

function textChars(snapshot) {
  return snapshot.nodes.reduce((total, node) => total + (node.name?.length ?? 0) + (node.value?.length ?? 0), 0)
}

const executablePath = await discoverChromium(process.env.DSH_AGENT_BROWSER_CHROMIUM)
const profileDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ab-sweep-measure-')))
const child = spawn(executablePath, [
  '--headless=new', '--remote-debugging-pipe', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
  '--disable-background-networking', '--disable-extensions', '--disable-sync', '--no-first-run',
  `--user-data-dir=${profileDir}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] })
let cdp
try {
  cdp = new CdpPipeClient({ input: child.stdio[3], output: child.stdio[4], timeoutMs: 30_000 })
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  await cdp.send('Page.enable', {}, sessionId)
  await cdp.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from(PAGE).toString('base64')}` }, sessionId)
  if (!await waitForLoad(cdp, sessionId)) throw new Error('页面没进入 complete，量不到（不猜数）')
  await cdp.send('Accessibility.enable', {}, sessionId)
  const { nodes: axNodes } = await cdp.send('Accessibility.getFullAXTree', {}, sessionId)
  const roleCensus = axNodes.reduce((acc, node) => {
    const key = `${node.ignored ? 'ignored' : 'live'}/${node.role?.value ?? '?'}`
    acc[key] = (acc[key] ?? 0) + 1
    return acc
  }, {})
  const sharedSession = sessionShell(sessionId)
  const perNode = async (reduce, { store = false, session = sharedSession } = {}) => {
    const counter = countingCdp(cdp, sessionId)
    const snapshot = await captureSnapshot(counter, session, { store, reduce })
    return {
      snapshot,
      snapshotJsonBytes: JSON.stringify(snapshot).length,
      nodesJsonBytes: JSON.stringify(snapshot.nodes).length,
      observabilityBytes: JSON.stringify({ t: snapshot.truncation, r: snapshot.reduction, d: snapshot.difference }).length,
      nodes: snapshot.nodes.length,
      chars: textChars(snapshot),
      cdpCalls: counter.calls.length,
      geometryCalls: counter.calls.filter(name => name === 'DOM.getBoxModel').length,
      truncated: snapshot.truncated,
      reduction: snapshot.reduction,
      truncation: snapshot.truncation,
      difference: snapshot.difference,
      sample: snapshot.nodes.slice(0, 12).map(node => `${node.role}:${node.name ?? ''}`),
    }
  }
  const before = await perNode(false)
  const after = await perNode(true)
  // F-08 全关态：snapshotReduction:false + differenceLines:false ⇒ 三件完全不发，
  // 快照形状逐字节回到 0.2.13（任务 §E-16"关到零才诚实"的账就记在这里）。
  // ⚑ 必须在**任何 DOM 改动之前**拍——否则"与接手态逐字节相等"的比对对象就不是同一页了。
  const allOffCounter = countingCdp(cdp, sessionId)
  const allOffSnap = await captureSnapshot(allOffCounter, sessionShell(sessionId), {
    store: false, reduce: false, snapshotDiff: { disabled: true },
  })
  const allOff = {
    snapshotJsonBytes: JSON.stringify(allOffSnap).length,
    nodesJsonBytes: JSON.stringify(allOffSnap.nodes).length,
    observabilityKeysPresent: ['truncation', 'reduction', 'difference'].filter(key => key in allOffSnap),
    cdpCalls: allOffCounter.calls.length,
  }
  await perNode(true, { store: true })          // 立基线（同 shape 两拍，用来量差分行）
  const once = await perNode(true)
  const twice = await perNode(true)
  // 再改一处 DOM 后重拍：差分行必须只报这一处，而不是把整棵树重报一遍
  await cdp.send('Runtime.evaluate', { expression: 'document.querySelector("button:not([disabled])").textContent = "唯一按钮（改了）"' }, sessionId)
  const third = await perNode(true)
  // 降载关掉时的差分行（回退路径也要能给出差分行，否则开关一拨就丢可观测性）
  const reducedOffDifference = (await perNode(false)).difference

  const report = {
    chromium: path.basename(String(executablePath)),
    axNodesTotal: axNodes.length,
    roleCensus,
    preSweep: before,
    swept: after,
    allSwitchesOff: allOff,
    difference: { firstShotAfterBaseline: once.difference, secondShotSamePage: twice.difference, afterOneEdit: third.difference, reductionDisabled: reducedOffDifference },
    perSnapshotBytes: {
      preSweepTotal: before.snapshotJsonBytes, preSweepNodesOnly: before.nodesJsonBytes,
      sweptTotal: after.snapshotJsonBytes, sweptNodesOnly: after.nodesJsonBytes,
      observabilityBlocks: after.observabilityBytes,
      netChange: after.snapshotJsonBytes - before.snapshotJsonBytes,
      // F-08：全关态节点数必须 = 0.2.13 线性过滤态（都关 ⇒ 与接手态同源），三键在场数必须 0。
      allOffTotal: allOff.snapshotJsonBytes, allOffNodesOnly: allOff.nodesJsonBytes,
      allOffKeysPresent: allOff.observabilityKeysPresent,
      allOffNodeDelta: allOff.nodesJsonBytes - before.nodesJsonBytes,
    },
    savings: {
      nodes: before.nodes - after.nodes,
      visibleCharacters: before.chars - after.chars,
      cdpCalls: before.cdpCalls - after.cdpCalls,
      geometryCalls: before.geometryCalls - after.geometryCalls,
    },
  }
  const strip = (value) => {
    if (Array.isArray(value)) return value.map(strip)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'snapshot').map(([key, item]) => [key, strip(item)]))
    }
    return value
  }
  console.log(JSON.stringify(strip(report), null, 2))
} finally {
  cdp?.close()
  try { await cdp?.send?.('Browser.close') } catch { /* 已关 */ }
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 3_000))])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  for (const stream of child.stdio) stream?.destroy?.()
  await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {})
}
