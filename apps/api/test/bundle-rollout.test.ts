import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'

const { prisma } = await import('../src/db.js')
const { AuthoringError, createBundleVersion } = await import('../src/catalog/authoring.js')
const { bundleRollout, goLive, planAudience, takeOffline } = await import('../src/catalog/rollout.js')
const { auth } = await import('../src/auth.js')
const { bundles } = await import('../src/routes/bundles.js')
const { countBundleBlastRadius } = await import('../src/review/review-assistant.js')

const run = Date.now()
const organizationId = `org-roll-${run}`
const actor = { organizationId, memberId: `m-${run}`, userId: `u-${run}` }
const [eng, sales, foreign] = [`t-eng-${run}`, `t-sales-${run}`, `t-foreign-${run}`]
const teams = (...teamIds: string[]) => ({ allMembers: false, teamIds })
const everyone = { allMembers: true, teamIds: [] }
const code = (expected: string) => (e: unknown) => e instanceof AuthoringError && e.code === expected

const manifest = {
  apiVersion: 'checkrail/v1',
  kind: 'Bundle',
  metadata: { name: 'eng' },
  spec: { clientTargets: ['cursor'], mcpServers: [] },
}

async function newBundle(slug: string) {
  return prisma.bundle.create({ data: { organizationId, slug, displayName: slug, createdByMemberId: actor.memberId } })
}
async function approvedVersion(bundleId: string) {
  const { bundleVersion } = await createBundleVersion(actor, bundleId, manifest)
  return prisma.bundleVersion.update({ where: { id: bundleVersion.id }, data: { status: 'approved' } })
}
const assigned = async () =>
  (await prisma.syncAssignment.findMany({ where: { organizationId }, orderBy: { targetId: 'asc' } })).map((a) => [a.bundleVersionId, a.targetId, a.priority])

before(async () => {
  const createdAt = new Date()
  for (const id of [organizationId, `${organizationId}-other`]) await prisma.organization.create({ data: { id, name: id, slug: id, createdAt } })
  await prisma.user.create({ data: { id: actor.userId, name: 'Ada', email: `${actor.userId}@roll.test` } })
  await prisma.member.create({ data: { id: actor.memberId, organizationId, userId: actor.userId, createdAt } })
  await prisma.team.createMany({
    data: [
      { id: eng, name: 'Engineering', organizationId, createdAt },
      { id: sales, name: 'Sales', organizationId, createdAt },
      { id: foreign, name: 'Foreign', organizationId: `${organizationId}-other`, createdAt },
    ],
  })
  await prisma.teamMember.create({ data: { id: `tm-${run}`, teamId: eng, userId: actor.userId, createdAt } })
})

after(async () => {
  const where = { organizationId }
  await prisma.syncAssignment.deleteMany({ where })
  await prisma.bundleVersion.deleteMany({ where })
  await prisma.bundle.deleteMany({ where })
  await prisma.auditLog.deleteMany({ where })
  await prisma.organization.deleteMany({ where: { id: { startsWith: organizationId } } })
  await prisma.user.delete({ where: { id: actor.userId } })
  await prisma.$disconnect()
})

