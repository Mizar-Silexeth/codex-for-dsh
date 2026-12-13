import test from 'node:test'
import assert from 'node:assert/strict'
import {
  navigationActionHash,
  originOf,
  parseClientMessage,
  validateApprovalToken,
  validateInputEvent,
  validateNavigationUrl,
} from '../src/protocol.js'
import { ERROR_CODES, HostError } from '../src/errors.js'

test('originOf canonicalizes HTTP(S) and rejects unsafe schemes', () => {
  assert.equal(originOf('HTTPS://EXAMPLE.COM:443/a?b=c'), 'https://example.com')
  assert.equal(originOf('http://example.com:80/path'), 'http://example.com')
  assert.equal(originOf('file:///tmp/a'), null)
  assert.equal(originOf('https://user:pass@example.com'), null)
})

test('navigation blocks credentials, non-HTTP schemes and the DSH origin', () => {
  assert.throws(() => validateNavigationUrl('file:///etc/passwd'), { code: ERROR_CODES.ORIGIN_DENIED })
  assert.throws(() => validateNavigationUrl('https://user:pass@example.com'), { code: ERROR_CODES.ORIGIN_DENIED })
  assert.throws(() => validateNavigationUrl('https://dsh.local/app', ['https://dsh.local']), { code: ERROR_CODES.NAVIGATION_BLOCKED })
  assert.deepEqual(validateNavigationUrl('https://example.com/a'), { url: 'https://example.com/a', origin: 'https://example.com' })
})

test('approval token binds session, origin and action hash', () => {
  const sessionId = 'session-1'
  const origin = 'https://example.com'
  const token = {
    approvalRequestId: 'approval-1',
    sessionId,
    origin,
    actionHash: navigationActionHash(sessionId, origin),
    nonce: 'nonce-1234567890',
    expiresAt: Date.now() + 60_000,
    singleUse: true,
  }
  assert.equal(validateApprovalToken(token, { sessionId, origin }).approvalRequestId, 'approval-1')
  assert.throws(() => validateApprovalToken({ ...token, sessionId: 'other' }, { sessionId, origin }), { code: ERROR_CODES.APPROVAL_MISMATCH })
  assert.throws(() => validateApprovalToken({ ...token, actionHash: 'sha256:bad' }, { sessionId, origin }), { code: ERROR_CODES.APPROVAL_MISMATCH })
})

test('client protocol supports hello, navigation, history, input and frame ack', () => {
  assert.deepEqual(parseClientMessage({ type: 'hello', sessionId: 's1' }), { type: 'hello', sessionId: 's1' })
  assert.deepEqual(parseClientMessage({ type: 'back', sessionId: 's1' }), { type: 'back', sessionId: 's1' })
  assert.deepEqual(parseClientMessage({ type: 'forward', sessionId: 's1' }), { type: 'forward', sessionId: 's1' })
  assert.deepEqual(parseClientMessage({ type: 'takeControl', sessionId: 's1' }), { type: 'takeControl', sessionId: 's1' })
  assert.deepEqual(parseClientMessage({ type: 'resumeAgent', sessionId: 's1' }), { type: 'resumeAgent', sessionId: 's1' })
  assert.deepEqual(parseClientMessage({ type: 'frameAck', sessionId: 's1', frameId: 'f1' }), { type: 'frameAck', sessionId: 's1', frameId: 'f1' })
  assert.throws(() => parseClientMessage({ type: 'rawCdp', method: 'Page.navigate' }), { code: ERROR_CODES.INVALID_ARGUMENT })
})

test('input validation rejects malformed coordinates and unsupported events', () => {
  assert.deepEqual(validateInputEvent({ kind: 'mouse', action: 'click', x: 10, y: 20, button: 'left' }), {
    kind: 'mouse', action: 'click', x: 10, y: 20, button: 'left', clickCount: 1, modifiers: 0,
  })
  assert.deepEqual(validateInputEvent({ kind: 'mouse', action: 'move', x: 10, y: 20, button: 'left', buttons: 0, clickCount: 0 }), {
    kind: 'mouse', action: 'move', x: 10, y: 20, button: 'none', buttons: 0, clickCount: 0, modifiers: 0,
  })
  assert.deepEqual(validateInputEvent({ kind: 'text', text: 'hello' }), { kind: 'text', text: 'hello' })
  assert.throws(() => validateInputEvent({ kind: 'mouse', action: 'click', x: -1, y: 20 }), { code: ERROR_CODES.INVALID_ARGUMENT })
  assert.throws(() => validateInputEvent({ kind: 'file', path: '/etc/passwd' }), { code: ERROR_CODES.INVALID_ARGUMENT })
})
