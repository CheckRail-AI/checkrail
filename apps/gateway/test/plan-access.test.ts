import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'

const { planRefusal, serviceBlocked } = await import('../src/lib/plan-access.js')
const api = await import('../../api/src/lib/commercial.js')

type Row = Parameters<typeof serviceBlocked>[0]
const now = new Date('2026-12-01T00:00:00Z')
const row = (p: Partial<Row>): Row =>
  ({
    organizationId: 'org1',
    status: 'active',
    deploymentMode: 'cloud',
    planTier: 'free',
    seatLimit: 5,
    trialEndsAt: null,
    graceEndsAt: null,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    licenseExpiresAt: null,
    selfHostedInstallId: null,
    checkrailAgent: true,
    createdAt: now,
    updatedAt: now,
    ...p,
  }) as Row

// ADR-0028: after the notice, an unpaid org over its limit gets no gateway or Org endpoint.
describe('gateway plan access', () => {
  const ended = new Date(now.getTime() - 1000)
  const running = new Date(now.getTime() + 86_400_000)

  it('mirrors the API rule exactly', () => {
    const rows = [
      row({ status: 'grace', graceEndsAt: ended }),
      row({ status: 'grace', graceEndsAt: running }),
      row({ status: 'grace', graceEndsAt: ended, stripeSubscriptionId: 'sub_1' }),
      row({ status: 'grace', graceEndsAt: ended, deploymentMode: 'self_hosted' }),
      row({ status: 'grace', graceEndsAt: null }),
      row({ status: 'active' }),
    ]
    for (const r of rows) for (const seats of [5, 6]) {
      assert.equal(serviceBlocked(r, seats, now), api.serviceBlocked(r, seats, now), JSON.stringify({ r, seats }))
    }
  })

  const deps = (r: Row | null, seats: number, counted: { n: number }) => ({
    loadCommercial: async () => r,
    countActiveSeats: async () => (counted.n++, seats),
  })

  it('refuses a lapsed org over its limit with 402 once the notice ends', async () => {
    const counted = { n: 0 }
    assert.deepEqual(await planRefusal('org1', deps(row({ status: 'grace', graceEndsAt: ended }), 8, counted), now), {
      status: 402,
      error: 'plan_limit_exceeded',
    })
    assert.equal(counted.n, 1)
  })

  it('serves during the notice, and after it once back within the limit', async () => {
    const counted = { n: 0 }
    assert.equal(await planRefusal('org1', deps(row({ status: 'grace', graceEndsAt: running }), 8, counted), now), null)
    assert.equal(await planRefusal('org1', deps(row({ status: 'grace', graceEndsAt: ended }), 5, counted), now), null)
  })

  it('refuses suspended orgs with 403 and serves active ones without counting Members', async () => {
    const counted = { n: 0 }
    assert.deepEqual(await planRefusal('org1', deps(row({ status: 'suspended' }), 1, counted), now), {
      status: 403,
      error: 'org_suspended',
    })
    assert.equal(await planRefusal('org1', deps(row({ status: 'active' }), 50, counted), now), null)
    assert.equal(await planRefusal('org1', deps(null, 50, counted), now), null)
    assert.equal(counted.n, 0)
  })
})
