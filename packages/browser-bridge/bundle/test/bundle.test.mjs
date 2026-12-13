import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = new URL('../../', import.meta.url)
const bundle = new URL('../', import.meta.url)

async function json(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

test('bundle manifest exposes a self-contained provider entry and patch', async () => {
  const manifest = await json(new URL('package.json', bundle))
  assert.equal(manifest.name, 'dsh-browser-bridge-bundle')
  assert.equal(manifest.private, true)
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.deepEqual(manifest.dsh.bundle.platforms, ['darwin'])
  assert.equal(manifest.main, './lib/provider.js')
  assert.equal(manifest.exports['.'], './lib/provider.js')
  assert.equal(manifest.dependencies, undefined)
  assert.equal(manifest.scripts?.prepare, undefined)
  assert.equal(manifest.scripts?.install, undefined)
  assert.equal(manifest.scripts?.postinstall, undefined)
  await access(new URL(manifest.dsh.bundle.patch, bundle))
  await access(new URL(manifest.main, bundle))
})

test('bundle patch installs only the provider disabled by default', async () => {
  const patch = await readFile(new URL('cordis.patch.yml', bundle), 'utf8')
  assert.doesNotMatch(patch, /browser-bridge-registry|@deepseek-ai\/dsh-browser-use/u)
  assert.match(patch, /id:\s*browser-bridge-provider/)
  assert.match(patch, /name:\s*['"]dsh-browser-bridge-bundle['"]/)
  assert.match(patch, /enabled:\s*false/)
  assert.doesNotMatch(patch, /localOnlyTrust:\s*true/)
})

test('bundle display metadata and detail document are packaged', async () => {
  for (const language of ['en', 'zh']) {
    const locale = await json(new URL(`locale/${language}.json`, bundle))
    assert.equal(typeof locale.meta.title, 'string')
    assert.ok(locale.meta.title.length > 0)
    assert.equal(typeof locale.meta.description, 'string')
    assert.ok(locale.meta.description.length > 0)
    assert.equal(locale.meta.detail, 'docs/DETAIL.md')
    await access(new URL(locale.meta.detail, bundle))
  }
  const icon = await readFile(new URL('icon.svg', bundle), 'utf8')
  assert.match(icon, /<svg[\s>]/u)
  assert.ok(icon.length < 256 * 1024)
})

test('bundle runtime metadata has no network, telemetry, or self-update entry points', async () => {
  const manifest = await json(new URL('package.json', bundle))
  const patch = await readFile(new URL('cordis.patch.yml', bundle), 'utf8')
  // Provenance metadata is not a runtime entry point: only pages of this very repository are allowed.
  const { repository, homepage, bugs, ...runtimeManifest } = manifest
  const ownRepository = /^https:\/\/github\.com\/Mizar-Silexeth\/codex-for-dsh(\/issues|#readme)?$/u
  for (const url of [repository?.url?.replace(/^git\+/, '').replace(/\.git$/, ''), homepage, bugs?.url].filter(Boolean)) {
    assert.match(url, ownRepository, `provenance URL must point at this repository only: ${url}`)
  }
  const runtime = `${JSON.stringify(runtimeManifest)}\n${patch}`
  assert.doesNotMatch(runtime, /https?:\/\//u)
  assert.doesNotMatch(runtime, /fetch\s*\(|sendBeacon\s*\(|posthog|sentry|checkForUpdates|selfReload/u)
  assert.match(fileURLToPath(root), /packages\/browser-bridge\/?$/u)
})
