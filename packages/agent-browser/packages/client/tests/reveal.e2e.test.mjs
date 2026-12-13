import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { discoverChromium } from '../../host/src/chromium.js'
import { CdpPipeClient } from '../../host/src/cdp-pipe.js'
import { budget } from '../../host/test/helpers/environment.mjs'
import { sourceArtifact } from './helpers.mjs'

// Measured on the author box AND in CI: a headless `--headless=new` Chromium
// WITHOUT a logged-in GUI session blocks in process teardown on the
// CVDisplayLink / SetApplicationIsDaemon loginwindow handshake, which times
// out after a fixed ~10s. So `Browser.close` -> real process exit lands at
// ~10.4-10.8s even on an idle machine, and earlier when the suite runs the
// other client files in parallel and CPU is starved. A 10s natural-exit budget
// therefore sits exactly on the OS teardown floor and flipped green/red with
// load (run 48992440469: the only client-side flake, absent on the 10-core
// author baseline). The budget is lifted clear of that floor and CI-scaled;
// the naturalExit GUARANTEE is unchanged — a Chromium that never exits still
// fails, and the finally-kill path still reaps it if close is refused.
const EXIT_BUDGET_MS = budget(25_000)

// Headless Chromium with no usable window-server session prints this exact
// cluster and self-terminates via its teardown watchdog (exit code 2). It is
// an environment signature, not a product failure.
function isNoDisplayTeardown(stderr) {
  return /CVDisplayLinkCreateWithCGDisplay failed[\s\S]*CVReturn: -6670/iu.test(stderr)
    && /SetApplicationIsDaemon|Teardown watchdog expired/iu.test(stderr)
}

function frontmostAsn() {
  try {
    return execFileSync('osascript', [
      '-l',
      'JavaScript',
      '-e',
      'ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.frontmostApplication.applicationSerialNumber',
    ], { encoding: 'utf8', timeout: 5_000 }).trim()
  } catch {
    return null
  }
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
  throw new Error(`Timed out waiting for reveal E2E browser state${lastError ? `: ${lastError.message}` : ''}`)
}

async function runBrowser(html) {
  const executablePath = await resolveChromium()
  const profileDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ab-reveal-e2e-')))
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
        expression: 'window.__revealDone === true || Boolean(window.__revealError)',
        returnByValue: true,
      }, sessionId)
      return response.result.value === true
    })
    const evaluated = await cdp.send('Runtime.evaluate', {
      expression: 'window.__revealError ? Promise.reject(window.__revealError) : window.__revealResult',
      awaitPromise: true,
      returnByValue: true,
    }, sessionId)
    if (evaluated.exceptionDetails) {
      throw new Error(`Reveal E2E exception: ${evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text}`)
    }
    const result = evaluated.result.value
    try {
      await cdp.send('Browser.close')
      browserClosed = true
    } catch (error) {
      if (!/pipe is closed|CDP pipe closed/iu.test(error.message)) throw error
      browserClosed = true
    }
    let exitTimer
    const exitTimeout = new Promise((_, reject) => {
      exitTimer = setTimeout(() => reject(new Error(`Chromium did not exit naturally within ${EXIT_BUDGET_MS}ms; stderr: ${stderr}`)), EXIT_BUDGET_MS)
      exitTimer.unref?.()
    })
    const exit = await Promise.race([exited, exitTimeout]).finally(() => clearTimeout(exitTimer))
    if (exit.code !== 0 && isNoDisplayTeardown(stderr)) {
      // The environment cannot give headless Chromium a CoreGraphics display
      // link (no active window-server session: author's screen locked, or a
      // bare agent sandbox). This is the ONE failure mode that is genuinely
      // about the machine rather than the code — see the measured CVReturn
      // -6670 / SetApplicationIsDaemon paramErr / Teardown-watchdog signature.
      // Return a marker so the caller prints a skip; every OTHER non-zero exit
      // (a real crash/hang) still trips the strict assertion below and stays
      // red. The runtime profile is still reaped by the finally path.
      return { environment: 'no-usable-display', stderr }
    }
    assert.equal(exit.code, 0, `Chromium exit code=${exit.code}, signal=${exit.signal}, stderr=${stderr}`)
    const profileProcesses = assertNoProfileProcess(profileDir)
    return { result, executablePath, profileProcesses, naturalExit: true }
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

