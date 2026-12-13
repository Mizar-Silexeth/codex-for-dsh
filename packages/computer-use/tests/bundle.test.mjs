import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { apply as applyGuard } from '../index.js'
import { staticToolCatalog } from '../browser-provider.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = path => readFileSync(join(root, path), 'utf8')

test('manifest declares an opt-in bundle with peer DSH and pinned Playwright dependencies', () => {
  const manifest = JSON.parse(read('package.json'))
  assert.equal(manifest.name, 'dsh-codex-computer-use')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  // DSH supplies these at its own version, so they are peer ranges, never pinned dependencies.
  for (const name of [
    '@deepseek-ai/dsh-computer-use',
    '@deepseek-ai/dsh-cua',
    '@deepseek-ai/dsh-browser-use',
    '@deepseek-ai/dsh-experimental-browser-use-runtime',
  ]) {
    assert.match(manifest.peerDependencies[name], />=\s*0\.2\.2-rc\.5/u, `${name} must be a peer range`)
    assert.equal(manifest.dependencies[name], undefined, `${name} must not be a hard dependency`)
  }
  assert.equal(manifest.dependencies['@playwright/mcp'], '0.0.80')
  assert.equal(manifest.optionalDependencies['@deepseek-ai/dsh-experimental-cua-macos'], '0.2.2-rc.5')
  assert.equal(manifest.exports['./browser-provider'], './browser-provider.js')
  assert.equal(manifest.exports['./codex-cua-facade'], './codex-cua-facade.js')
  assert.equal(manifest.exports['./ax-diff'], './ax-diff.js')
  assert.ok(manifest.files.includes('lazy-mcp.js'))
  assert.ok(manifest.files.includes('codex-cua-facade.js'))
  assert.ok(manifest.files.includes('ax-diff.js'))
  assert.ok(manifest.files.includes('THIRD_PARTY_NOTICES.md'))
  assert.equal(manifest.scripts?.preinstall, undefined)
  assert.equal(manifest.scripts?.install, undefined)
  assert.equal(manifest.scripts?.postinstall, undefined)
})

test('patch mounts PTC CUA, the guarded browser provider, and the safety guard', () => {
  const patch = read('cordis.patch.yml')
  for (const name of [
    'dsh-codex-computer-use',
    '@deepseek-ai/dsh-computer-use',
    'dsh-codex-computer-use/cua-provider',
    '@deepseek-ai/dsh-cua',
    '@deepseek-ai/dsh-browser-use',
    'dsh-codex-computer-use/browser-provider',
  ]) assert.ok(patch.includes(name), `missing ${name}`)
  assert.match(patch, /agentPreset:\s*ptc/)
  assert.match(patch, /requireSystemPointerApproval:\s*true/)
  assert.match(patch, /headless:\s*true/)
  assert.doesNotMatch(patch, /agentPreset:\s*false/)
  assert.doesNotMatch(patch, /stagehand|chrome-devtools|cua-driver|dsh-experimental-browser-use-playwright-mcp/)
})

test('guard denies server-side arbitrary code and local uploads', () => {
  const guard = read('index.js')
  assert.match(guard, /tools\.guard/)
  assert.match(guard, /browser_run_code_unsafe/)
  assert.match(guard, /browser_file_upload/)
  assert.match(guard, /COMPUTER_USE_TOOL_DENIED/)
})

test('guard registration returns denials only for unsafe browser tools', () => {
  let registered
  const ctx = {
    effect(factory) { return factory() },
    tools: {
      guard(fn) { registered = fn; return () => {} },
    },
  }
  applyGuard(ctx)
  assert.equal(typeof registered, 'function')
  assert.equal(registered({ name: 'mcp__playwright-mcp__browser_run_code_unsafe' })?.info?.code, 'COMPUTER_USE_TOOL_DENIED')
  assert.equal(registered({ name: 'mcp__playwright-mcp__browser_file_upload' })?.info?.code, 'COMPUTER_USE_TOOL_DENIED')
  assert.equal(registered({ name: 'mcp__playwright-mcp__browser_tabs' }), undefined)
})

