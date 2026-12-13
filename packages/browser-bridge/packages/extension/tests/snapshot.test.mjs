import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertSnapshot,
  createPageSnapshot,
  isCredentialNode,
  renderVisibleDom,
  sanitizeSnapshotNodes,
} from '../src/snapshot.js'
import { LIMITS } from '../src/constants.js'

const now = 1_000_000
const lease = { leaseId: 'lease-1', fence: 3 }

test('credential fields are recognized and redacted', () => {
  assert.equal(isCredentialNode({ role: 'textbox', attributes: { type: 'password' } }), true)
  assert.equal(isCredentialNode({ role: 'textbox', name: 'Email address' }), true)
  assert.equal(isCredentialNode({ role: 'button', name: 'Submit' }), false)
  const { nodes } = sanitizeSnapshotNodes([{
    nodeId: 'n1',
    role: 'textbox',
    name: 'Password',
    value: 'super-secret',
    attributes: { type: 'password', name: 'password' },
    frameId: '0',
  }])
  assert.equal(nodes[0].credential, true)
  assert.equal(nodes[0].name, undefined)
  assert.equal(nodes[0].value, undefined)
  assert.equal(nodes[0].attributes?.type, undefined)
})

test('ordinary editable values are not returned', () => {
  const { nodes } = sanitizeSnapshotNodes([{ nodeId: 'n1', role: 'textbox', name: 'Search', value: 'private query', frameId: '0' }])
  assert.equal(nodes[0].value, undefined)
  assert.equal(nodes[0].name, 'Search')
})

test('visible DOM renderer escapes untrusted text', () => {
  const rendered = renderVisibleDom([{ nodeId: 'n1', role: 'button', name: '<script>&"', credential: false }])
  assert.match(rendered.text, /&lt;script&gt;&amp;&quot;/)
  assert.doesNotMatch(rendered.text, /<script>/)
})

test('snapshot node and character budgets are enforced', () => {
  const inputs = Array.from({ length: 300 }, (_, index) => ({ nodeId: `n${index}`, role: 'button', name: 'x'.repeat(200), frameId: '0' }))
  const nodeLimited = sanitizeSnapshotNodes(inputs, { maxSnapshotNodes: 10, maxSnapshotChars: 20_000 })
  assert.equal(nodeLimited.nodes.length, 10)
  assert.equal(nodeLimited.truncated, true)
  const charLimited = sanitizeSnapshotNodes(inputs, { maxSnapshotNodes: 10, maxSnapshotChars: 500 })
  assert.ok(charLimited.nodes.length < 10)
  assert.equal(charLimited.truncated, true)
})

test('page snapshot binds identity and expires', () => {
  const snapshot = createPageSnapshot({
    lease,
    origin: 'https://example.com',
    documentKey: 'doc-1',
    loaderId: 'loader-1',
    nodes: [{ nodeId: 'n1', role: 'button', name: 'OK', frameId: '0' }],
    now,
    ttlMs: 5_000,
  })
  assert.equal(snapshot.leaseId, 'lease-1')
  assert.equal(snapshot.fence, 3)
  assert.equal(assertSnapshot(snapshot, { snapshotId: snapshot.snapshotId, leaseId: 'lease-1', fence: 3 }, now), snapshot)
  assert.throws(() => assertSnapshot(snapshot, { snapshotId: snapshot.snapshotId, leaseId: 'lease-1', fence: 3 }, now + 5_001), error => error.code === 'SNAPSHOT_EXPIRED')
})

test('default limits match the architecture contract', () => {
  assert.equal(LIMITS.maxSnapshotNodes, 200)
  assert.equal(LIMITS.maxSnapshotChars, 20_000)
  assert.equal(LIMITS.maxAssetBytes, 32 * 1024 * 1024)
})
