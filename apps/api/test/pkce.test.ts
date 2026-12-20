import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import {
  isAllowedRedirectUri,
  randomToken,
  sha256base64url,
  verifyPkceS256,
} from '../src/lib/pkce.js'

describe('PKCE S256', () => {
  it('accepts a matching verifier/challenge pair', () => {
    const verifier = randomToken(32)
    const challenge = sha256base64url(verifier)
    assert.equal(verifyPkceS256(verifier, challenge), true)
  })

  it('rejects a wrong verifier', () => {
    const challenge = sha256base64url(randomToken(32))
    assert.equal(verifyPkceS256(randomToken(32), challenge), false)
  })

  it('matches the RFC 7636 appendix B test vector', () => {
    // https://datatracker.ietf.org/doc/html/rfc7636#appendix-B
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    assert.equal(verifyPkceS256(verifier, challenge), true)
  })
})

describe('redirect_uri allowlist (RFC 8252 loopback)', () => {
  it('allows loopback http', () => {
    assert.equal(isAllowedRedirectUri('http://127.0.0.1:51723/callback'), true)
    assert.equal(isAllowedRedirectUri('http://localhost:8080/cb'), true)
  })

  it('rejects everything else', () => {
    assert.equal(isAllowedRedirectUri('https://evil.example.com/callback'), false)
    assert.equal(isAllowedRedirectUri('http://192.168.1.5/callback'), false)
    assert.equal(isAllowedRedirectUri('myapp://callback'), false)
    assert.equal(isAllowedRedirectUri('not a url'), false)
    assert.equal(isAllowedRedirectUri('http://user@127.0.0.1:8080/callback'), false)
    assert.equal(isAllowedRedirectUri('http://user:pass@localhost:8080/callback'), false)
    assert.equal(isAllowedRedirectUri('http://127.0.0.1:8080/callback#fragment'), false)
  })
})
