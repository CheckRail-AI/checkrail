import { Hono } from 'hono'
import { z } from 'zod'
import { prisma } from '../db.js'
import {
  commercialSummary,
  countActiveSeats,
  GRACE_DAYS,
  PLAN_SEAT_LIMITS,
  refreshOrgStatus,
} from '../lib/commercial.js'
import { CHECKOUT_TIERS, getStripe, planFromPriceId, priceIdFor } from '../lib/stripe-client.js'
import { captureProductEvent, hasAnalyticsConsent } from '../lib/analytics.js'
import { env } from '../env.js'
import { requireMember, requireProductRole } from '../middleware/session.js'

export const billing = new Hono()

billing.use('/v1/billing/*', requireMember(), requireProductRole('admin'))

billing.get('/v1/billing/status', async (c) => {
  const ctx = c.get('member')
  let commercial = await prisma.organizationCommercial.findUnique({
    where: { organizationId: ctx.organizationId },
  })
  if (!commercial) {
    return c.json({ error: 'no_commercial_record' }, 404)
  }
  commercial = (await refreshOrgStatus(prisma, ctx.organizationId)) ?? commercial
  const activeSeats = await countActiveSeats(prisma, ctx.organizationId)
  const activeDevices = await prisma.device.count({
    where: { organizationId: ctx.organizationId, revokedAt: null },
  })

  return c.json({
    commercial: commercialSummary(commercial, activeSeats, activeDevices),
    stripeConfigured: Boolean(env.stripeSecretKey),
    /** A live subscription changes plan in the Stripe portal, never through a second checkout. */
    subscribed: Boolean(commercial.stripeSubscriptionId),
    hasStripeCustomer: Boolean(commercial.stripeCustomerId),
    /** Plans an admin can buy now, per interval with a configured price (ADR-0028). */
    checkout: CHECKOUT_TIERS.map((tier) => ({
      tier,
      seatLimit: PLAN_SEAT_LIMITS[tier],
      intervals: (['month', 'year'] as const).filter((i) => priceIdFor(tier, i)),
    })),
  })
})

const checkoutSchema = z.object({
  plan: z.enum(CHECKOUT_TIERS),
  interval: z.enum(['month', 'year']).default('month'),
})

billing.post('/v1/billing/checkout-session', async (c) => {
  const stripe = getStripe()
  if (!stripe) return c.json({ error: 'stripe_not_configured' }, 503)

  const parsed = checkoutSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }

  const ctx = c.get('member')
  const commercial = await prisma.organizationCommercial.findUnique({
    where: { organizationId: ctx.organizationId },
  })
  if (!commercial) return c.json({ error: 'no_commercial_record' }, 404)
  if (commercial.status === 'suspended' || commercial.status === 'churned') {
    return c.json({ error: 'org_suspended' }, 403)
  }
  if (commercial.stripeSubscriptionId) return c.json({ error: 'already_subscribed' }, 409)

  const priceId = priceIdFor(parsed.data.plan, parsed.data.interval)
  if (!priceId) {
    return c.json({ error: 'price_not_configured', plan: parsed.data.plan, interval: parsed.data.interval }, 503)
  }

  let customerId = commercial.stripeCustomerId
  if (!customerId) {
    const customer = await stripe.customers.create({
      email: ctx.userEmail,
      metadata: { organizationId: ctx.organizationId },
    })
    customerId = customer.id
    await prisma.organizationCommercial.update({
      where: { organizationId: ctx.organizationId },
      data: { stripeCustomerId: customerId },
    })
  }

  const session = await stripe.checkout.sessions.create({
    customer: customerId,
    mode: 'subscription',
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: `${env.adminOrigin}/settings/billing?checkout=success`,
    cancel_url: `${env.adminOrigin}/settings/billing?checkout=cancel`,
    metadata: { organizationId: ctx.organizationId, plan: parsed.data.plan, interval: parsed.data.interval },
  })

  const consented = hasAnalyticsConsent(c.req.header('cookie'))
  captureProductEvent({
    distinctId: consented ? ctx.userId : `org:${ctx.organizationId}`,
    organizationId: ctx.organizationId,
    processPersonProfile: consented,
    event: 'checkout_started',
    properties: { plan: parsed.data.plan, interval: parsed.data.interval },
  })

  return c.json({ url: session.url })
})

