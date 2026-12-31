import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { Hono } from 'hono'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-test-device-secret'

const { buildApp } = await import('../src/app.js')
const { env } = await import('../src/env.js')
const { requireMember } = await import('../src/middleware/session.js')

describe('request overhead', () => {
  it('lets browsers cache the preflight, for the admin origin only', async () => {
    const preflight = (origin: string) =>
      buildApp().request('/v1/me', {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'content-type' },
      })
    const res = await preflight(env.adminOrigin)
    assert.equal(res.headers.get('access-control-max-age'), '7200')
    assert.equal(res.headers.get('access-control-allow-origin'), env.adminOrigin)
    assert.notEqual((await preflight('https://evil.example')).headers.get('access-control-allow-origin'), 'https://evil.example')
  })

  it('looks the session up once when two guards match', async () => {
    const app = new Hono()
    app.use('/x', async (c, next) => {
      c.set('member', { memberId: 'm1' } as never)
      await next()
    })
    // No session cookie: a second lookup would answer 401.
    app.use('/x/*', requireMember())
    app.get('/x', (c) => c.json(c.get('member')))
    const res = await app.request('/x')
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { memberId: 'm1' })
  })

  it('still refuses a request with no session', async () => {
    const app = new Hono()
    app.use('/x', requireMember())
    app.use('/x/*', requireMember())
    app.get('/x', (c) => c.json({}))
    assert.equal((await app.request('/x')).status, 401)
  })
})
