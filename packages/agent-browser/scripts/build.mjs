import { execFileSync } from 'node:child_process'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureHelperApp } from './helper-app.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const toolsRequire = createRequire(join(root, 'packages', 'tools', 'package.json'))
const { build } = toolsRequire('esbuild')

execFileSync('npm', ['--prefix', join(root, 'packages', 'tools'), 'run', 'build'], { stdio: 'inherit' })

await build({
  entryPoints: [join(root, 'packages', 'host', 'index.js')],
  outfile: join(root, 'packages', 'host', 'index-final.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  packages: 'external',
  logLevel: 'info',
})

await build({
  entryPoints: [join(root, 'packages', 'tools', 'dist', 'index.js')],
  outfile: join(root, 'packages', 'tools', 'dist', 'index-final.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  packages: 'external',
  logLevel: 'info',
})

const source = readFileSync(join(root, 'packages', 'client', 'index.js'), 'utf8')
writeFileSync(join(root, 'packages', 'client', 'client.js'), `(function () {\n'use strict';\n${source.replace(/^export /gm, '')}\n})();\n`)
copyFileSync(join(root, 'packages', 'client', 'client.js'), join(root, 'client.js'))

const helper = ensureHelperApp()
if (helper.built) console.log('SandboxChromiumHelper built from source (build.sh)')
else if (!helper.present) console.log(`SandboxChromiumHelper: ${helper.reason}`)
console.log('Agent Browser final artifacts assembled')
