import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1' // the test operator signs up like any user

const { operator } = await import('../src/routes/operator.js')
const { prisma } = await import('../src/db.js')
const { auth } = await import('../src/auth.js')
const { grantPlatformOperator, isPlatformOperator } = await import('../src/middleware/operator.js')

describe('operators add and remove platform operators (HTTP + Postgres)', () => {
  const run = Date.now()
  const newbie = { id: `u-newop-${run}`, email: `newop-${run}@platform.test` }
  let cookie = ''
  let operatorUserId = ''

  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = { cookie }) =>
    operator.request(`/v1/operator/operators${path}`, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  before(async () => {
    const signUp = await auth.api.signUpEmail({
      body: { email: `op2-${run}@platform.test`, password: 'Sup3rSecret!Pass', name: 'Op' },
      asResponse: true,
    })
    cookie = signUp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    operatorUserId = ((await signUp.json()) as { user: { id: string } }).user.id
    await grantPlatformOperator(operatorUserId, 'test')
    await prisma.user.create({ data: { id: newbie.id, name: 'New', email: newbie.email } })
  })

  after(async () => {
    await prisma.auditLog.deleteMany({ where: { organizationId: 'platform', actorUserId: operatorUserId } })
    await prisma.user.deleteMany({ where: { id: { in: [operatorUserId, newbie.id] } } })
  })

  it('needs a platform operator', async () => {
    assert.equal((await call('GET', '', undefined, {})).status, 401)
  })

  it('grants by email, lists, and audits', async () => {
    assert.equal((await call('POST', '', { email: `nobody-${run}@platform.test` })).status, 404)
    assert.equal((await call('POST', '', { email: newbie.email.toUpperCase() })).status, 201)
    assert.equal(await isPlatformOperator(newbie.id), true)
    assert.equal((await call('POST', '', { email: newbie.email })).status, 409)
    const list = (await (await call('GET', '')).json()) as { operators: { email: string; source: string }[] }
    assert.equal(list.operators.find((o) => o.email === newbie.email)?.source, `operator:${operatorUserId}`)
    assert.equal(await prisma.auditLog.count({ where: { action: 'operator.platform_operator.grant', targetId: newbie.id } }), 1)
  })

  it('revokes another operator but never yourself', async () => {
    assert.equal((await call('DELETE', `/${operatorUserId}`)).status, 400)
    assert.equal((await call('DELETE', `/${newbie.id}`)).status, 200)
    assert.equal(await isPlatformOperator(newbie.id), false)
    assert.equal((await call('DELETE', `/${newbie.id}`)).status, 404)
  })
})
