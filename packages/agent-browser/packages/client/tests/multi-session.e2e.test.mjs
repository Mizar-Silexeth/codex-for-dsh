import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { discoverChromium } from '../../host/src/chromium.js'
import { CdpPipeClient } from '../../host/src/cdp-pipe.js'

function inlineScript(source) {
  return source.replace(/<\/script/giu, '<\\/script')
}

function readReactUmd() {
  // React 18 UMD bundles ship inside a DSH installation. Point the test at one with
  // DSH_AGENT_BROWSER_DSH_ROOT / DSH_CHECKOUT, or let it discover the local DSH profile.
  const roots = [
    process.env.DSH_AGENT_BROWSER_DSH_ROOT,
    process.env.DSH_CHECKOUT,
    process.env.DSH_ROOT,
    path.join(os.homedir(), '.dsh', 'profiles', 'web'),
  ].filter(Boolean)
  for (const root of roots) {
    const pnpm = path.join(root, 'node_modules', '.pnpm')
    let entries
    try { entries = readdirSync(pnpm) } catch { continue }
    const reactEntry = entries.find(entry => /^react@18\./u.test(entry))
    const reactDomEntry = entries.find(entry => /^react-dom@18\./u.test(entry))
    if (!reactEntry || !reactDomEntry) continue
    const reactPath = path.join(pnpm, reactEntry, 'node_modules', 'react', 'umd', 'react.development.js')
    const reactDomPath = path.join(pnpm, reactDomEntry, 'node_modules', 'react-dom', 'umd', 'react-dom.development.js')
    if (!existsSync(reactPath) || !existsSync(reactDomPath)) continue
    return {
      react: readFileSync(reactPath, 'utf8'),
      reactDom: readFileSync(reactDomPath, 'utf8'),
      reactPath,
      reactDomPath,
    }
  }
  throw new Error(`React 18 UMD bundles not found; checked: ${roots.join(', ')}`)
}

function assertNoProfileProcess(profileDir) {
  try {
    execFileSync('pgrep', ['-f', `.*--user-data-dir=${profileDir}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    if (error.status === 1) return 0
    throw error
  }
  throw new Error(`Chromium process still references test profile: ${profileDir}`)
}

async function waitForNode(read, timeoutMs = 15_000) {
  const started = Date.now()
  let lastError
  while (Date.now() - started < timeoutMs) {
    try {
      if (await read()) return
    } catch (error) {
      lastError = error
    }
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`Timed out waiting for browser state${lastError ? `: ${lastError.message}` : ''}`)
}

async function resolveChromium() {
  const requested = process.env.DSH_AGENT_BROWSER_CHROMIUM
  if (requested?.toLowerCase() === 'edge') {
    const edge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    if (!existsSync(edge)) throw new Error(`Microsoft Edge not found at ${edge}`)
    return edge
  }
  return discoverChromium(requested)
}

async function runBrowser(html, executablePath) {
  const profileDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ab-client-e2e-')))
  const child = spawn(executablePath, [
    '--headless=new',
    '--remote-debugging-pipe',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--no-first-run',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr = `${stderr}${chunk.toString('utf8')}`.slice(-16_384) })
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  let cdp
  let browserClosed = false
  try {
    cdp = new CdpPipeClient({ input: child.stdio[3], output: child.stdio[4], timeoutMs: 30_000 })
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    await cdp.send('Page.enable', {}, sessionId)
    await cdp.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from(html).toString('base64')}` }, sessionId)
    await waitForNode(async () => {
      const response = await cdp.send('Runtime.evaluate', {
        expression: 'typeof window.__runE2E === "function" && window.__e2e && !window.__e2e.error',
        returnByValue: true,
      }, sessionId)
      return response.result.value === true
    })
    const evaluation = await cdp.send('Runtime.evaluate', {
      expression: 'window.__runE2E()',
      awaitPromise: true,
      returnByValue: true,
    }, sessionId)
    if (evaluation.exceptionDetails) {
      throw new Error(`Browser E2E exception: ${evaluation.exceptionDetails.exception?.description ?? evaluation.exceptionDetails.text}`)
    }
    const evidence = evaluation.result.value
    try {
      await cdp.send('Browser.close')
      browserClosed = true
    } catch (error) {
      if (!/pipe is closed|CDP pipe closed/iu.test(error.message)) throw error
      browserClosed = true
    }
    let exitTimer
    const exitTimeout = new Promise((_, reject) => {
      exitTimer = setTimeout(() => reject(new Error(`Chromium did not exit naturally; stderr: ${stderr}`)), 10_000)
      exitTimer.unref?.()
    })
    const exit = await Promise.race([exited, exitTimeout]).finally(() => clearTimeout(exitTimer))
    assert.equal(exit.code, 0, `Chromium exit code=${exit.code}, signal=${exit.signal}, stderr=${stderr}`)
    const profileProcesses = assertNoProfileProcess(profileDir)
    return { ...evidence, executablePath, profileProcesses, naturalExit: true }
  } finally {
    if (!browserClosed && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3_000))])
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    cdp?.close()
    for (const stream of child.stdio) stream?.destroy?.()
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {})
  }
}