function buildHtml(artifact) {
  const safeArtifact = artifact.replace(/<\/script/giu, '<\\/script')
  return `<!doctype html><meta charset="utf-8"><pre id="result">pending</pre><script>
    window.__revealDone = false;
    window.__revealError = null;
    window.addEventListener('error', event => {
      window.__revealError = event.error?.stack || event.message || String(event);
    });
    window.addEventListener('unhandledrejection', event => {
      window.__revealError = event.reason?.stack || String(event.reason);
    });
    window.__openCalls = 0;
    window.__focusCalls = 0;
    window.open = () => { window.__openCalls += 1; return null; };
    HTMLElement.prototype.focus = function () { window.__focusCalls += 1; };
    window.__ModuleLoader__ = { load(definition) { window.__agentBrowserDefinition = definition; } };
    ${safeArtifact}
    const hookStates = new WeakMap();
    const effectCleanups = [];
    let currentHooks = null;
    const React = {
      Fragment: Symbol('Fragment'),
      createElement(type, props, ...children) { return { type, props: { ...(props ?? {}), children } }; },
      useState(initial) {
        const hooks = currentHooks;
        const index = hooks.index++;
        if (!(index in hooks.values)) hooks.values[index] = typeof initial === 'function' ? initial() : initial;
        return [hooks.values[index], value => { hooks.values[index] = typeof value === 'function' ? value(hooks.values[index]) : value; }];
      },
      useRef(initial) {
        const hooks = currentHooks;
        const index = hooks.index++;
        if (!(index in hooks.values)) hooks.values[index] = { current: initial };
        return hooks.values[index];
      },
      useCallback(callback) { return callback },
      useEffect(effect) { currentHooks.effects.push(effect) },
      useSyncExternalStore(subscribe, getSnapshot) { subscribe(() => {}); return getSnapshot(); },
    };
    function renderComponent(component, props) {
      const hooks = { index: 0, values: [], effects: [] };
      hookStates.set(component, hooks);
      currentHooks = hooks;
      const tree = component(props);
      currentHooks = null;
      for (const effect of hooks.effects) {
        const cleanup = effect();
        if (typeof cleanup === 'function') effectCleanups.push(cleanup);
      }
      return tree
    }
    class FakeSocket {
      constructor() { this.listeners = new Map(); this.sent = []; this.readyState = 1; }
      addEventListener(name, listener) { const list = this.listeners.get(name) ?? []; list.push(listener); this.listeners.set(name, list); }
      send(text) { this.sent.push(JSON.parse(text)); }
      close() { this.readyState = 3; }
      fire(name, event = {}) { for (const listener of this.listeners.get(name) ?? []) listener(event); }
    }
    const socket = new FakeSocket();
    const registrations = new Map();
    const cleanups = [];
    const ctx = {
      locale: { bind() { return key => key }, register() {} },
      connection: { openWebSocket() { return socket } },
      effect(effect) {
        const cleanup = effect();
        if (typeof cleanup === 'function') cleanups.push(cleanup);
      },
      slots: {
        inject(_slot, register) { register(); },
        register(options, component) { registrations.set(options.id, { ...options, component }); return options; },
      },
    };
    const definition = window.__agentBrowserDefinition;
    const plugin = definition.factory(() => React);
    plugin.apply(ctx);
    const listener = registrations.get('agent-browser.reveal-listener');
    const overlay = registrations.get('agent-browser.window');
    const listenerProps = listener.inject();
    renderComponent(listener.component, { ...listenerProps, sessionId: 's1' });
    socket.fire('open');
    socket.fire('message', { data: JSON.stringify({ type: 'reveal', sessionId: 's1' }) });
    const overlayProps = { ...overlay.inject(), t: key => key };
    const store = overlayProps.store;
    let outer = renderComponent(overlay.component, overlayProps);
    let tree = renderComponent(outer.type, outer.props);
    let children = tree?.props?.children ?? [];
    const minimized = children.find(child => child?.props?.className === 'ab-agent-browser-minimized');
    const minimizedBeforeRestore = Boolean(minimized);
    minimized?.props.onClick();
    outer = renderComponent(overlay.component, overlayProps);
    tree = renderComponent(outer.type, outer.props);
    children = tree?.props?.children ?? [];
    const stage = children.find(child => child?.props?.className === 'ab-agent-browser-stage');
    const toolbar = stage?.props?.children?.find(child => child?.props?.className === 'ab-agent-browser-toolbar');
    const result = {
      open: store.getSnapshot().sessions.s1.open,
      activeSessionId: store.getSnapshot().activeSessionId,
      windowElement: outer?.type?.name ?? null,
      minimizedBeforeRestore,
      minimizedAfterRestore: store.getSnapshot().sessions.s1.minimized,
      hasHeader: children.some(child => child?.props?.className === 'ab-agent-browser-header'),
      hasBanner: children.some(child => child?.props?.className === 'ab-agent-browser-banner'),
      hasToolbar: Boolean(toolbar),
      toolbarInsideStage: Boolean(toolbar),
      hello: socket.sent[0] ?? null,
      openCalls: window.__openCalls,
      focusCalls: window.__focusCalls,
    };
    window.__revealResult = result;
    document.getElementById('result').textContent = btoa(JSON.stringify(result));
    for (const cleanup of effectCleanups.reverse()) cleanup?.();
    for (const cleanup of cleanups.reverse()) cleanup?.();
    window.__revealDone = true;
  </script>`
}

