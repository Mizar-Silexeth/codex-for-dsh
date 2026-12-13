import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateSnapshot } from '../src/validation.js'

test('snapshot validation preserves Host blocked-node markers', () => {
  const snapshot = validateSnapshot({
    snapshotId: 'snapshot-1',
    sessionId: 'session-1',
    targetId: 'target-1',
    generation: 1,
    revision: 1,
    fence: 1,
    url: 'https://example.com/',
    title: 'Example',
    nodes: [{ nodeId: 'n1', role: 'button', name: 'Upload', credential: false, blocked: true }],
    truncated: false,
  })
  assert.equal(snapshot.nodes[0]?.blocked, true)
})