function buildHtml(artifact, reactUmd) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Agent Browser multi-session E2E</title></head>
<body><div id="root"></div><pre id="result">pending</pre>
<script>${inlineScript(reactUmd.react)}</script>
<script>${inlineScript(reactUmd.reactDom)}</script>
<script>
window.__e2e = { done: false, error: null, sockets: [], events: [] };
window.addEventListener('error', event => {
  window.__e2e.error = event.error?.stack || event.message || String(event);
});
window.addEventListener('unhandledrejection', event => {
  window.__e2e.error = event.reason?.stack || String(event.reason);
});
window.__openCalls = 0;
window.open = () => { window.__openCalls += 1; return null; };
window.__ModuleLoader__ = { load(definition) { window.__agentBrowserDefinition = definition; } };
${inlineScript(artifact)}
const React = window.React;
const ReactDOM = window.ReactDOM;
const h = React.createElement;
const t = key => key;
const assertBrowser = (condition, message) => { if (!condition) throw new Error(message); };
const waitForBrowser = async (predicate, label, timeoutMs = 8000) => {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for ' + label);
};
class FakeSocket {
  constructor() {
    this.sessionId = null;
    this.listeners = new Map();
    this.sent = [];
    this.readyState = 0;
    this.closed = false;
    window.__e2e.sockets.push(this);
  }
  addEventListener(name, listener) {
    const list = this.listeners.get(name) || [];
    list.push(listener);
    this.listeners.set(name, list);
  }
  send(text) {
    const message = JSON.parse(text);
    if (message.type === 'hello') this.sessionId = message.sessionId;
    this.sent.push(message);
    window.__e2e.events.push({ socket: this.sessionId, direction: 'out', message });
  }
  open() {
    this.readyState = 1;
    this.fire('open');
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.fire('close');
  }
  emit(message) {
    window.__e2e.events.push({ socket: this.sessionId, direction: 'in', message });
    this.fire('message', { data: JSON.stringify(message) });
  }
  fire(name, event = {}) {
    for (const listener of this.listeners.get(name) || []) listener(event);
  }
}
const cleanups = [];
const registrations = new Map();
const ctx = {
  locale: { bind() { return t; }, register() {} },
  connection: {
    openWebSocket() {
      const socket = new FakeSocket();
      setTimeout(() => socket.open(), 0);
      return socket;
    },
  },
  effect(effect) {
    const cleanup = effect();
    if (typeof cleanup === 'function') cleanups.push(cleanup);
  },
  slots: {
    inject(_slot, register) { register(); },
    register(options, component) {
      registrations.set(options.id, { ...options, component });
      return options;
    },
  },
};
const definition = window.__agentBrowserDefinition;
const plugin = definition.factory(() => React);
plugin.apply(ctx);
const overlay = registrations.get('agent-browser.window');
const dock = registrations.get('agent-browser.toggle');
const store = overlay.inject().store;
const sessionById = {
  'session-a': { displayTitle: 'Session Alpha' },
  'session-b': { displayTitle: 'Session Beta' },
};
const useSessions = selector => selector({ byId: sessionById });
function App() {
  return h(React.Fragment, null,
    h(overlay.component, { ...overlay.inject(), t }),
    h('div', { id: 'docks' }, ...Object.keys(sessionById).map(sessionId => h(dock.component, {
      key: sessionId,
      ...dock.inject(),
      sessionId,
      t,
      useSessions,
    }))),
  );
}
const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(h(App));
store.open('session-a');
store.open('session-b');

