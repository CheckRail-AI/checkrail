import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5433/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.ADMIN_ORIGIN ??= 'http://localhost:3000'

const { buildInviteLink, isPendingInvitation } = await import('../src/lib/invite-link.js')

describe('invite link helpers', () => {
  it('builds admin accept URL with encoded id', () => {
    const link = buildInviteLink('inv-123')
    assert.equal(link, 'http://localhost:3000/accept-invite?id=inv-123')
  })

  it('accepts pending unexpired invitations', () => {
    assert.equal(
      isPendingInvitation({
        status: 'pending',
        expiresAt: new Date(Date.now() + 60_000),
      }),
      true,
    )
  })

  it('rejects expired or non-pending invitations', () => {
    assert.equal(
      isPendingInvitation({
        status: 'pending',
        expiresAt: new Date(Date.now() - 60_000),
      }),
      false,
    )
    assert.equal(
      isPendingInvitation({
        status: 'accepted',
        expiresAt: new Date(Date.now() + 60_000),
      }),
      false,
    )
  })
})