billing.post('/v1/billing/portal-session', async (c) => {
  const stripe = getStripe()
  if (!stripe) return c.json({ error: 'stripe_not_configured' }, 503)

  const ctx = c.get('member')
  const commercial = await prisma.organizationCommercial.findUnique({
    where: { organizationId: ctx.organizationId },
  })
  if (commercial?.status === 'suspended' || commercial?.status === 'churned') {
    return c.json({ error: 'org_suspended' }, 403)
  }
  if (!commercial?.stripeCustomerId) {
    return c.json({ error: 'no_stripe_customer' }, 404)
  }

  const session = await stripe.billingPortal.sessions.create({
    customer: commercial.stripeCustomerId,
    return_url: `${env.adminOrigin}/settings/billing`,
  })

  return c.json({ url: session.url })
})

/** Called from the Stripe webhook. An unknown price throws, so Stripe retries once the
 * missing STRIPE_*_PRICE_ID is set; it never falls back to a plan (ADR-0028). */
export async function applyStripeSubscription(opts: {
  organizationId: string
  subscriptionId: string
  customerId: string
  priceId: string
  status: string
}): Promise<void> {
  const plan = planFromPriceId(opts.priceId)
  if (!plan) {
    throw new Error(`[stripe] unknown price ${opts.priceId} for org ${opts.organizationId}: set it in a STRIPE_*_PRICE_ID env var`)
  }
  const active = opts.status === 'active' || opts.status === 'trialing'
  const current = await prisma.organizationCommercial.findUnique({ where: { organizationId: opts.organizationId } })
  if (!current) return
  if (current.stripeCustomerId && current.stripeCustomerId !== opts.customerId) {
    console.warn('[stripe] subscription customer mismatch for org', opts.organizationId)
    return
  }
  // Operator-locked statuses (suspended / churned) are guarded atomically in WHERE
  // so a concurrent operator suspension is never overwritten by an in-flight webhook.
  const customerGuard = { OR: [{ stripeCustomerId: null }, { stripeCustomerId: opts.customerId }] }
  const graceEndsAt = active
    ? null
    : current.status === 'grace' && current.graceEndsAt
      ? current.graceEndsAt
      : new Date(Date.now() + GRACE_DAYS * 24 * 3600 * 1000)

  const updated = await prisma.organizationCommercial.updateMany({
    where: {
      organizationId: opts.organizationId,
      status: { notIn: ['suspended', 'churned'] },
      ...customerGuard,
    },
    data: {
      stripeCustomerId: opts.customerId,
      stripeSubscriptionId: opts.subscriptionId,
      status: active ? 'active' : 'grace',
      planTier: plan.tier,
      seatLimit: plan.seatLimit,
      graceEndsAt,
      trialEndsAt: null,
    },
  })
  if (updated.count === 0) {
    await prisma.organizationCommercial.updateMany({
      where: {
        organizationId: opts.organizationId,
        status: { in: ['suspended', 'churned'] },
        ...customerGuard,
      },
      data: {
        stripeCustomerId: opts.customerId,
        stripeSubscriptionId: opts.subscriptionId,
        planTier: plan.tier,
        seatLimit: plan.seatLimit,
        graceEndsAt: null,
        trialEndsAt: null,
      },
    })
  }
}

/** Subscription ended: the org drops to Free. Over 5 active Members, refreshOrgStatus starts
 * the over-limit notice (ADR-0028). Suspended/churned status stays locked atomically. */
export async function clearStripeSubscription(organizationId: string): Promise<void> {
  const updated = await prisma.organizationCommercial.updateMany({
    where: { organizationId, status: { notIn: ['suspended', 'churned'] } },
    data: {
      stripeSubscriptionId: null,
      planTier: 'free',
      seatLimit: PLAN_SEAT_LIMITS.free,
      status: 'active',
      graceEndsAt: null,
    },
  })
  if (updated.count > 0) {
    await refreshOrgStatus(prisma, organizationId)
    return
  }
  await prisma.organizationCommercial.updateMany({
    where: { organizationId, status: { in: ['suspended', 'churned'] } },
    data: {
      stripeSubscriptionId: null,
      planTier: 'free',
      seatLimit: PLAN_SEAT_LIMITS.free,
      graceEndsAt: null,
    },
  })
}