function jpegData(color) {
  const canvas = document.createElement('canvas');
  canvas.width = 8;
  canvas.height = 8;
  const context = canvas.getContext('2d');
  context.fillStyle = color;
  context.fillRect(0, 0, 8, 8);
  return canvas.toDataURL('image/jpeg').split(',')[1];
}
function windowBySession(sessionId) {
  return document.querySelector('[data-agent-browser-window="' + sessionId + '"]');
}
function canvasBySession(sessionId) {
  return windowBySession(sessionId)?.querySelector('canvas');
}
function centerPixel(canvas) {
  if (!canvas) return null;
  const context = canvas.getContext('2d');
  if (!context) return null;
  return Array.from(context.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data);
}
function socketBySession(sessionId) {
  return window.__e2e.sockets.filter(socket => socket.sessionId === sessionId).at(-1);
}
function statusMessage(sessionId, url, title) {
  return {
    type: 'status', sessionId, url, title, ready: true, control: 'agent',
    targetId: 'target-' + sessionId, generation: 1,
    capabilities: { back: true, forward: true },
  };
}
function frameMessage(sessionId, color) {
  return {
    type: 'frame', sessionId, frameId: 'frame-' + sessionId, mime: 'image/jpeg', data: jpegData(color),
    metadata: { viewport: { width: 1280, height: 800 }, targetId: 'target-' + sessionId, generation: 1, cursor: 'default' },
  };
}
function geometryOf(element) {
  return { left: element.style.left, top: element.style.top, width: element.style.width, height: element.style.height };
}

