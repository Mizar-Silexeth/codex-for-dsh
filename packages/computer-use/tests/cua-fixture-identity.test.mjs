import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installCuaHelper } from './fixtures/install-cua-helper.mjs'

// installCuaHelper codesigns the ad-hoc fixture app with /usr/bin/codesign,
// which exists only on macOS; on Linux/CI the honest outcome is a printed skip
// (this fixture is a macOS-only CUA helper identity, not a portable contract).
const codesignSkip = process.platform === 'darwin'
  ? false
  : `requires macOS: /usr/bin/codesign is not available on ${process.platform}`

test('each installed native fixture gets a unique runtime identity', { skip: codesignSkip }, async t => {
  const firstRoot = await mkdtemp(join(tmpdir(), 'cua-fixture-a-'))
  const secondRoot = await mkdtemp(join(tmpdir(), 'cua-fixture-b-'))
  t.after(async () => {
    await rm(firstRoot, { recursive: true, force: true })
    await rm(secondRoot, { recursive: true, force: true })
  })
  const firstPath = await installCuaHelper(firstRoot)
  const secondPath = await installCuaHelper(secondRoot)
  const first = await readFile(firstPath)
  const second = await readFile(secondPath)
  const runtimeKey = bytes => createHash('sha256').update(bytes).digest('hex')
  assert.notEqual(runtimeKey(first), runtimeKey(second), 'parallel fixtures must not share a Unix socket path')
  assert.match(first.toString(), /^#!\/usr\/bin\/env node/)
  assert.match(first.toString(), /\/\/ Fixture run: [0-9a-f-]{36}\n$/)
})
