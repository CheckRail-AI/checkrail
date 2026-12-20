import { strict as assert } from 'node:assert'
import { after, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'

const { clientIpFrom } = await import('../src/middleware/rate-limit.js')

// Rate limits key on the address our own proxies saw, never one the client wrote.
describe('client IP from the trusted proxy chain', () => {
  it('takes the entry our proxy appended and ignores what the client sent', () => {
    // Client forged "6.6.6.6"; Traefik appended the real address.
    assert.equal(clientIpFrom('6.6.6.6, 203.0.113.7', '10.0.0.2', 1), '203.0.113.7')
    // Traefik replaced the header instead: a single entry is the client.
    assert.equal(clientIpFrom('203.0.113.7', '10.0.0.2', 1), '203.0.113.7')
    // Cloudflare in front of Traefik: two hops.
    assert.equal(clientIpFrom('6.6.6.6, 203.0.113.7, 172.70.1.1', '10.0.0.2', 2), '203.0.113.7')
  })

  it('uses the socket with no proxy, or when the request skipped the proxy', () => {
    assert.equal(clientIpFrom('6.6.6.6', '198.51.100.9', 0), '198.51.100.9')
    assert.equal(clientIpFrom(undefined, '198.51.100.9', 1), '198.51.100.9')
    assert.equal(clientIpFrom('203.0.113.7', '198.51.100.9', 2), '198.51.100.9')
    assert.equal(clientIpFrom(undefined, undefined, 1), null)
  })
})

describe('/api/auth behind the client-IP header (HTTP + Postgres)', async () => {
  const { buildApp } = await import('../src/app.js')
  const { prismaBase: db } = await import('../src/db.js')
  const { env } = await import('../src/env.js')
  const email = `ip-${Date.now()}@ip.test`
  after(async () => {
    await db.user.deleteMany({ where: { email } })
  })

  it('still passes the request body through to Better Auth', async () => {
    const res = await buildApp().request('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { origin: env.adminOrigin, 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' },
      body: JSON.stringify({ email, password: 'Sup3rSecret!Pass', name: 'Ip' }),
    })
    assert.equal(res.status, 200)
    assert.ok(await db.user.findUnique({ where: { email } }))
  })
})
