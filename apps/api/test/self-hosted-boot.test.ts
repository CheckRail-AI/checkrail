import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { after, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { prismaBase: db } = await import('../src/db.js')
const { bootstrapSelfHostedOrg } = await import('../src/lib/self-hosted-boot.js')
const { assertCanEnroll, UNLIMITED_SEATS } = await import('../src/lib/commercial.js')

// ADR-0026: a self-hosted install needs no license and has no seat limit.
describe('self-hosted boot without a license (Postgres)', () => {
  const slug = `sh-free-${Date.now()}`
  let orgId = ''

  after(async () => {
    if (orgId) await db.organization.delete({ where: { id: orgId } }).catch(() => {})
  })

  it('creates the org unlimited, local_proxy, allowlist on', async () => {
    orgId = await bootstrapSelfHostedOrg(db, slug)
    const commercial = await db.organizationCommercial.findUniqueOrThrow({ where: { organizationId: orgId } })
    assert.equal(commercial.status, 'active')
    assert.equal(commercial.deploymentMode, 'self_hosted')
    assert.equal(commercial.seatLimit, UNLIMITED_SEATS)
    const settings = await db.organizationSettings.findUniqueOrThrow({ where: { organizationId: orgId } })
    assert.equal(settings.proxyMode, 'local_proxy')
    assert.equal(settings.agentClientAllowlistEnabled, true)
    await assertCanEnroll(db, orgId, { additionalSeats: 5_000 })
  })

  it('keeps the org and drops old license limits on the next boot', async () => {
    await db.organizationCommercial.update({
      where: { organizationId: orgId },
      data: { status: 'grace', seatLimit: 10, licenseExpiresAt: new Date(Date.now() - 1000) },
    })
    await db.organizationSettings.update({ where: { organizationId: orgId }, data: { proxyMode: 'cloud_gateway' } })

    assert.equal(await bootstrapSelfHostedOrg(db, slug), orgId)
    const commercial = await db.organizationCommercial.findUniqueOrThrow({ where: { organizationId: orgId } })
    assert.equal(commercial.status, 'active')
    assert.equal(commercial.seatLimit, UNLIMITED_SEATS)
    assert.equal(commercial.licenseExpiresAt, null)
    // An admin's proxy choice survives a reboot.
    const settings = await db.organizationSettings.findUniqueOrThrow({ where: { organizationId: orgId } })
    assert.equal(settings.proxyMode, 'cloud_gateway')
  })

  it('recreates missing settings for an org that already exists', async () => {
    await db.organizationSettings.delete({ where: { organizationId: orgId } })
    await bootstrapSelfHostedOrg(db, slug)
    const settings = await db.organizationSettings.findUniqueOrThrow({ where: { organizationId: orgId } })
    assert.equal(settings.proxyMode, 'local_proxy')
  })
})

describe('self-hosted env', () => {
  const secret = 'x'.repeat(40)
  function loadEnv(extra: Record<string, string>) {
    const vars: Record<string, string | undefined> = { ...process.env, DEPLOYMENT_MODE: 'self_hosted', BETTER_AUTH_SECRET: secret, DEVICE_JWT_SECRET: `${secret}y`, ...extra }
    if (!('CHECKRAIL_LICENSE' in extra)) delete vars.CHECKRAIL_LICENSE
    if (!('CHECKRAIL_ORG_SLUG' in extra)) delete vars.CHECKRAIL_ORG_SLUG
    return spawnSync(process.execPath, ['--import', 'tsx', '-e', "await import('./src/env.ts')"], { env: vars, encoding: 'utf8' })
  }

  it('needs CHECKRAIL_ORG_SLUG, not a license', () => {
    assert.match(loadEnv({}).stderr, /Missing required env var CHECKRAIL_ORG_SLUG/)
    assert.equal(loadEnv({ CHECKRAIL_ORG_SLUG: 'acme' }).status, 0)
  })

  it('tells an install that still sets only CHECKRAIL_LICENSE what to set instead', () => {
    assert.match(loadEnv({ CHECKRAIL_LICENSE: 'old.jwt.value' }).stderr, /CHECKRAIL_LICENSE is no longer read: set CHECKRAIL_ORG_SLUG/)
  })

  it('rejects a malformed slug', () => {
    assert.match(loadEnv({ CHECKRAIL_ORG_SLUG: 'Acme Corp' }).stderr, /CHECKRAIL_ORG_SLUG must be/)
  })
})
