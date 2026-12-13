import test from 'node:test'
import assert from 'node:assert/strict'
import { captureSnapshot, requireSnapshot, requireSnapshotNode } from '../src/snapshot.js'
import { ERROR_CODES } from '../src/errors.js'

function fakeCdp() {
  return {
    async send(method, params) {
      if (method === 'Accessibility.getFullAXTree') {
        return { nodes: [
          { role: { value: 'button' }, name: { value: 'Submit' }, backendDOMNodeId: 1 },
          { role: { value: 'textbox' }, name: { value: 'Password' }, value: { value: 'secret' }, backendDOMNodeId: 2 },
          { role: { value: 'generic' }, name: { value: 'hidden' }, backendDOMNodeId: 3, ignored: true },
        ] }
      }
      if (method === 'DOM.describeNode') {
        if (params.backendNodeId === 2) return { node: { attributes: ['type', 'password'] } }
        return { node: { attributes: ['role', 'button'] } }
      }
      if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 10, 0, 10, 20, 0, 20] } }
      throw new Error(`Unexpected CDP method ${method}`)
    },
  }
}

test('snapshot combines AX semantics with DOM bounds and redacts credentials', async () => {
  const session = {
    sessionId: 'session-1',
    targetId: 'target-1',
    generation: 2,
    cdpSessionId: 'cdp-1',
    revision: 3,
    fence: 4,
    status: { origin: 'https://example.com', url: 'https://example.com', title: 'Example' },
    snapshotCounter: 0,
  }
  const snapshot = await captureSnapshot(fakeCdp(), session, { now: 1000 })
  assert.equal(snapshot.nodes.length, 2)
  assert.equal(snapshot.nodes[0].role, 'button')
  assert.equal(snapshot.nodes[1].credential, true)
  assert.equal(snapshot.nodes[1].name, '<redacted>')
  assert.equal(snapshot.nodes[1].value, undefined)
  assert.equal(snapshot.revision, 3)
  assert.equal(snapshot.fence, 4)
  assert.equal(snapshot.sessionId, 'session-1')
  assert.equal(snapshot.targetId, 'target-1')
  assert.equal(snapshot.generation, 2)
  assert.equal(requireSnapshotNode(session.snapshot, 'n1').backendNodeId, 1)
})

test('snapshot commands reject stale revision, fence and expiry', async () => {
  const snapshot = {
    snapshotId: 's1', sessionId: 'session-1', targetId: 'target-1', generation: 1, revision: 1, fence: 1, expiresAt: 1001, nodeMap: new Map(),
  }
  const session = { sessionId: 'session-1', targetId: 'target-1', generation: 1, snapshot }
  const binding = { snapshotId: 's1', sessionId: 'session-1', targetId: 'target-1', generation: 1, revision: 1, fence: 1 }
  assert.equal(requireSnapshot(session, binding, 1000), snapshot)
  assert.throws(() => requireSnapshot(session, { ...binding, revision: 2 }, 1000), { code: ERROR_CODES.STALE_SNAPSHOT })
  assert.throws(() => requireSnapshot(session, { ...binding, generation: 2 }, 1000), { code: ERROR_CODES.STALE_SNAPSHOT })
  assert.throws(() => requireSnapshot(session, binding, 1002), { code: ERROR_CODES.STALE_SNAPSHOT })
})