window.__runE2E = async () => {
  await waitForBrowser(() => document.querySelectorAll('.ab-agent-browser-window').length === 2, 'two real DOM windows');
  const alpha = windowBySession('session-a');
  const beta = windowBySession('session-b');
  assertBrowser(alpha && beta, 'both Session windows must exist in DOM');
  assertBrowser(alpha.querySelector('.ab-agent-browser-title').textContent === 'Session Alpha', 'Alpha title mismatch');
  assertBrowser(beta.querySelector('.ab-agent-browser-title').textContent === 'Session Beta', 'Beta title mismatch');
  const alphaGeometry = geometryOf(alpha);
  const betaGeometry = geometryOf(beta);
  assertBrowser(JSON.stringify(alphaGeometry) !== JSON.stringify(betaGeometry), 'window geometry must cascade');

  await waitForBrowser(() => window.__e2e.sockets.length === 2 && window.__e2e.sockets.every(socket => socket.sent.some(message => message.type === 'hello')), 'two viewer hellos');
  const alphaSocket = socketBySession('session-a');
  const betaSocket = socketBySession('session-b');
  assertBrowser(alphaSocket && betaSocket && alphaSocket !== betaSocket, 'each Session must own a distinct socket');
  assertBrowser(alphaSocket.sent[0].type === 'hello' && alphaSocket.sent[0].receiveFrames === true, 'Alpha viewer hello must receive frames');
  assertBrowser(betaSocket.sent[0].type === 'hello' && betaSocket.sent[0].receiveFrames === true, 'Beta viewer hello must receive frames');

  alphaSocket.emit(statusMessage('session-b', 'https://wrong.example/', 'Wrong Session'));
  await new Promise(resolve => setTimeout(resolve, 40));
  assertBrowser(!alpha.querySelector('.ab-agent-browser-summary').textContent.includes('wrong.example'), 'cross-Session status polluted Alpha');

  alphaSocket.emit(statusMessage('session-a', 'https://alpha.example/', 'Alpha Page'));
  alphaSocket.emit(frameMessage('session-a', '#ff0000'));
  await waitForBrowser(() => alpha.querySelector('.ab-agent-browser-summary').textContent.includes('https://alpha.example/') && alphaSocket.sent.some(message => message.type === 'frameAck' && message.frameId === 'frame-session-a'), 'Alpha status/frame');
  await waitForBrowser(() => {
    const pixel = centerPixel(canvasBySession('session-a'));
    return Boolean(pixel) && pixel[0] > 180 && pixel[1] < 100 && pixel[2] < 100;
  }, 'Alpha red frame pixels');
  assertBrowser(!beta.querySelector('.ab-agent-browser-summary').textContent.includes('alpha.example'), 'Alpha status polluted Beta');

  betaSocket.emit(statusMessage('session-b', 'https://beta.example/', 'Beta Page'));
  betaSocket.emit(frameMessage('session-b', '#0000ff'));
  await waitForBrowser(() => beta.querySelector('.ab-agent-browser-summary').textContent.includes('https://beta.example/') && betaSocket.sent.some(message => message.type === 'frameAck' && message.frameId === 'frame-session-b'), 'Beta status/frame');
  await waitForBrowser(() => {
    const pixel = centerPixel(canvasBySession('session-b'));
    return Boolean(pixel) && pixel[2] > 180 && pixel[0] < 100 && pixel[1] < 100;
  }, 'Beta blue frame pixels');
  assertBrowser(alpha.querySelector('.ab-agent-browser-summary').textContent.includes('alpha.example') && !alpha.querySelector('.ab-agent-browser-summary').textContent.includes('beta.example'), 'Beta status polluted Alpha');
  const windowEvidence = [
    { sessionId: 'session-a', title: 'Session Alpha', geometry: alphaGeometry, summary: alpha.querySelector('.ab-agent-browser-summary').textContent, pixel: centerPixel(canvasBySession('session-a')), hello: alphaSocket.sent[0], frameAck: alphaSocket.sent.find(message => message.type === 'frameAck') },
    { sessionId: 'session-b', title: 'Session Beta', geometry: betaGeometry, summary: beta.querySelector('.ab-agent-browser-summary').textContent, pixel: centerPixel(canvasBySession('session-b')), hello: betaSocket.sent[0], frameAck: betaSocket.sent.find(message => message.type === 'frameAck') },
  ];

  const betaSocketBeforeMinimize = betaSocket;
  alpha.querySelector('button[aria-label="minimize"]').click();
  await waitForBrowser(() => alpha.dataset.minimized === 'true' && alphaSocket.closed, 'Alpha minimize closes only Alpha socket');
  assertBrowser(!betaSocketBeforeMinimize.closed && betaSocketBeforeMinimize.readyState === 1, 'minimizing Alpha closed Beta socket');
  assertBrowser(beta.dataset.minimized !== 'true', 'minimizing Alpha minimized Beta window');

  alpha.querySelector('.ab-agent-browser-minimized').click();
  await waitForBrowser(() => window.__e2e.sockets.filter(socket => socket.sessionId === 'session-a').length === 2 && !socketBySession('session-a').closed, 'Alpha restore opens a fresh socket');
  const restoredAlphaSocket = socketBySession('session-a');
  assertBrowser(restoredAlphaSocket !== alphaSocket && restoredAlphaSocket.sent[0].receiveFrames === true, 'Alpha restore did not send a fresh viewer hello');
  assertBrowser(socketBySession('session-b') === betaSocketBeforeMinimize && !betaSocketBeforeMinimize.closed, 'restoring Alpha replaced Beta socket');

  alpha.querySelector('button[aria-label="close"]').click();
  await waitForBrowser(() => !windowBySession('session-a') && restoredAlphaSocket.closed, 'Alpha close removes only Alpha');
  assertBrowser(windowBySession('session-b') && !betaSocketBeforeMinimize.closed, 'closing Alpha affected Beta');
  assertBrowser(document.querySelectorAll('.ab-agent-browser-window').length === 1, 'one window must remain after Alpha close');

  const evidence = {
    reactVersion: React.version,
    windows: windowEvidence,
    isolation: { crossSessionStatusIgnored: true, alphaDidNotPolluteBeta: true, betaDidNotPolluteAlpha: true },
    lifecycle: {
      minimizeClosedOnlyAlpha: true,
      betaSocketStayedOpen: betaSocketBeforeMinimize.readyState === 1 && !betaSocketBeforeMinimize.closed,
      restoreOpenedFreshAlphaSocket: restoredAlphaSocket !== alphaSocket,
      closeLeftOnlyBeta: document.querySelectorAll('.ab-agent-browser-window').length === 1,
    },
    socketCount: window.__e2e.sockets.length,
    remainingWindows: Array.from(document.querySelectorAll('.ab-agent-browser-window')).map(element => element.dataset.agentBrowserWindow),
    openCalls: window.__openCalls,
  };
  root.unmount();
  for (const cleanup of cleanups.reverse()) cleanup?.();
  await new Promise(resolve => setTimeout(resolve, 40));
  evidence.domWindowsAfterUnmount = document.querySelectorAll('.ab-agent-browser-window').length;
  window.__e2e.done = true;
  document.getElementById('result').textContent = btoa(JSON.stringify(evidence));
  return evidence;
};
</script>
</body></html>`
}

test('real Chromium renders two isolated Agent Browser windows with independent sockets and lifecycles', { timeout: 60_000 }, async t => {
  const artifact = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const artifactSha256 = createHash('sha256').update(artifact).digest('hex')
  // Host-present E2E: needs React 18 UMD from a DSH checkout and a real Chromium family browser.
  let reactUmd
  try {
    reactUmd = readReactUmd()
  } catch (error) {
    t.skip(`${error.message}; set DSH_CHECKOUT or DSH_AGENT_BROWSER_DSH_ROOT to a DSH source checkout`)
    return
  }
  let executablePath
  try {
    executablePath = await resolveChromium()
  } catch (error) {
    t.skip(`no Chromium family browser available: ${error.message}`)
    return
  }
  const evidence = await runBrowser(buildHtml(artifact, reactUmd), executablePath)
  evidence.artifactSha256 = artifactSha256
  t.diagnostic(`multi-session E2E evidence: ${JSON.stringify(evidence)}`)
  assert.equal(evidence.naturalExit, true)
  assert.equal(evidence.profileProcesses, 0)
  assert.match(evidence.executablePath, /Microsoft Edge|Google Chrome|Chromium|Brave/iu)
  assert.equal(evidence.domWindowsAfterUnmount, 0)
  assert.equal(evidence.openCalls, 0)
  assert.match(evidence.reactVersion, /^18\./u)
  assert.equal(evidence.windows.length, 2)
  assert.deepEqual(evidence.windows.map(window => window.sessionId), ['session-a', 'session-b'])
  assert.deepEqual(evidence.windows.map(window => window.title), ['Session Alpha', 'Session Beta'])
  assert.notDeepEqual(evidence.windows[0].geometry, evidence.windows[1].geometry)
  for (const window of evidence.windows) {
    assert.deepEqual(window.hello, { type: 'hello', sessionId: window.sessionId, receiveFrames: true })
    assert.equal(window.frameAck.frameId, `frame-${window.sessionId}`)
    assert.match(window.summary, /Status: ready/u)
  }
  assert.ok(evidence.windows[0].pixel[0] > 180 && evidence.windows[0].pixel[1] < 100 && evidence.windows[0].pixel[2] < 100)
  assert.ok(evidence.windows[1].pixel[2] > 180 && evidence.windows[1].pixel[0] < 100 && evidence.windows[1].pixel[1] < 100)
  assert.equal(evidence.isolation.crossSessionStatusIgnored, true)
  assert.equal(evidence.isolation.alphaDidNotPolluteBeta, true)
  assert.equal(evidence.isolation.betaDidNotPolluteAlpha, true)
  assert.equal(evidence.lifecycle.minimizeClosedOnlyAlpha, true)
  assert.equal(evidence.lifecycle.betaSocketStayedOpen, true)
  assert.equal(evidence.lifecycle.restoreOpenedFreshAlphaSocket, true)
  assert.equal(evidence.lifecycle.closeLeftOnlyBeta, true)
  assert.deepEqual(evidence.remainingWindows, ['session-b'])
  assert.equal(evidence.socketCount, 3)
  assert.equal(artifactSha256.length, 64)
})
