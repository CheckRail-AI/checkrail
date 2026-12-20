import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1' // the test operator signs up like any user

const { orphansOrg, operator } = await import('../src/routes/operator.js')
const { prisma, prismaBase } = await import('../src/db.js')
const { auth } = await import('../src/auth.js')
const { grantPlatformOperator } = await import('../src/middleware/operator.js')
const { me } = await import('../src/routes/me.js')
const { ISSUED_SESSION_PREFIX } = await import('../src/lib/onboarding.js')

describe('operator member changes keep an active owner', () => {
  const owner = { role: 'owner', active: true }

  it('refuses demoting or deactivating the last owner', () => {
    assert.equal(orphansOrg(owner, { role: 'admin' }, 0), true)
    assert.equal(orphansOrg(owner, { active: false }, 0), true)
  })

  it('allows it when another active owner remains', () => {
    assert.equal(orphansOrg(owner, { role: 'member' }, 1), false)
  })

  it('ignores changes that keep the owner, and non-owners', () => {
    assert.equal(orphansOrg(owner, { role: 'owner', active: true }, 0), false)
    assert.equal(orphansOrg({ role: 'admin', active: true }, { active: false }, 0), false)
    assert.equal(orphansOrg({ role: 'owner', active: false }, { role: 'member' }, 0), false)
  })
})

