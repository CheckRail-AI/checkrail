import { strict as assert } from 'node:assert'
import { after, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { prismaBase: db } = await import('../src/db.js')
const { assertSyncAllowed, CommercialError, OVER_LIMIT_NOTICE_DAYS, refreshUnpaidOrgs, retentionCapDays } = await import(
  '../src/lib/commercial.js'
)
const { loadOrgRetentionDays } = await import('../src/analytics/window.js')

// ADR-0028: an unpaid trial lapses to Free; past the notice, over 5 Members means no sync.
describe('trial lapse enforcement (Postgres)', () => {
  const run = Date.now()
  const orgId = `org-lapse-${run}`
  const DAY = 86_400_000

  after(async () => {
    await db.organization.delete({ where: { id: orgId } }).catch(() => {})
    await db.user.deleteMany({ where: { id: { startsWith: `u-lapse-${run}` } } })
  })

  it('sweep starts the notice, sync is refused after it, deactivating Members restores it', async () => {
    await db.organization.create({ data: { id: orgId, name: 'Lapse', slug: `lapse-${run}`, createdAt: new Date() } })
    await db.organizationCommercial.create({
      data: { organizationId: orgId, status: 'trial', planTier: 'trial', seatLimit: 200, trialEndsAt: new Date(run - DAY) },
    })
    for (let i = 0; i < 8; i++) {
      await db.user.create({ data: { id: `u-lapse-${run}-${i}`, name: `U${i}`, email: `u${i}-${run}@lapse.example`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() } })
      await db.member.create({ data: { id: `m-lapse-${run}-${i}`, organizationId: orgId, userId: `u-lapse-${run}-${i}`, role: 'member', createdAt: new Date(), active: true } })
    }

    assert.equal(await refreshUnpaidOrgs(db, [orgId]), 1)
    let c = await db.organizationCommercial.findUniqueOrThrow({ where: { organizationId: orgId } })
    assert.equal(c.planTier, 'free')
    assert.equal(c.status, 'grace')
    assert.ok(Math.abs(c.graceEndsAt!.getTime() - (Date.now() + OVER_LIMIT_NOTICE_DAYS * DAY)) < 60_000)
    await assertSyncAllowed(db, orgId) // during the notice, sync continues

    await db.organizationCommercial.update({ where: { organizationId: orgId }, data: { graceEndsAt: new Date(Date.now() - 1000) } })
    await assert.rejects(assertSyncAllowed(db, orgId), (e: unknown) => e instanceof CommercialError && e.code === 'plan_limit_exceeded' && e.status === 402)

    await db.member.updateMany({ where: { organizationId: orgId, id: { in: [0, 1, 2].map((i) => `m-lapse-${run}-${i}`) } }, data: { active: false } })
    await assertSyncAllowed(db, orgId)
    c = await db.organizationCommercial.findUniqueOrThrow({ where: { organizationId: orgId } })
    assert.equal(c.status, 'active')
    assert.equal(c.graceEndsAt, null)
  })

  it('caps usage history by plan, whatever the setting says', async () => {
    await db.organizationSettings.upsert({ where: { organizationId: orgId }, create: { organizationId: orgId, telemetryRetentionDays: 365 }, update: { telemetryRetentionDays: 365 } })
    assert.equal(await loadOrgRetentionDays(db, orgId), 30) // Free
    await db.organizationCommercial.update({ where: { organizationId: orgId }, data: { planTier: 'team' } })
    assert.equal(await loadOrgRetentionDays(db, orgId), 90)
    assert.equal(retentionCapDays({ planTier: 'enterprise', deploymentMode: 'cloud' }), 365)
    assert.equal(retentionCapDays({ planTier: 'free', deploymentMode: 'self_hosted' }), 365)
  })
})
