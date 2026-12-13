// Shared environment gates for the resource-heavy Host suites.
//
// WHY THIS EXISTS (measured root causes, not folklore):
// 1. The GitHub macOS runners are 4-core machines while the author baseline is
//    10-core; `node --test` runs test FILES in parallel, so during the host
//    suite a first wave of LaunchServices app registrations and real Chromium
//    cold starts overlaps CPU-bound suites. Fixed 8-10s launch/ready budgets
//    get starved on CI (measured: first-wave failures, later identical tests
//    pass in ~250ms once the machine drains). Reproduced locally under
//    `taskpolicy -b` throttling — same HELPER_LAUNCH_TIMEOUT / CDP_ERROR
//    signatures as CI (run 48992440469).
// 2. The sandbox helper exists only on macOS (LaunchServices /usr/bin/open,
//    LSUIElement app, setgid bits); on Linux these suites must SKIP LOUDLY.
// 3. QUIC E2E needs python3 + venv + a pinned aioquic wheel set from the
//    network; absent that, the honest outcome is a printed skip.
//
// POLICY — the line between honest and fake green:
//   environment capability ABSENT (no browser, no /usr/bin/open, no python)
//     -> t.skip() with the reason PRINTED via t.diagnostic;
//   capability PRESENT but launch/CDP fails even after a cold-launch probe
//     with a generous allowance + one retry -> LOUD FAILURE (a product
//     regression must never hide behind a skip).
import { spawn } from 'node:child_process'

export function isCi() {
  return process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true'
}

export function timeoutScale() {
  const fromEnv = Number(process.env.DSH_AB_TEST_TIMEOUT_SCALE)
  if (Number.isFinite(fromEnv) && fromEnv >= 1 && fromEnv <= 64) return fromEnv
  return isCi() ? 6 : 1
}