describe('operator Users routes (HTTP + Postgres)', () => {
  const run = Date.now()
  const orgId = `org-opusers-${run}`
  const base = `/v1/operator/organizations/${orgId}`
  const ids = { owner: `m-owner-${run}`, bob: `m-bob-${run}` }
  let cookie = ''
  let operatorUserId = ''

  const call = (method: string, path: string, body?: unknown) =>
    operator.request(base + path, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

  before(async () => {
    const signUp = await auth.api.signUpEmail({
      body: { email: `op-${run}@platform.test`, password: 'Sup3rSecret!Pass', name: 'Op' },
      asResponse: true,
    })
    cookie = signUp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    operatorUserId = ((await signUp.json()) as { user: { id: string } }).user.id
    await grantPlatformOperator(operatorUserId, 'test')

    await prismaBase.organization.create({ data: { id: orgId, name: 'OpUsers', slug: `opusers-${run}`, createdAt: new Date() } })
    await prisma.organizationCommercial.create({
      data: { organizationId: orgId, status: 'active', deploymentMode: 'cloud', planTier: 'team', seatLimit: 2 },
    })
    for (const [name, id] of Object.entries(ids)) {
      await prisma.user.create({ data: { id: `u-${id}`, name, email: `${name}-${run}@opusers.test` } })
      await prisma.member.create({
        data: { id, organizationId: orgId, userId: `u-${id}`, role: name === 'owner' ? 'owner' : 'member', createdAt: new Date() },
      })
    }
    await prisma.mcpOAuthClient.create({ data: { clientId: `c-${run}`, redirectUris: [] } })
    await prisma.mcpClientGrant.create({
      data: {
        organizationId: orgId,
        memberId: ids.bob,
        oauthClientId: `c-${run}`,
        resource: 'https://gw.test/mcp',
        expiresAt: new Date(Date.now() + 3600_000),
      },
    })
  })

  after(async () => {
    await prismaBase.organization.delete({ where: { id: orgId } })
    await prisma.mcpOAuthClient.delete({ where: { clientId: `c-${run}` } })
    await prisma.user.deleteMany({ where: { id: { in: [operatorUserId, ...Object.values(ids).map((id) => `u-${id}`)] } } })
  })

  it('needs a platform operator', async () => {
    const res = await operator.request(`${base}/members`)
    assert.equal(res.status, 401)
  })

  it('lists members', async () => {
    const res = await call('GET', '/members')
    assert.equal(res.status, 200)
    const { members } = (await res.json()) as { members: { id: string; role: string; active: boolean }[] }
    assert.deepEqual(members.map((m) => [m.id, m.role, m.active]), [
      [ids.owner, 'owner', true],
      [ids.bob, 'member', true],
    ])
  })

  it('refuses leaving the org without an active owner, allows it once another owner exists', async () => {
    assert.equal((await call('PATCH', `/members/${ids.owner}`, { role: 'admin' })).status, 409)
    assert.equal((await call('PATCH', `/members/${ids.owner}`, { active: false })).status, 409)
    assert.equal((await call('PATCH', `/members/${ids.bob}`, { role: 'owner' })).status, 200)
    assert.equal((await call('PATCH', `/members/${ids.owner}`, { role: 'admin' })).status, 200)
    assert.equal((await call('PATCH', `/members/${ids.owner}`, { role: 'owner' })).status, 200)
    assert.equal((await call('PATCH', `/members/${ids.bob}`, { role: 'member' })).status, 200)
  })

  it('serializes concurrent owner demotions so one active owner always remains', async () => {
    assert.equal((await call('PATCH', `/members/${ids.bob}`, { role: 'owner' })).status, 200)
    const statuses = (
      await Promise.all([
        call('PATCH', `/members/${ids.owner}`, { role: 'admin' }),
        call('PATCH', `/members/${ids.bob}`, { active: false }),
      ])
    ).map((r) => r.status)
    assert.deepEqual([...statuses].sort(), [200, 409])
    assert.equal(await prisma.member.count({ where: { organizationId: orgId, role: 'owner', active: true } }), 1)
    await prismaBase.member.update({ where: { id: ids.owner }, data: { role: 'owner', active: true } })
    await prismaBase.member.update({ where: { id: ids.bob }, data: { role: 'member', active: true } })
  })

  it('reactivates through the seat check, then applies a role change under the owner lock', async () => {
    await prismaBase.member.update({ where: { id: ids.bob }, data: { role: 'owner', active: false } })
    assert.equal((await call('PATCH', `/members/${ids.bob}`, { active: true, role: 'member' })).status, 200)
    const bob = await prisma.member.findUniqueOrThrow({ where: { id: ids.bob } })
    assert.deepEqual([bob.role, bob.active], ['member', true])
    // The sole active owner keeps the owner lock's check even when the request also says active: true.
    assert.equal((await call('PATCH', `/members/${ids.owner}`, { active: true, role: 'admin' })).status, 409)
  })

  it("refuses Better Auth's own member role and removal endpoints, even as a server call", async () => {
    for (const call of [
      () => auth.api.updateMemberRole({ headers: { cookie }, body: { memberId: ids.owner, role: 'member', organizationId: orgId } }),
      () => auth.api.removeMember({ headers: { cookie }, body: { memberIdOrEmail: ids.owner, organizationId: orgId } }),
      () => auth.api.leaveOrganization({ headers: { cookie }, body: { organizationId: orgId } }),
    ]) {
      await assert.rejects(call, (err: { body?: { code?: string } }) => err.body?.code === 'USE_CHECKRAIL_API')
    }
    assert.equal((await prisma.member.findUniqueOrThrow({ where: { id: ids.owner } })).role, 'owner')
  })

  it('remove deactivates, revokes AI tool grants, frees the seat; reactivation honours the seat limit', async () => {
    assert.equal((await call('PATCH', `/members/${ids.bob}`, { active: false })).status, 200)
    const grant = await prisma.mcpClientGrant.findFirstOrThrow({ where: { memberId: ids.bob } })
    assert.ok(grant.revokedAt, 'grant revoked')
    const audit = await prisma.auditLog.findFirst({ where: { organizationId: orgId, action: 'operator.member.update', targetId: ids.bob }, orderBy: { createdAt: 'desc' } })
    assert.equal(audit?.actorType, 'operator')

    // Fill the freed seat, then reactivating Bob would be a third seat on a limit of 2.
    await prisma.user.create({ data: { id: `u-carol-${run}`, name: 'carol', email: `carol-${run}@opusers.test` } })
    await prisma.member.create({ data: { id: `m-carol-${run}`, organizationId: orgId, userId: `u-carol-${run}`, createdAt: new Date() } })
    assert.equal((await call('PATCH', `/members/${ids.bob}`, { active: true })).status, 402)
    await prisma.member.update({ where: { id: `m-carol-${run}` }, data: { active: false } })
    assert.equal((await call('PATCH', `/members/${ids.bob}`, { active: true })).status, 200)
    await prisma.user.delete({ where: { id: `u-carol-${run}` } })
  })

  it('invites, re-invites the same pending email with its new role, and refuses members', async () => {
    assert.equal((await call('POST', '/invitations', { email: `full-${run}@opusers.test` })).status, 402) // 2 of 2 seats
    await prisma.organizationCommercial.update({ where: { organizationId: orgId }, data: { seatLimit: 5 } })
    const first = await call('POST', '/invitations', { email: `  New-${run}@OpUsers.test `, role: 'admin' })
    assert.equal(first.status, 201)
    const again = await call('POST', '/invitations', { email: `new-${run}@opusers.test`, role: 'member' })
    assert.equal(again.status, 200)
    const pending = await prisma.invitation.findMany({ where: { organizationId: orgId, status: 'pending' } })
    assert.deepEqual(pending.map((i) => [i.email, i.role]), [[`new-${run}@opusers.test`, 'member']])

    const member = await call('POST', '/invitations', { email: `bob-${run}@opusers.test` })
    assert.equal(member.status, 409)
  })

  it('/v1/me reports isPlatformOperator: false on a scoped (issued) session', async () => {
    const flag = async () => ((await (await me.request('/v1/me', { headers: { cookie } })).json()) as { isPlatformOperator: boolean }).isPlatformOperator
    assert.equal(await flag(), true)
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) })
    await prismaBase.verification.create({
      data: {
        id: `v-scope-${run}`,
        identifier: `${ISSUED_SESSION_PREFIX}${session!.session.id}`,
        value: JSON.stringify({ via: 'issued', organizationId: orgId }),
        expiresAt: new Date(Date.now() + 3600_000),
      },
    })
    try {
      assert.equal(await flag(), false)
    } finally {
      await prismaBase.verification.delete({ where: { id: `v-scope-${run}` } })
    }
  })
})