describe('bundle rollout (ADR-0033)', () => {
  it('carries the audience from draft to live, publishing and assigning in one step', async () => {
    const bundle = await newBundle('one-step')
    const v1 = await approvedVersion(bundle.id)
    await planAudience(actor, bundle.id, teams(eng))
    const planned = await bundleRollout(organizationId, await prisma.bundle.findUniqueOrThrow({ where: { id: bundle.id } }))
    assert.deepEqual([planned.live, planned.teams.map((t) => t.name)], [false, ['Engineering']])
    assert.deepEqual(await assigned(), [], 'a plan reaches nobody')
    assert.equal((await countBundleBlastRadius(organizationId, bundle.id)).memberCount, 1, 'but the reviewer sees its reach')

    await goLive(actor, v1.id, planned.audience)
    assert.equal((await prisma.bundleVersion.findUniqueOrThrow({ where: { id: v1.id } })).status, 'published')
    assert.deepEqual(await assigned(), [[v1.id, eng, 0]])

    // A new version replaces the old one, each team keeps its priority, and a team left out loses it.
    await prisma.syncAssignment.updateMany({ where: { bundleVersionId: v1.id }, data: { priority: 7 } })
    await assert.rejects(planAudience(actor, bundle.id, everyone), code('already_live'))
    const v2 = await approvedVersion(bundle.id)
    await goLive(actor, v2.id, teams(eng, sales))
    assert.deepEqual(await assigned(), [[v2.id, eng, 7], [v2.id, sales, 7]])
    await goLive(actor, v1.id, teams(sales))
    assert.deepEqual(await assigned(), [[v1.id, sales, 7]], 'rollback is going live with an older version')

    await takeOffline(actor, bundle.id)
    assert.deepEqual(await assigned(), [])
    const offline = await bundleRollout(organizationId, await prisma.bundle.findUniqueOrThrow({ where: { id: bundle.id } }))
    assert.deepEqual([offline.live, offline.audience], [false, teams(sales)], 'who had it is remembered')
  })

  it('changes nothing when the audience or the version is not ready', async () => {
    const bundle = await newBundle('guards')
    const { bundleVersion: draft } = await createBundleVersion(actor, bundle.id, manifest)
    await assert.rejects(goLive(actor, draft.id, everyone), code('invalid_state'))
    await prisma.bundleVersion.update({ where: { id: draft.id }, data: { status: 'approved' } })
    await assert.rejects(goLive(actor, draft.id, teams()), code('audience_required'))
    await assert.rejects(goLive(actor, draft.id, teams(eng, foreign)), code('team_not_found'), "another org's team")
    await assert.rejects(planAudience(actor, bundle.id, teams(foreign)), code('team_not_found'))
    await assert.rejects(goLive({ ...actor, organizationId: `${organizationId}-other` }, draft.id, everyone), code('not_found'))
    assert.equal((await prisma.bundleVersion.findUniqueOrThrow({ where: { id: draft.id } })).status, 'approved', 'not published')
    await prisma.bundle.update({ where: { id: bundle.id }, data: { archivedAt: new Date() } })
    await assert.rejects(goLive(actor, draft.id, everyone), code('bundle_archived'))
    assert.deepEqual(await assigned(), [])
  })

  it('lets only an admin go live or take offline, and creates no Bundle for a team that is not there', async () => {
    const email = `roles-${run}@roll.test`
    const res = await auth.api.signUpEmail({ body: { email, password: 'Sup3rSecret!Pass', name: 'Roles' }, asResponse: true })
    const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    const userId = ((await res.json()) as { user: { id: string } }).user.id
    const memberId = `m-roles-${run}`
    try {
      await prisma.member.create({ data: { id: memberId, organizationId, userId, role: 'member', createdAt: new Date() } })
      await prisma.session.updateMany({ where: { userId }, data: { activeOrganizationId: organizationId } })
      const bundle = await newBundle('roles')
      const version = await approvedVersion(bundle.id)
      const post = (path: string, body: unknown) =>
        bundles.request(path, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const goLiveStatus = async () => (await post(`/v1/bundle-versions/${version.id}/go-live`, { audience: everyone })).status
      const offlineStatus = async () => (await post(`/v1/bundles/${bundle.id}/take-offline`, {})).status

      for (const role of ['editor', 'security'] as const) {
        await prisma.productRoleAssignment.create({ data: { organizationId, memberId, role } })
        assert.deepEqual([await goLiveStatus(), await offlineStatus()], [403, 403], role)
      }
      assert.deepEqual(await assigned(), [])

      const missing = await post('/v1/bundles', { slug: 'orphan', displayName: 'Orphan', audience: teams(foreign), manifest })
      assert.equal(missing.status, 404)
      assert.equal(await prisma.bundle.count({ where: { organizationId, slug: 'orphan' } }), 0)

      await prisma.productRoleAssignment.create({ data: { organizationId, memberId, role: 'admin' } })
      assert.deepEqual([await goLiveStatus(), (await assigned()).length, await offlineStatus()], [200, 1, 200])
    } finally {
      await prisma.user.delete({ where: { id: userId } })
    }
  })

  it('leaves one live version when two admins go live at once', async () => {
    const bundle = await newBundle('race')
    const [a, b] = [await approvedVersion(bundle.id), await approvedVersion(bundle.id)]
    await Promise.all([goLive(actor, a.id, everyone), goLive(actor, b.id, everyone)])
    assert.equal((await assigned()).length, 1)
  })
})
