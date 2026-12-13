import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const providerRequire = createRequire(join(root, 'packages/provider/package.json'))
const esbuild = providerRequire('esbuild')
const outfile = join(root, 'bundle/lib/provider.js')
const options = {
  entryPoints: [join(root, 'packages/provider/src/index.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  external: ['@deepseek-ai/*'],
  legalComments: 'none',
  logLevel: 'silent',
}

if (process.argv.includes('--check')) {
  const result = await esbuild.build({ ...options, write: false })
  const built = result.outputFiles.find(file => file.path === outfile)?.text
  assert.equal(typeof built, 'string', 'esbuild did not return the provider bundle')
  const current = await readFile(outfile, 'utf8').catch(() => undefined)
  assert.equal(current, built, 'bundle/lib/provider.js is stale; run npm --workspace dsh-browser-bridge-bundle run build')
  console.log('bundle build check: ok')
} else {
  await mkdir(dirname(outfile), { recursive: true })
  await esbuild.build(options)
  const bytes = await readFile(outfile)
  assert.ok(bytes.length > 0, 'provider bundle is empty')
  await writeFile(join(dirname(outfile), 'BUILD.json'), `${JSON.stringify({
    entry: 'packages/provider/src/index.ts',
    outfile: 'bundle/lib/provider.js',
    format: 'esm',
    platform: 'node',
    target: 'node22',
    external: ['@deepseek-ai/*'],
  }, null, 2)}\n`)
  console.log(`bundle build: ok (${bytes.length} bytes)`)
}
