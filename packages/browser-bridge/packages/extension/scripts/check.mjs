import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const failures = []

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await walk(path))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

const files = await walk(root)
for (const file of files.filter(file => file.endsWith('.js') || file.endsWith('.mjs'))) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
  if (result.status !== 0) failures.push(`${file}: ${result.stderr || result.stdout}`)
}

for (const file of files.filter(file => file.endsWith('.json'))) {
  try {
    JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    failures.push(`${file}: ${error.message}`)
  }
}

const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
if (manifest.manifest_version !== 3) failures.push('manifest_version must be 3')
if (!Array.isArray(manifest.content_scripts) || manifest.content_scripts.length !== 0) failures.push('manifest must not declare static content scripts')
if (!Array.isArray(manifest.web_accessible_resources) || manifest.web_accessible_resources.length !== 0) failures.push('manifest must not expose web accessible resources')
const forbiddenPermissions = new Set(['tabs', 'cookies', 'history', 'bookmarks', 'downloads', 'tabGroups', 'management', 'webNavigation', 'declarativeNetRequest', 'proxy'])
for (const permission of manifest.permissions || []) {
  if (forbiddenPermissions.has(permission)) failures.push(`forbidden permission: ${permission}`)
}

if (failures.length > 0) {
  console.error(failures.join('\n'))
  process.exitCode = 1
} else {
  console.log(`node --check: ${files.filter(file => file.endsWith('.js') || file.endsWith('.mjs')).length} files OK`)
  console.log('manifest/security invariants: OK')
}
