import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  validatePlatformBootstrapEnv,
  validatePlatformBootstrapSecret,
  vendorOrgSlugCandidates,
} from '../src/lib/platform-bootstrap.js'

describe('validatePlatformBootstrapEnv', () => {
  it('allows cloud with configured secret', () => {
    assert.deepEqual(
      validatePlatformBootstrapEnv({
        deploymentMode: 'cloud',
        configuredSecret: 'sekret',
      }),
      { ok: true, configuredSecret: 'sekret' },
    )
  })

  it('rejects self-hosted', () => {
    const result = validatePlatformBootstrapEnv({
      deploymentMode: 'self_hosted',
      configuredSecret: 'sekret',
    })
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.status, 404)
  })

  it('rejects when secret not configured', () => {
    const result = validatePlatformBootstrapEnv({
      deploymentMode: 'cloud',
    })
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.status, 503)
  })
})

describe('validatePlatformBootstrapSecret', () => {
  it('allows matching secret', () => {
    assert.deepEqual(
      validatePlatformBootstrapSecret({
        configuredSecret: 'sekret',
        providedSecret: 'sekret',
      }),
      { ok: true },
    )
  })

  it('rejects wrong secret', () => {
    const result = validatePlatformBootstrapSecret({
      configuredSecret: 'sekret',
      providedSecret: 'wrong',
    })
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.status, 403)
  })

  it('rejects missing secret', () => {
    const result = validatePlatformBootstrapSecret({
      configuredSecret: 'sekret',
    })
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.status, 403)
  })
})

describe('vendorOrgSlugCandidates', () => {
  it('falls back when preferred slug is taken', () => {
    const candidates = vendorOrgSlugCandidates('checkrail-platform', 'user-id-12345678')
    assert.deepEqual(candidates, [
      'checkrail-platform',
      'checkrail-platform-vendor',
      'checkrail-platform-user-id-',
    ])
  })
})
