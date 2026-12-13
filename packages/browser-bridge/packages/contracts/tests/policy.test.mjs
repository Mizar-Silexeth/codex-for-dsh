import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ERROR_CODES,
  evaluateOrigin,
  evaluateRedirectChain,
  exactOriginMatches,
  grantAllowsAction,
  isCanonicalOrigin,
  normalizeOrigin,
} from '../src/index.ts'
import { NOW, originGrant } from './helpers.mjs'

test('normalizeOrigin canonicalizes scheme host IDNA and default ports', () => {
  assert.equal(normalizeOrigin('HTTPS://EXAMPLE.COM:443/a?b=c#d'), 'https://example.com')
  assert.equal(normalizeOrigin('http://example.com:80/path'), 'http://example.com')
  assert.equal(normalizeOrigin('https://bücher.example/path'), 'https://xn--bcher-kva.example')
  assert.equal(normalizeOrigin('https://example.com:8443/path'), 'https://example.com:8443')
  assert.equal(isCanonicalOrigin('https://example.com'), true)
  assert.equal(isCanonicalOrigin('https://EXAMPLE.com'), false)
})

test('normalizeOrigin rejects credentials malformed input and non-HTTP origins', () => {
  for (const value of [
    'file:///tmp/a',
    'data:text/html,hello',
    'blob:https://example.com/id',
    'chrome-extension://abc/page.html',
    'about:blank',
    'null',
    'https://user:pass@example.com',
    ' https://example.com',
    'https://example.com\n',
    'not a url',
  ]) {
    assert.equal(normalizeOrigin(value), null, value)
  }
})

test('origin matching is exact and never suffix-based', () => {
  assert.equal(exactOriginMatches('https://example.com', 'https://EXAMPLE.com:443/path'), true)
  assert.equal(exactOriginMatches('https://example.com', 'https://sub.example.com'), false)
  assert.equal(exactOriginMatches('https://example.com', 'https://example.com.evil.test'), false)
  assert.equal(exactOriginMatches('https://example.com', 'http://example.com'), false)
})

test('evaluateOrigin allows only active grants with the requested capability', () => {
  const grants = [originGrant()]
  assert.equal(evaluateOrigin('https://example.com/path', 'read', grants, NOW).kind, 'allow')
  assert.equal(evaluateOrigin('https://example.com', 'navigate', grants, NOW).kind, 'ask')
  assert.equal(evaluateOrigin('https://example.com', 'read', [originGrant({ expiresAt: NOW })], NOW).kind, 'ask')
  assert.equal(evaluateOrigin('https://example.com', 'read', [originGrant({ policyVersion: 2 })], NOW).kind, 'ask')
})

test('evaluateOrigin fails closed for illegal and blocklisted origins', () => {
  const grants = [originGrant()]
  const illegal = evaluateOrigin('file:///tmp/a', 'read', grants, NOW)
  assert.equal(illegal.kind, 'deny')
  assert.equal(illegal.code, ERROR_CODES.ORIGIN_DENIED)
  const blocked = evaluateOrigin('https://example.com', 'read', grants, NOW, ['https://example.com'])
  assert.equal(blocked.kind, 'deny')
  assert.equal(blocked.code, ERROR_CODES.POLICY_DENIED)
})

test('redirect chains re-check every hop and stop at the first failure', () => {
  const grants = [originGrant(), originGrant({ grantId: 'grant-2', origin: 'https://two.example' })]
  const allowed = evaluateRedirectChain([
    'https://example.com/start',
    'https://example.com/next',
    'https://two.example/final',
  ], 'read', grants, NOW)
  assert.equal(allowed.kind, 'allow')
  assert.equal(allowed.normalizedOrigin, 'https://two.example')

  const ask = evaluateRedirectChain([
    'https://example.com/start',
    'https://unapproved.example/final',
  ], 'read', grants, NOW)
  assert.equal(ask.kind, 'ask')
  assert.match(ask.reason, /hop 2/)

  const deny = evaluateRedirectChain([
    'https://example.com/start',
    'file:///etc/passwd',
  ], 'read', grants, NOW)
  assert.equal(deny.kind, 'deny')
  assert.equal(deny.code, ERROR_CODES.ORIGIN_DENIED)
})

test('grantAllowsAction enforces policy version expiry capability and scope', () => {
  assert.equal(grantAllowsAction(originGrant(), 'read', NOW), true)
  assert.equal(grantAllowsAction(originGrant(), 'upload', NOW), false)
  assert.equal(grantAllowsAction(originGrant({ scope: 'approval-once', singleUse: false }), 'read', NOW), false)
  assert.equal(grantAllowsAction(originGrant({ scope: 'approval-once', singleUse: true }), 'read', NOW), false)
  assert.equal(grantAllowsAction(originGrant({ policyVersion: 2 }), 'read', NOW, 2), true)
  assert.equal(grantAllowsAction(originGrant({ policyVersion: 0 }), 'read', NOW), false)
})
