import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  baselineCommercialStatus,
  commercialTransition,
  enrollmentBlocked,
  OVER_LIMIT_NOTICE_DAYS,
  PLAN_SEAT_LIMITS,
  planChange,
  TRIAL_SEAT_LIMIT,
} from '../src/lib/commercial.js'
import type { OrganizationCommercial } from '../src/generated/client.js'

function commercial(partial: Partial<OrganizationCommercial>): OrganizationCommercial {
  return {
    organizationId: 'org1',
    status: 'trial',
    deploymentMode: 'cloud',
    planTier: 'trial',
    seatLimit: TRIAL_SEAT_LIMIT,
    trialEndsAt: new Date(Date.now() + 86400000),
    graceEndsAt: null,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    licenseExpiresAt: null,
    selfHostedInstallId: null,
    checkrailAgent: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...partial,
  }
}

describe('enrollmentBlocked', () => {
  it('blocks suspended orgs', () => {
    assert.equal(enrollmentBlocked(commercial({ status: 'suspended' }), 1), true)
  })

  it('blocks at seat limit', () => {
    assert.equal(enrollmentBlocked(commercial({ seatLimit: 10 }), 10), true)
  })

  it('allows the last seat at one below cap', () => {
    assert.equal(enrollmentBlocked(commercial({ seatLimit: 10 }), 9), false)
  })

  it('blocks bulk activation over cap', () => {
    assert.equal(enrollmentBlocked(commercial({ seatLimit: 10 }), 8, { additionalSeats: 3 }), true)
  })

  it('allows at seat limit when skipSeatLimit (device register)', () => {
    assert.equal(enrollmentBlocked(commercial({ seatLimit: 10 }), 10, { skipSeatLimit: true }), false)
  })

  it('allows under limit on active trial', () => {
    assert.equal(enrollmentBlocked(commercial({ status: 'trial' }), 5), false)
  })

  it('allows enrollment during grace and blocks once grace ends (ADR-0010)', () => {
    const grace = (ms: number) => commercial({ status: 'grace', trialEndsAt: null, graceEndsAt: new Date(Date.now() + ms) })
    assert.equal(enrollmentBlocked(grace(86400000), 5), false)
    assert.equal(enrollmentBlocked(grace(-1000), 5), true)
    assert.equal(enrollmentBlocked(commercial({ status: 'grace', graceEndsAt: null }), 5), true)
  })
})

// ADR-0028: one test per transition. Bugs fixed: a cancelled customer kept its paid seats,
// a failed payment was undone by the next refresh, grace blocked enrollment from day one.
describe('commercialTransition', () => {
  const now = new Date('2026-12-01T00:00:00Z')
  const days = (n: number) => new Date(now.getTime() + n * 86_400_000)

  it('leaves a paid org to the Stripe webhook, even in payment grace', () => {
    const paid = commercial({ status: 'grace', graceEndsAt: days(3), stripeSubscriptionId: 'sub_1', planTier: 'team', seatLimit: 75 })
    assert.equal(commercialTransition(paid, 10, now), null)
    assert.equal(commercialTransition({ ...paid, status: 'active' }, 500, now), null)
  })

  it('turns an unpaid trial into Free when it ends', () => {
    const trial = commercial({ status: 'trial', trialEndsAt: days(-1), seatLimit: TRIAL_SEAT_LIMIT })
    assert.deepEqual(commercialTransition(trial, 3, now), { status: 'active', planTier: 'free', seatLimit: PLAN_SEAT_LIMITS.free })
  })

  it('starts the over-limit notice when a lapsed trial has more than 5 Members', () => {
    const trial = commercial({ status: 'trial', trialEndsAt: days(-1), seatLimit: TRIAL_SEAT_LIMIT })
    assert.deepEqual(commercialTransition(trial, 30, now), {
      status: 'grace',
      planTier: 'free',
      seatLimit: PLAN_SEAT_LIMITS.free,
      graceEndsAt: days(OVER_LIMIT_NOTICE_DAYS),
    })
  })

  it('turns a trial that is already in grace into Free when it ends, keeping its notice', () => {
    const t = commercial({ status: 'grace', planTier: 'trial', trialEndsAt: days(-1), graceEndsAt: days(4), seatLimit: 10 })
    assert.deepEqual(commercialTransition(t, 12, now), { planTier: 'free', seatLimit: PLAN_SEAT_LIMITS.free })
  })

  it('never downgrades an operator-provisioned plan whose old trial date passed', () => {
    const contract = commercial({ status: 'trial', planTier: 'enterprise', seatLimit: 1000, trialEndsAt: days(-1) })
    assert.equal(commercialTransition(contract, 300, now), null)
  })

  it('keeps a running trial as it is', () => {
    assert.equal(commercialTransition(commercial({ status: 'trial', trialEndsAt: days(10), seatLimit: 200 }), 150, now), null)
  })

  it('a cancelled customer on Free is held to 5 seats, not its old plan', () => {
    // clearStripeSubscription leaves: Free, 5 seats, active, no subscription, no trial date.
    const cancelled = commercial({ status: 'active', planTier: 'free', seatLimit: 5, trialEndsAt: null })
    const patch = commercialTransition(cancelled, 20, now)
    assert.deepEqual(patch, { status: 'grace', graceEndsAt: days(OVER_LIMIT_NOTICE_DAYS) })
    assert.equal(enrollmentBlocked({ ...cancelled, ...patch }, 20), true)
  })

  it('ends grace as active, not trial, once back within limits', () => {
    const free = commercial({ status: 'grace', planTier: 'free', seatLimit: 5, trialEndsAt: null, graceEndsAt: days(2) })
    assert.deepEqual(commercialTransition(free, 5, now), { status: 'active', graceEndsAt: null })
    const trial = commercial({ status: 'grace', planTier: 'trial', trialEndsAt: days(5), graceEndsAt: days(2), seatLimit: 10 })
    assert.deepEqual(commercialTransition(trial, 4, now), { status: 'trial', graceEndsAt: null })
  })

  it('ignores an old self-hosted license expiry (ADR-0026)', () => {
    const sh = commercial({ status: 'active', deploymentMode: 'self_hosted', trialEndsAt: null, licenseExpiresAt: days(-1), seatLimit: 50 })
    assert.equal(commercialTransition(sh, 10, now), null)
    assert.equal(enrollmentBlocked(sh, 10), false)
  })

  it('never touches suspended or churned orgs', () => {
    assert.equal(commercialTransition(commercial({ status: 'suspended', trialEndsAt: days(-1) }), 99, now), null)
    assert.equal(commercialTransition(commercial({ status: 'churned', trialEndsAt: days(-1) }), 99, now), null)
  })
})

