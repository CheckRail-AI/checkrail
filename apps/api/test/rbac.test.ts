import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5433/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { resolveProductRoles, hasRole } = await import('../src/middleware/session.js')

describe('product role resolution', () => {
  it('maps BA owner/admin org role to product admin', () => {
    assert.deepEqual(resolveProductRoles('owner', []), ['admin'])
    assert.deepEqual(resolveProductRoles('admin', []), ['admin'])
  })

  it('plain members get only explicit assignments', () => {
    assert.deepEqual(resolveProductRoles('member', []), [])
    assert.deepEqual(resolveProductRoles('member', [{ role: 'editor' }]), ['editor'])
  })

  it('admin supersedes editor and security', () => {
    assert.equal(hasRole(['admin'], 'editor'), true)
    assert.equal(hasRole(['admin'], 'security'), true)
    assert.equal(hasRole(['admin'], 'admin'), true)
  })

  it('editor and security are disjoint', () => {
    assert.equal(hasRole(['editor'], 'security'), false)
    assert.equal(hasRole(['security'], 'editor'), false)
    assert.equal(hasRole(['editor'], 'admin'), false)
  })
})