export function budget(baseMs) {
  return Math.round(baseMs * timeoutScale())
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * An error that means "this machine cannot run the thing at all" (legit skip)
 * as opposed to "the thing exists and did not work" (must stay red).
 * Linux sandbox-policy failures (kernel unpriv-userns disabled, missing SUID
 * chrome-sandbox) are environment facts of the runner image, not product bugs;
 * on macOS a sandbox failure is our own code (the helper) so it stays red.
 */
export function isEnvironmentAbsence(error) {
  const code = error?.code
  if (code === 'BROWSER_UNAVAILABLE' || code === 'UNSUPPORTED_PLATFORM' || code === 'ENOENT') return true
  if (code === 'QUIC_ENVIRONMENT') return true
  const message = String(error?.message ?? '')
  if (/not found|no chromium|discoverChromium|cannot find module|python3|not supported on this platform/iu.test(message)) return true
  if (process.platform !== 'darwin' && code === 'BROWSER_CRASHED') {
    // ChromiumProcess surfaces the browser's stderr in error.details.stderrTail;
    // a kernel sandbox policy failure or a missing system library lands there,
    // not in the message. Both are properties of the runner image, so the suite
    // skips with that reason; a browser that LOADS and then misbehaves stays red.
    const probe = `${message} ${JSON.stringify(error?.details ?? {})}`
    return /no usable sandbox|user namespaces are not enabled|sandbox process failed|chrome-sandbox|Running as root without|error while loading shared libraries|cannot open shared object file|Sandbox: /iu.test(probe)
  }
  return false
}

export function codesignTool() {
  return process.platform === 'darwin' ? '/usr/bin/codesign' : null
}

/** True when this machine has the macOS primitives the helper depends on. */
export function macHelperSupported() {
  return process.platform === 'darwin'
}

export function macHelperSkipReason() {
  if (process.platform !== 'darwin') {
    return `sandbox helper requires macOS LaunchServices (/usr/bin/open); platform is ${process.platform}`
  }
  // CI-leg simulation: reproduce the "no LaunchServices helper" condition on a
  // macOS box (ubuntu has no /usr/bin/open) so the ABSENCE branch is exercised
  // deterministically, not only the happy path. Never set this for real runs.
  if (process.env.DSH_AB_FORCE_HELPER_ABSENT === '1') {
    return 'sandbox helper unavailable (DSH_AB_FORCE_HELPER_ABSENT=1: simulating a non-macOS CI leg)'
  }
  return null
}

/**
 * One-shot async memoizer. The probe runs once per file process; every test
 * asks the SAME result, so a cold machine pays the cold cost exactly once (in
 * the probe, under a generous budget) instead of failing the first N tests
 * that collide with LaunchServices registration.
 */
export function once(fn) {
  let promise
  return () => (promise ??= fn())
}

/**
 * Preflight + measured-latency budget for a helper/Chromium launch.
 * probe() must resolve with the elapsed ms of a full warm launch and clean up
 * after itself. Environment absence becomes a printed skip; a launch that
 * EXISTS but cannot complete (even after one retry against a 4x-allowance cold
 * window) is re-thrown so the suite fails loudly.
 */
export function createLaunchGate({ name, probe, baseMs }) {
  let state
  const runProbe = async () => {
    const startedAt = Date.now()
    const attempt = async () => {
      const measuredMs = await probe()
      return { ok: true, measuredMs: Number.isFinite(measuredMs) ? measuredMs : Date.now() - startedAt }
    }
    try {
      return await attempt()
    } catch (error) {
      if (isEnvironmentAbsence(error)) {
        return { ok: false, reason: `${name} unavailable on this machine: ${error.code ?? error.name ?? 'Error'}: ${error.message}` }
      }
      // Capability exists but this attempt failed — one retry absorbs pure
      // scheduling hiccups; a second failure is a real regression signal.
      await sleep(500)
      try {
        return await attempt()
      } catch (retryError) {
        return { ok: false, hard: true, error: retryError }
      }
    }
  }
  return {
    async check(t) {
      state ??= await runProbe()
      if (!state.ok) {
        if (state.hard) {
          throw new Error(`${name} cold launch failed twice (product regression?): ${state.error?.code ?? state.error?.name ?? 'Error'}: ${state.error?.message ?? state.error}`)
        }
        t.diagnostic?.(`SKIP ${name}: ${state.reason}`)
        t.skip(state.reason)
        return false
      }
      return true
    },
    budget() {
      if (!state?.ok) return budget(baseMs)
      return Math.max(budget(baseMs), Math.round((state.measuredMs + 1) * 4))
    },
    measuredMs: () => state?.measuredMs,
  }
}

/**
 * Discover a real Chromium binary (never throws): returns undefined plus a
 * reason when nothing is available.
 */
export async function findChromium(discoverChromium, explicitPath = process.env.DSH_AGENT_BROWSER_CHROMIUM) {
  try {
    return { executablePath: await discoverChromium(explicitPath) }
  } catch (error) {
    return {
      reason: `no Chromium/Edge executable discoverable (set DSH_AGENT_BROWSER_CHROMIUM): ${error.code ?? ''} ${error.message}`.trim(),
    }
  }
}

/**
 * One-shot real-browser gate: probes a full launch/dispose round-trip with a
 * generous cold-start allowance and scales every dependent budget from the
 * measurement. Same environment-vs-product policy as createLaunchGate:
 * no browser / unsupported platform -> printed skip; browser exists but cannot
 * launch or answer CDP even after retry -> loud failure.
 */
export function createRealChromiumGate({ name, AgentBrowserHost, discoverChromium, probe }) {
  let state
  const defaultProbe = async () => {
    // CI-leg simulation (see macHelperSkipReason): force the "browser absent"
    // branch on a box that actually has Chrome, so ubuntu's real cold-launch
    // skip path is exercised deterministically here too.
    if (process.env.DSH_AB_FORCE_BROWSER_ABSENT === '1') {
      throw Object.assign(
        new Error('No Chromium executable found; simulated by DSH_AB_FORCE_BROWSER_ABSENT=1'),
        { code: 'BROWSER_UNAVAILABLE' },
      )
    }
    const executablePath = await discoverChromium(process.env.DSH_AGENT_BROWSER_CHROMIUM)
    const agent = { id: 'gate-agent' }
    const host = new AgentBrowserHost({
      agents: new Map([[agent.id, agent]]),
      webServer: { getOrigin: () => 'https://dsh.invalid' },
      connection: {},
      config: {
        executablePath,
        ephemeralProfile: true,
        navigationTimeoutMs: 30_000,
        launchTimeoutMs: 60_000,
        handshakeTimeoutMs: 15_000,
        cdpTimeoutMs: 30_000,
        egressProxy: false,
        blockPrivateNetwork: false,
        width: 800,
        height: 600,
      },
      logger: { warn() {} },
    })
    const startedAt = Date.now()
    try {
      await host.init()
      await host.open(agent)
      return Date.now() - startedAt
    } finally {
      await host.dispose().catch(() => {})
    }
  }
  const run = probe ?? defaultProbe
  const attemptOnce = async () => {
    const measuredMs = await run()
    return { ok: true, measuredMs }
  }
  return {
    async check(t) {
      if (!state) {
        try {
          state = await attemptOnce()
        } catch (error) {
          if (isEnvironmentAbsence(error)) {
            state = { ok: false, reason: `${name}: environment prerequisite missing: ${error.code ?? ''} ${error.message}`.replace(/\s+/gu, ' ').trim() }
          } else {
            await sleep(500)
            try {
              state = await attemptOnce()
            } catch (retryError) {
              state = { ok: false, hard: true, error: retryError }
            }
          }
        }
      }
      if (!state.ok) {
        if (state.hard) {
          throw new Error(`${name} failed to cold-launch twice: ${state.error?.code ?? state.error?.name ?? 'Error'}: ${state.error?.message ?? state.error}`)
        }
        t.diagnostic?.(`SKIP ${name}: ${state.reason}`)
        t.skip(state.reason)
        return false
      }
      return true
    },
    measuredMs: () => state?.measuredMs ?? 0,
    // Never below CI-scaled base, never below 4x the measured cold start so
    // the slowest observed real launch still has headroom for jitter.
    budget(baseMs) {
      const measured = state?.ok ? Math.round((state.measuredMs + 1) * 4) : 0
      return Math.max(budget(baseMs), measured)
    },
  }
}

export function python3Available() {
  try {
    const result = spawn('/usr/bin/env', ['python3', '--version'], { stdio: 'ignore' })
    return new Promise(resolve => {
      result.once('exit', code => resolve(code === 0))
      result.once('error', () => resolve(false))
    })
  } catch {
    return Promise.resolve(false)
  }
}

/**
 * The macOS kernel-firewall toolchain is a macOS-ONLY product surface, and the
 * docs say so: `docs/research/firewall-slot-core.md` specifies `/usr/bin/shlock`
 * for the maintenance lock and `gidcheck`/launcher as setgid C tools built with
 * `-mmacosx-version-min`; `docs/research/firewall-architecture-20261209.md`
 * requires a macOS/pfctl preflight. On Linux none of that exists, so the suites
 * that exercise it have nothing to prove there.
 *
 * Why this predicate exists at all: until run 49090512639 the ubuntu legs never
 * got past "Install Chromium", so nobody had ever SEEN these suites run on
 * Linux. Once the image was pinned they ran and produced 32 failures across
 * three groups, all of them environment absence rather than product behaviour:
 *   24x `helper/test-firewall-tools.mjs` — clang rejects
 *       `-mmacosx-version-min=13.0` ("argument unused ... [-Werror]");
 *    7x `test/firewall-slots.test.mjs`    — `spawn /usr/bin/shlock ENOENT`
 *       (that binary is userland-INN/macOS, not Linux);
 *    1x `test/sandbox-launch.test.mjs`    — UNSUPPORTED_PLATFORM, the helper
 *       itself declares "Sandbox launch helper currently supports macOS only".
 *
 * Returns a reason string when the toolchain is absent, or null when it is
 * present (so macOS keeps running every one of these tests unskipped).
 */
export function firewallToolchainSkipReason() {
  if (process.platform === 'darwin') return null
  return `macOS kernel-firewall toolchain is not available on ${process.platform} `
    + '(requires /usr/bin/shlock, pfctl, and clang with -mmacosx-version-min)'
}

/**
 * Narrower sibling for the seven `firewall-slots` tests that drive the REAL
 * default maintenance lock (`createFirewallLockBackend({ ... })` without an
 * injected `maintenanceLock`), which shells out to `/usr/bin/shlock`
 * (`src/firewall-slots.js:332`). That binary is macOS/INN userland and is
 * absent on Linux (`spawn /usr/bin/shlock ENOENT`, run 49090512639).
 *
 * Deliberately NOT the same predicate as the toolchain gate: the rest of
 * firewall-slots.test.mjs exercises manifest validation, pf-rule rendering and
 * injected lock backends — ordinary portable logic that must keep running on
 * every platform rather than being skipped wholesale.
 */
export function firewallLockSkipReason() {
  if (process.platform === 'darwin') return null
  return '/usr/bin/shlock is unavailable on '
    + `${process.platform} (the default firewall maintenance lock spawns it)`
}