describe('Stripe price catalog', async () => {
  process.env.BETTER_AUTH_SECRET ??= 'test-secret'
  process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
  process.env.STRIPE_TEAM_YEARLY_PRICE_ID = 'price_team_year'
  // Empty = unset, and dotenv never overrides it, so a real price in apps/api/.env can't leak in.
  process.env.STRIPE_BUSINESS_PRICE_ID = ''
  const { planFromPriceId, priceIdFor } = await import('../src/lib/stripe-client.js')

  it('maps a yearly price to its plan and seats', () => {
    assert.deepEqual(planFromPriceId('price_team_year'), { tier: 'team', seatLimit: 75 })
    assert.equal(priceIdFor('team', 'year'), 'price_team_year')
  })

  it('grants nothing for an unknown price', () => {
    assert.equal(planFromPriceId('price_typo'), null)
    assert.equal(priceIdFor('business', 'month'), undefined)
  })
})

describe('baselineCommercialStatus', () => {
  it('returns trial for a cloud trial without subscription', () => {
    assert.equal(baselineCommercialStatus(commercial({ deploymentMode: 'cloud' })), 'trial')
  })

  it('returns active for a Free org (not trial)', () => {
    assert.equal(baselineCommercialStatus(commercial({ planTier: 'free', seatLimit: 5 })), 'active')
  })

  it('returns active for self_hosted', () => {
    assert.equal(
      baselineCommercialStatus(commercial({ deploymentMode: 'self_hosted' })),
      'active',
    )
  })

  it('returns active when stripe subscription exists', () => {
    assert.equal(
      baselineCommercialStatus(commercial({ stripeSubscriptionId: 'sub_123' })),
      'active',
    )
  })
})

describe('planChange (operator picks a plan)', () => {
  const now = new Date('2026-11-27T00:00:00Z')

  it('moves a trial to Free: 5 seats, trial over, status active', () => {
    assert.deepEqual(planChange(commercial({}), 'free', now), { seatLimit: 5, trialEndsAt: null, status: 'active' })
  })

  it('keeps a grace status for refreshOrgStatus to resolve', () => {
    assert.deepEqual(planChange(commercial({ status: 'grace', planTier: 'starter' }), 'team', now), {
      seatLimit: PLAN_SEAT_LIMITS.team,
      trialEndsAt: null,
    })
  })

  it('starts a 30-day trial', () => {
    const patch = planChange(commercial({ status: 'active', planTier: 'free' }), 'trial', now)
    assert.equal(patch.status, 'trial')
    assert.equal(patch.trialEndsAt?.toISOString(), '2026-12-27T00:00:00.000Z')
  })

  it('changes nothing for the same plan', () => {
    assert.deepEqual(planChange(commercial({}), 'trial', now), {})
  })
})
