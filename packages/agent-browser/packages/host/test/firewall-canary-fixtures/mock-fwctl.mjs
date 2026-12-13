#!/usr/bin/env node
import fs from 'node:fs'

const args = process.argv.slice(2)
const command = args[0]
if (process.env.FIREWALL_FIXTURE_FWCTL_FAIL === command) {
  console.log(JSON.stringify({ valid: false, error: `fixture forced ${command} failure` }))
  process.exit(1)
}
if (command === 'status') {
  if (process.env.FIREWALL_FIXTURE_FWCTL_INVALID_STATUS === '1') {
    console.log(JSON.stringify({ valid: true }))
    process.exit(0)
  }
  console.log(JSON.stringify({
    valid: true,
    anchor: 'com.apple/dsh-agent-browser',
    pfEnabled: true,
    anchors: ['com.apple/*', 'com.apple/dsh-agent-browser'],
    mainRulesReference: true,
    anchorReferenced: true,
    rules: ['fixture'],
    slots: [{ id: args[1] ?? 'ab-00', valid: true }],
  }))
} else if (command === 'validate') {
  console.log(JSON.stringify({ valid: true, anchor: 'com.apple/dsh-agent-browser', slotCount: 2 }))
} else if (command === 'check-slot') {
  const id = args[1]
  if (!id) process.exit(64)
  let manifest = { slots: [] }
  try {
    manifest = JSON.parse(fs.readFileSync(process.env.FIREWALL_FIXTURE_MANIFEST, 'utf8'))
  } catch {
    // The generic success shape is enough for fixture orchestration tests.
  }
  const slot = manifest.slots.find(entry => entry.id === id)
  if (!slot) {
    console.log(JSON.stringify({ valid: false, error: 'unknown fixture slot' }))
    process.exit(1)
  }
  console.log(JSON.stringify({ valid: true, slot, checks: { fixture: true } }))
} else {
  console.error('usage: mock-fwctl status|validate|check-slot <id>')
  process.exit(64)
}
