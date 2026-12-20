import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5433/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { parseInviteCsv } = await import('../src/routes/invitations.js')

describe('bulk invite CSV parsing', () => {
  it('parses email-only lines', () => {
    const rows = parseInviteCsv('a@acme.com\nb@acme.com\n')
    assert.deepEqual(
      rows.map((r) => r.email),
      ['a@acme.com', 'b@acme.com'],
    )
    assert.equal(rows[0].role, 'member')
  })

  it('skips a header row and parses role + team', () => {
    const rows = parseInviteCsv('email,role,team\na@acme.com,admin,Engineering')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].role, 'admin')
    assert.equal(rows[0].teamName, 'Engineering')
  })

  it('rejects invalid emails', () => {
    assert.throws(() => parseInviteCsv('not-an-email'))
  })
})