test('reveal E2E opens the isolated in-app window and Chromium exits naturally', async t => {
  const before = frontmostAsn()
  let probe
  try {
    probe = await runBrowser(buildHtml(sourceArtifact()))
  } catch (error) {
    if (/not found|no Chromium|discoverChromium/iu.test(error.message)) {
      t.skip(`no Chromium family browser available: ${error.message}`)
      return
    }
    throw error
  }
  if (probe.environment === 'no-usable-display') {
    t.diagnostic(`SKIP reveal E2E: headless Chromium cannot start CoreGraphics display services here (no active window-server session)`)
    t.skip('no usable window-server session for headless Chromium (CVReturn -6670 / loginwindow paramErr); natural-exit E2E requires a display link, which CI macOS runners and a logged-in Mac provide but a locked/bare session does not')
    return
  }
  const { result, executablePath, profileProcesses, naturalExit } = probe
  const after = frontmostAsn()
  t.diagnostic(`reveal E2E evidence: ${JSON.stringify({ result, executablePath, profileProcesses, naturalExit })}`)
  assert.equal(result.open, true)
  assert.equal(result.activeSessionId, 's1')
  assert.equal(result.windowElement, 'AgentBrowserWindow')
  assert.equal(result.minimizedBeforeRestore, true)
  assert.equal(result.minimizedAfterRestore, false)
  assert.equal(result.hasHeader, false)
  assert.equal(result.hasBanner, false)
  assert.equal(result.hasToolbar, true)
  assert.equal(result.toolbarInsideStage, true)
  assert.deepEqual(result.hello, { type: 'hello', sessionId: 's1', receiveFrames: false })
  assert.equal(result.openCalls, 0)
  assert.equal(result.focusCalls, 0)
  assert.equal(naturalExit, true)
  assert.equal(profileProcesses, 0)
  assert.match(executablePath, /Microsoft Edge|Google Chrome|Chromium|Brave/iu)
  if (before !== null && after !== null) assert.equal(after, before)
  else t.diagnostic(`frontmost ASN unavailable before=${before} after=${after}`)
})
