import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

// The release audit must follow README content, not fixed line numbers. Adding
// an unrelated paragraph must not make correct firewall claims look absent.
test('documentation audit survives unrelated README line insertions', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-for-dsh-audit-test-'))
  // Keep the disposable checkout for inspection. This host forbids deletion;
  // the test must not introduce a cleanup side effect that the product lacks.
  t.diagnostic(`audit fixture retained at ${tmp}`)
  execFileSync('git', ['clone', '--quiet', '--shared', repo, tmp], { stdio: 'pipe' })
  for (const rel of [
    'README.md',
    'scripts/audit-diff.mjs',
    'packages/agent-browser/packages/host/index.js',
    'packages/agent-browser/packages/tools/src/config.ts',
    'packages/agent-browser/cordis.patch.yml',
    'AUDIT-EVIDENCE/measured-test-counts.json',
  ]) {
    const dst = path.join(tmp, rel)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(path.join(repo, rel), dst)
  }
  const readme = path.join(tmp, 'README.md')
  fs.writeFileSync(readme, `${fs.readFileSync(readme, 'utf8')}\nUnrelated release note.\n`)
  const result = execFileSync(process.execPath, ['scripts/audit-diff.mjs'], {
    cwd: tmp,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert.match(result, /MISS=0/u)
})
