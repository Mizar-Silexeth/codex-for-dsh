import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureHelperApp, HELPER_APP_PATH } from './helper-app.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
for (const [subpath, target] of Object.entries(pkg.exports)) {
  if (subpath.includes('*')) continue
  if (!existsSync(join(root, target))) throw new Error(`Missing export ${subpath}: ${target}`)
}
for (const file of [
  'packages/host/index.js',
  'packages/host/index-final.js',
  'packages/host/src/service.js',
  'packages/host/src/network-proxy.js',
  'packages/host/src/webrtc-guard.js',
  'packages/host/src/chromium.js',
  'packages/host/src/cdp-pipe.js',
  'packages/host/helper/sandbox-launch.mjs',
  'packages/tools/dist/index.js',
  'packages/tools/dist/index-final.js',
  'client.js',
]) {
  execFileSync(process.execPath, ['--check', join(root, file)], { stdio: 'inherit' })
}
for (const file of ['locale/en.json', 'locale/zh.json']) {
  JSON.parse(readFileSync(join(root, file), 'utf8'))
}
const skillMarkdown = readFileSync(join(root, 'skills', 'agent-browser', 'SKILL.md'), 'utf8')
const skillDescription = /^description:\s*(.+)$/mu.exec(skillMarkdown)?.[1]?.trim()
if (!skillMarkdown.startsWith('---') || !skillDescription || skillDescription.length > 500) {
  throw new Error('Agent Browser skill frontmatter/description is invalid')
}
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
for (const row of ['dsh-agent-browser-host', 'dsh-agent-browser-tools']) {
  if (!patch.includes(row)) throw new Error(`Missing patch row ${row}`)
}
if (/noSandbox\s*:/u.test(patch)) throw new Error('noSandbox must not appear in the production patch')
const hostArtifact = readFileSync(join(root, 'packages', 'host', 'index-final.js'), 'utf8')
for (const token of ['FIREWALL_UNAVAILABLE', 'firewallMode', 'acquireFirewallSlot', 'preflightFirewallSlot', 'verifyInstallation']) {
  if (!hostArtifact.includes(token)) throw new Error('Host artifact does not include firewall integration token: ' + token)
}
const runtimeSource = [
  'packages/host/index.js',
  'packages/host/index-final.js',
  'packages/host/src/service.js',
  'packages/host/src/network-proxy.js',
  'packages/host/src/webrtc-guard.js',
  'packages/host/src/chromium.js',
  'packages/host/src/cdp-pipe.js',
  'packages/host/helper/sandbox-launch.mjs',
  'client.js',
  'packages/tools/dist/index.js',
  'packages/tools/dist/index-final.js',
].map(file => readFileSync(join(root, file), 'utf8')).join('\n')
for (const forbidden of ['hehggadaopoacecdllhhajmbjkdcmajg', 'lfkehkpjohcoelkpembgemeipeppanef', 'com.openai.codexextension']) {
  if (runtimeSource.includes(forbidden)) throw new Error(`Sample identity leaked: ${forbidden}`)
}
if (!runtimeSource.includes('launchSandboxChromium')) throw new Error('Host artifact does not include the sandbox launcher')
if (!runtimeSource.includes('EgressProxy')) throw new Error('Host artifact does not include the per-Session egress proxy')
if (!runtimeSource.includes('proxy-enforced')) throw new Error('Host artifact does not expose proxy-enforced WebSocket policy')
if (!runtimeSource.includes('script-blocked')) throw new Error('Host artifact does not expose the WebRTC script guard policy')
if (!runtimeSource.includes('agent-browser: skill registration')) throw new Error('Tools artifact does not register the Agent Browser skill')
if (!runtimeSource.includes('noSandbox is not supported')) throw new Error('Host artifact does not reject noSandbox')
// The sandbox helper .app is no longer committed (reproducible-build hygiene);
// build.mjs/check.mjs produce it from main.swift via helper/build.sh on macOS.
// On other platforms its absence is expected and only the macOS source paths
// are checked here.
const helper = ensureHelperApp({ quiet: true })
if (!helper.present) {
  if (!existsSync(join(root, 'packages', 'host', 'helper', 'main.swift'))) throw new Error('macOS sandbox helper source (main.swift) missing')
  if (!existsSync(join(root, 'packages', 'host', 'helper', 'build.sh'))) throw new Error('macOS sandbox helper build.sh missing')
} else {
  const helperPlist = readFileSync(join(HELPER_APP_PATH, 'Contents', 'Info.plist'), 'utf8')
  if (!/<key>LSUIElement<\/key>\s*<true\s*\/>/u.test(helperPlist)) throw new Error('Sandbox helper must be LSUIElement')
}
console.log(`Agent Browser ${pkg.version} bundle check: OK (${helper.present ? 'helper built/present' : helper.reason})`)
