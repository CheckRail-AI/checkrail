import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'

const { prismaBase: db } = await import('../src/db.js')
const { auth } = await import('../src/auth.js')
const { me } = await import('../src/routes/me.js')

// A user in two orgs: /v1/me lists both and asks which; the session's active org decides;
// leaving the active org falls back to the one left.
describe('org switcher (HTTP + Postgres)', () => {
  const run = Date.now()
  const orgs = [`org-sw-a-${run}`, `org-sw-b-${run}`]
  let cookie = ''
  let userId = ''

  const getMe = async () => {
    const res = await me.request('/v1/me', { headers: { cookie } })
    return { status: res.status, body: (await res.json()) as { organization: { id: string } | null; organizations?: { id: string }[]; error?: string } }
  }

  before(async () => {
    const signUp = await auth.api.signUpEmail({
      body: { email: `sw-${run}@switch.test`, password: 'Sup3rSecret!Pass', name: 'Switcher' },
      asResponse: true,
    })
    cookie = signUp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    userId = ((await signUp.json()) as { user: { id: string } }).user.id
    for (const [i, id] of orgs.entries()) {
      await db.organization.create({ data: { id, name: `Org ${i}`, slug: `sw-${i}-${run}`, createdAt: new Date() } })
      await db.member.create({ data: { id: `m-sw-${i}-${run}`, organizationId: id, userId, role: 'owner', createdAt: new Date(), active: true } })
    }
  })

  after(async () => {
    for (const id of orgs) await db.organization.delete({ where: { id } }).catch(() => {})
    await db.user.delete({ where: { id: userId } }).catch(() => {})
  })

  it('lists both orgs and asks which when none is active', async () => {
    const { status, body } = await getMe()
    assert.equal(status, 200)
    assert.equal(body.organization, null)
    assert.deepEqual(body.organizations?.map((o) => o.id).sort(), [...orgs].sort())
  })

  it('serves the org the session makes active', async () => {
    await db.session.updateMany({ where: { userId }, data: { activeOrganizationId: orgs[1] } })
    const { body } = await getMe()
    assert.equal(body.organization?.id, orgs[1])
    assert.equal(body.organizations?.length, 2)
  })

  it('falls back to the remaining org when deactivated in the active one', async () => {
    await db.member.update({ where: { id: `m-sw-1-${run}` }, data: { active: false } })
    const { body } = await getMe()
    assert.equal(body.organization?.id, orgs[0])
    assert.deepEqual(body.organizations?.map((o) => o.id), [orgs[0]])
  })
})
