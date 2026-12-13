import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createUserShareGrant,
  evaluateOrigin,
  evaluateRedirectChain,
  exactOriginMatches,
  normalizeOrigin,
  requireOrigin,
} from '../src/origin-policy.js'
import { BridgeError } from '../src/errors.js'

const now = 1_000_000
const grant = {
  grantId: 'g1',
  origin: 'https://example.com',
  capabilities: ['read', 'interact'],
  scope: 'user-persistent',
  createdAt: now - 100,
  expiresAt: now + 1000,
  singleUse: false,
  policyVersion: 1,
}

test('normalizeOrigin canonicalizes default ports and rejects ambiguous input', () => {
  assert.equal(normalizeOrigin('https://EXAMPLE.com:443/path?q=1#x'), 'https://example.com')
  assert.equal(normalizeOrigin('http://example.com:80'), 'http://example.com')
  assert.equal(normalizeOrigin('http://example.com:8080'), 'http://example.com:8080')
  assert.equal(normalizeOrigin('https://user:pass@example.com'), null)
  assert.equal(normalizeOrigin('file:///tmp/a'), null)
  assert.equal(normalizeOrigin(' https://example.com'), null)
  assert.equal(normalizeOrigin('https://*.example.com'), null)
})

test('origin matching is exact and never suffix-based', () => {
  assert.equal(exactOriginMatches('https://example.com', 'https://example.com:443'), true)
  assert.equal(exactOriginMatches('https://example.com', 'https://sub.example.com'), false)
  assert.equal(exactOriginMatches('https://example.com', 'http://example.com'), false)
})

test('deny wins over allow and expired grants ask again', () => {
  assert.equal(evaluateOrigin('https://example.com', 'read', [grant], [], now).kind, 'allow')
  assert.equal(evaluateOrigin('https://example.com', 'read', [grant], ['https://example.com'], now).kind, 'deny')
  assert.equal(evaluateOrigin('https://example.com', 'read', [grant], [], grant.expiresAt).kind, 'ask')
  assert.equal(evaluateOrigin('https://example.com', 'screenshot', [grant], [], now).kind, 'ask')
})

test('redirect chain validates every hop', () => {
  assert.equal(evaluateRedirectChain([
    'https://example.com/start',
    'https://example.com/next',
  ], 'navigate', [{ ...grant, capabilities: ['navigate'] }], [], now), 'https://example.com')
  assert.throws(() => evaluateRedirectChain([
    'https://example.com/start',
    'https://other.example/end',
  ], 'navigate', [{ ...grant, capabilities: ['navigate'] }], [], now), BridgeError)
})

test('user share cannot grant P2 capabilities', () => {
  const created = createUserShareGrant({ origin: 'https://example.com', capabilities: ['read', 'interact'], now })
  assert.equal(created.origin, 'https://example.com')
  assert.equal(created.singleUse, false)
  assert.throws(() => createUserShareGrant({ origin: 'https://example.com', capabilities: ['upload'], now }), BridgeError)
})

test('requireOrigin fails closed with stable error codes', () => {
  assert.throws(() => requireOrigin('https://other.example', 'read', [grant], [], now), error => error.code === 'ORIGIN_GRANT_REQUIRED')
  assert.throws(() => requireOrigin('https://example.com', 'read', [grant], ['https://example.com'], now), error => error.code === 'POLICY_DENIED')
})
