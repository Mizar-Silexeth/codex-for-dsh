# ServiceWorker alternatives and policy decision

## Decision

Replace the unconditional `blockServiceWorkers=true` behavior with a three-mode policy:

```js
serviceWorkerPolicy: 'auto' | 'block' | 'allow' // default: 'auto'
```

`blockWebRtcScripts` remains the application-layer guard for pages, iframes, dedicated workers, and shared workers. A ServiceWorker is no longer rejected merely because the current CDP helper cannot inject JavaScript before its business code resumes. The Host uses an enforced process firewall as the independent fallback.

No new dependency and no copied implementation are introduced. This adapts the project's existing CDP `Target.setAutoAttach({ waitForDebuggerOnStart: true })` plus `Runtime.runIfWaitingForDebugger` pattern, already recorded in `prior-art.md`. Playwright's fuller browser automation surface remains rejected; the firewall remains owned by the process-launch/firewall module rather than this policy layer.

## Firewall verdict

The policy accepts either side of the integration contract:

1. `session.browser.firewallActive === true`; or
2. `session.status.capabilities.firewallPolicy === 'enforced'` when the browser has no firewall verdict.

Precedence is deliberate:

- A defined `browser.firewallActive` is authoritative: only boolean `true` is enforced. `false`, `null`, strings, and other values fail closed.
- Otherwise a defined `browser.firewallPolicy` is authoritative: only `'enforced'` passes.
- Only when neither browser field exists may the Session status capability be used.
- Therefore `browser.firewallActive === false` vetoes a stale `status.capabilities.firewallPolicy === 'enforced'`.

Session status reports `firewallPolicy: 'enforced' | 'UNVER'` from the same predicate used for admission.

## Truth table

| Configured policy | Firewall enforced | `blockWebRtcScripts` | Guard / pause condition | Admission | `serviceWorkerPolicy` status |
|---|---:|---:|---|---|---|
| `auto` | yes | true | guard installs before resume | allow after guard | `script-blocked` |
| `auto` | yes | true | guard cannot install | allow after failed attempt; firewall remains the boundary | `firewall-enforced` |
| `auto` | yes | false | no script guard requested | allow; firewall remains the boundary | `firewall-enforced` |
| `auto` | no | any | not relevant | close/detach before resume | `blocked` |
| `block` | any | any | not relevant | close/detach before resume | `blocked` |
| `allow` | no | true | target paused and guard installs | allow after guard | `script-blocked` |
| `allow` | no | true | guard fails, or target was not paused before business code | close/detach; never resume | `blocked` |
| `allow` | no | false | explicit dual-off opt-out | allow | `allowed` |
| `allow` | yes | true | guard installs | allow after guard | `script-blocked` |
| `allow` | yes | true | guard cannot install | allow after failed attempt; firewall remains the boundary | `firewall-enforced` |
| `allow` | yes | false | no script guard requested | allow; firewall remains the boundary | `firewall-enforced` |

The Host re-evaluates admission immediately before `Runtime.runIfWaitingForDebugger`. A firewall that disappears during guard setup therefore cannot be used as a stale resume permit.

## Integration points

- Firewall/launch owner: set `browser.firewallActive = true` and `browser.firewallPolicy = 'enforced'` only after the launch handshake proves the process firewall is active, and before CDP startup or target attachment.
- Host `proxyCapabilities()`: publishes `firewallPolicy` and the effective `serviceWorkerPolicy` on Session status.
- Host `handleAttachedTarget()`: makes the initial ServiceWorker admission decision before tracking or resuming the child target.
- Host `installServiceWorkerGuard()`: attempts the existing script guard when enabled. Failure is fatal without an enforced firewall and non-fatal with one.
- Host final admission check: repeats the firewall/pause decision immediately before resume.
- Firewall teardown owner: if enforcement disappears while a ServiceWorker is already running, crash/dispose the affected Session/browser. The policy layer cannot retroactively stop already-running JavaScript.

## Evidence

### Unit and contract evidence

- New `service-worker-policy.test.mjs` was run before implementation: 15 tests, 11 failed, establishing the F2P red baseline.
- After implementation: 15/15 passed. Coverage includes `auto+enforced`, `auto+UNVER`, `block` with and without firewall, `allow` without firewall and an uninstallable guard, `allow` with both protections disabled, successful guard-before-resume ordering, explicit browser `false` veto, status fallback, and invalid configuration.
- Existing WebRTC ServiceWorker assertions were migrated to the new policy. Page/iframe/worker guard tests remained green.
- AB-020 default assertions now require `serviceWorkerPolicy: 'auto'`; a Session without an enforced firewall still reports `serviceWorkerPolicy: 'blocked'`.

### Real Chromium evidence

Command:

```sh
DSH_WEBRTC_TEST_EVIDENCE=1 node --test \
  --test-name-pattern='real Chromium applies ServiceWorker' \
  packages/host/test/network-proxy.test.mjs
```

Observed result:

| Path | ServiceWorker business report | Registration evidence | Status |
|---|---|---|---|
| `auto` + simulated enforced firewall | executed | `active='activated'`, `controller='activated'` | `firewallPolicy='enforced'`, `serviceWorkerPolicy='firewall-enforced'` |
| `auto` + no firewall | not executed | no business report | `firewallPolicy='UNVER'`, `serviceWorkerPolicy='blocked'` |
| `allow` + no firewall + script guard disabled | executed | `active='activated'`, `controller='activated'` | `firewallPolicy='UNVER'`, `serviceWorkerPolicy='allowed'` |

The enforced path deliberately sets only the browser firewall verdict fields in the test. It proves Host policy wiring and ServiceWorker execution, not kernel firewall efficacy.

### Regression evidence

- Host suite excluding the concurrently edited `webtransport-quic.test.mjs`: 166/166 passed.
- `npm run check`: passed.
- `npm --prefix packages/host run check`: passed.
- esbuild Host bundle with `write: false`: passed, 212719 bytes in memory; no artifact written.
- `security-boundary.test.mjs`: 7/7 passed and the process exited naturally.
- No production artifact was generated. `packages/host/index-final.js` remains for the root integration/build step.

## Boundaries not proved

- The real-Chromium firewall path is simulated at the Host contract boundary. It does not prove OS/kernel UDP enforcement or that a ServiceWorker cannot bypass the firewall.
- The current `webrtc-guard.js` ServiceWorker installer always fails closed. The real Chromium enforced case therefore exercises firewall fallback, not a real pre-resume ServiceWorker script guard. The `script-blocked` ServiceWorker state is covered by a controlled unit simulation for when a future installer can succeed.
- The page probe's `navigator.serviceWorker.ready` race still produced its fallback `service-timeout` report in this harness, while an independent registration query immediately afterward showed `active/controller='activated'`. The test therefore asserts the actual business report and activation state, not ready-promise latency.
- An already-running ServiceWorker cannot be revoked by this policy if firewall enforcement later disappears. The firewall owner must tear down the affected Session/browser.
- The status-capability fallback is safe only when no browser verdict exists. A stale status value can still be trusted in that absence; the integration should prefer the authoritative browser fields.
- The unfiltered Host run included an in-progress QUIC test failure (`'ready' !== 'echo'`, with `tcpdump` denied on `/dev/bpf0`). Per lead direction it is excluded from this module's regression denominator; root owns the final all-file run after the QUIC writer settles.
