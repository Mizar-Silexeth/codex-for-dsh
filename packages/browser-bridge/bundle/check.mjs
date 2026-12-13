import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'

const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
assert.equal(manifest.name, 'dsh-browser-bridge-bundle')
assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
assert.deepEqual(manifest.dsh?.bundle?.platforms, ['darwin'])
assert.equal(manifest.main, './lib/provider.js')
assert.equal(manifest.exports?.['.'], './lib/provider.js')
assert.equal(manifest.dependencies, undefined)
for (const script of ['prepare', 'install', 'postinstall']) assert.equal(manifest.scripts?.[script], undefined)

const patch = await readFile(new URL('./cordis.patch.yml', import.meta.url), 'utf8')
assert.doesNotMatch(patch, /browser-bridge-registry|@deepseek-ai\/dsh-browser-use/u)
assert.match(patch, /id:\s*browser-bridge-provider/u)
assert.match(patch, /name:\s*['"]dsh-browser-bridge-bundle['"]/u)
assert.match(patch, /enabled:\s*false/u)
assert.doesNotMatch(patch, /localOnlyTrust:\s*true/u)

for (const language of ['en', 'zh']) {
  const locale = JSON.parse(await readFile(new URL(`./locale/${language}.json`, import.meta.url), 'utf8'))
  assert.ok(locale.meta?.title)
  assert.ok(locale.meta?.description)
  assert.equal(locale.meta?.detail, 'docs/DETAIL.md')
  await access(new URL(`./${locale.meta.detail}`, import.meta.url))
}
await access(new URL('./icon.svg', import.meta.url))
await access(new URL('./lib/provider.js', import.meta.url))

console.log('bundle metadata check: ok')
