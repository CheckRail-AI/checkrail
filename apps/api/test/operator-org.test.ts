import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1' // the test operator signs up like any user

const { operator } = await import('../src/routes/operator.js')
const { prisma, prismaBase } = await import('../src/db.js')
const { auth } = await import('../src/auth.js')
const { grantPlatformOperator } = await import('../src/middleware/operator.js')

describe('operator changes the plan and deletes an org (HTTP + Postgres)', () => {
  const run = Date.now()
  const orgId = `org-opdel-${run}`
  const slug = `opdel-${run}`
  const userId = `u-opdel-${run}`
  let cookie = ''
  let operatorUserId = ''

  const del = (body: unknown) =>
    operator.request(`/v1/operator/organizations/${orgId}`, {
      method: 'DELETE',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  before(async () => {
    const signUp = await auth.api.signUpEmail({
      body: { email: `op-${run}@platform.test`, password: 'Sup3rSecret!Pass', name: 'Op' },
      asResponse: true,
    })
    cookie = signUp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    operatorUserId = ((await signUp.json()) as { user: { id: string } }).user.id
    await grantPlatformOperator(operatorUserId, 'test')

    await prismaBase.organization.create({ data: { id: orgId, name: 'OpDel', slug, createdAt: new Date() } })
    await prisma.organizationCommercial.create({
      data: { organizationId: orgId, status: 'trial', deploymentMode: 'cloud', planTier: 'trial', seatLimit: 200 },
    })
    await prisma.user.create({ data: { id: userId, name: 'Ann', email: `ann-${run}@opdel.test` } })
    await prisma.member.create({ data: { id: `m-${run}`, organizationId: orgId, userId, role: 'owner', createdAt: new Date() } })
    // Tables with no foreign key to the org must go too.
    await prisma.device.create({
      data: { organizationId: orgId, memberId: `m-${run}`, hostname: 'laptop', os: 'darwin', agentVersion: '1.0.0' },
    })
  })

  after(async () => {
    await prismaBase.organization.deleteMany({ where: { id: orgId } })
    await prisma.user.deleteMany({ where: { id: { in: [operatorUserId, userId] } } })
  })

  it('moves a trial to Free with the plan dropdown', async () => {
    const res = await operator.request(`/v1/operator/organizations/${orgId}/commercial`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ planTier: 'free' }),
    })
    assert.equal(res.status, 200)
    const { commercial } = (await res.json()) as { commercial: Record<string, unknown> }
    assert.equal(commercial.planTier, 'free')
    assert.equal(commercial.status, 'active')
    assert.equal(commercial.seatLimit, 5)
    assert.equal(commercial.trialEndsAt, null)
  })

  it('every foreign key into org-scoped data cascades, so delete order never matters', async () => {
    // deleteOrganization deletes tables in catalog order. A RESTRICT / NO ACTION key (Prisma's
    // default without onDelete) into the org or an org-scoped table would make that order matter.
    const blocking = await prismaBase.$queryRaw<{ name: string }[]>`
      SELECT con.conname AS name FROM pg_constraint con
      JOIN pg_class ref ON ref.oid = con.confrelid
      WHERE con.contype = 'f' AND con.confdeltype NOT IN ('c', 'n')
        AND ref.relnamespace = current_schema()::regnamespace
        AND (ref.relname = 'organization' OR EXISTS (
          SELECT 1 FROM information_schema.columns c
          WHERE c.table_schema = current_schema() AND c.table_name = ref.relname AND c.column_name = 'organizationId'))`
    assert.deepEqual(blocking.map((b) => b.name), [], 'add onDelete: Cascade (or SetNull) to these relations')
  })

  it('refuses without the org ID typed back', async () => {
    assert.equal((await del({ confirmSlug: 'nope' })).status, 400)
    assert.ok(await prisma.organization.findUnique({ where: { id: orgId } }))
  })

  it('deletes the org and everything scoped to it, keeps users, and audits it', async () => {
    const res = await del({ confirmSlug: slug })
    assert.equal(res.status, 200)
    assert.equal(await prisma.organization.count({ where: { id: orgId } }), 0)
    for (const table of ['member', 'device', 'organizationCommercial']) {
      const [{ n }] = await prismaBase.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM "${table}" WHERE "organizationId" = $1`,
        orgId,
      )
      assert.equal(n, 0, table)
    }
    assert.ok(await prisma.user.findUnique({ where: { id: userId } }))
    const log = await prisma.auditLog.findMany({ where: { organizationId: orgId } })
    assert.deepEqual(log.map((l) => l.action), ['operator.organization.delete'])
    await prisma.auditLog.deleteMany({ where: { organizationId: orgId } })
  })
})
