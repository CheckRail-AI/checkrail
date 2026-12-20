import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5433/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { signDeviceAccessToken, verifyDeviceAccessToken, hashRefreshToken } = await import(
  '../src/lib/tokens.js'
)

const claims = { sub: 'member_1', org: 'org_1', tid: 'token_1', did: null }

describe('device access JWT', () => {
  it('round-trips claims', () => {
    const token = signDeviceAccessToken(claims)
    const verified = verifyDeviceAccessToken(token)
    assert.ok(verified)
    assert.equal(verified.sub, 'member_1')
    assert.equal(verified.org, 'org_1')
    assert.equal(verified.tid, 'token_1')
    assert.equal(verified.did, null)
  })

  it('rejects an expired token', () => {
    const past = Math.floor(Date.now() / 1000) - 3600
    const token = signDeviceAccessToken(claims, past)
    assert.equal(verifyDeviceAccessToken(token), null)
  })

  it('rejects a tampered payload', () => {
    const token = signDeviceAccessToken(claims)
    const [header, payload, sig] = token.split('.')
    const forged = JSON.parse(Buffer.from(payload, 'base64url').toString())
    forged.org = 'org_2'
    const tampered = `${header}.${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${sig}`
    assert.equal(verifyDeviceAccessToken(tampered), null)
  })

  it('rejects garbage', () => {
    assert.equal(verifyDeviceAccessToken('abc'), null)
    assert.equal(verifyDeviceAccessToken('a.b.c'), null)
  })
})

describe('refresh token hashing', () => {
  it('is deterministic and not the identity function', () => {
    assert.equal(hashRefreshToken('tok'), hashRefreshToken('tok'))
    assert.notEqual(hashRefreshToken('tok'), 'tok')
  })
})