test('browser provider adds the host sandbox workaround', () => {
  const provider = read('browser-provider.js')
  assert.match(provider, /--no-sandbox/)
  assert.match(provider, /--isolated/)
  assert.match(provider, /mountLazySessionMcp/)
  assert.match(provider, /staticToolCatalog/)
})

test('static browser catalog is complete and process-free', () => {
  const catalog = staticToolCatalog()
  assert.equal(catalog.length, 24)
  assert.ok(catalog.some(tool => tool.name === 'browser_navigate'))
  assert.ok(catalog.some(tool => tool.name === 'browser_tabs'))
  assert.ok(catalog.every(tool => tool.inputSchema.type === 'object'))
  assert.ok(catalog.every(tool => {
    const keys = Reflect.ownKeys(tool.inputSchema)
    return keys.every(key => typeof key === 'string'
      && Object.prototype.propertyIsEnumerable.call(tool.inputSchema, key))
  }), 'every static input schema must be enumerable plain JSON')
})

test('CUA launcher auto-discovers a helper, accepts an explicit pin, and uses direct server mode', () => {
  const config = JSON.parse(read('bin/cua-helper-config.json'))
  // A published bundle must never carry a machine-specific helper path.
  assert.equal(config.helperPath, '')
  assert.equal(config.helperPathEnv, 'DSH_CUA_HELPER_PATH')
  const launcher = read('bin/cua-helper-launcher.mjs')
  assert.match(launcher, /--ensure-shared/)
  assert.match(launcher, /--serve/)
  assert.match(launcher, /detached:\s*true/)
  assert.match(launcher, /process\.env\[helperPathEnv\]/u)
  assert.match(launcher, /Application Support.*Computer Use/us)
  assert.match(launcher, /dsh-experimental-cua-macos/u)
  assert.doesNotMatch(launcher, /["']\/Users\/|\/home\/[a-z]/u)
})

test('CUA provider manages a direct server process and performs the native handshake', () => {
  const provider = read('cua-provider.js')
  assert.match(provider, /owner\.subprocess\.spawn/)
  assert.match(provider, /'--serve'/)
  assert.match(provider, /type: 'hello'/)
  assert.match(provider, /ready\.runtimeKey !== runtimeKey/)
  assert.match(provider, /readyPath/)
  assert.match(provider, /isFreshFile/)
  assert.match(provider, /processIsAlive/)
  assert.match(provider, /connectCodexCua/)
  assert.match(provider, /apps', 'cli', 'package\.json'/)
  assert.match(provider, /resolvers/)
  assert.doesNotMatch(provider, /detached:\s*true/)
})

test('locales describe PTC, permissions, and limits', () => {
  for (const locale of ['en', 'zh']) {
    const data = JSON.parse(read(`locale/${locale}.json`))
    assert.ok(data.meta.title.length > 0)
    assert.ok(data.meta.description.length > 40)
  }
  const zh = read('locale/zh.json')
  assert.match(zh, /PTC/)
  assert.match(zh, /辅助功能/)
  assert.match(zh, /屏幕录制/)
  assert.match(zh, /不会持续录屏/)
})

test('packaged resources exist and contain no remote runtime URLs', () => {
  for (const path of ['index.js', 'browser-provider.js', 'lazy-mcp.js', 'cua-provider.js', 'codex-cua-facade.js', 'ax-diff.js', 'THIRD_PARTY_NOTICES.md', 'cordis.patch.yml', 'icon.svg', 'README.md', 'README.zh.md', 'locale/en.json', 'locale/zh.json', 'bin/cua-helper-launcher.mjs', 'bin/cua-helper-config.json']) {
    assert.ok(existsSync(join(root, path)), `missing ${path}`)
  }
  const combined = ['package.json', 'cordis.patch.yml', 'README.md', 'README.zh.md', 'locale/en.json', 'locale/zh.json'].map(read).join('\n')
  assert.doesNotMatch(combined, /https?:\/\/(?!github\.com)/)
})
