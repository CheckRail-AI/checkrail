import { Hono } from 'hono'
import Stripe from 'stripe'
import { prisma } from '../db.js'
import { applyStripeSubscription, clearStripeSubscription } from './billing.js'
import { captureProductEvent } from '../lib/analytics.js'
import { planFromPriceId } from '../lib/stripe-client.js'
import { GRACE_DAYS } from '../lib/commercial.js'
import { env } from '../env.js'

export const stripeWebhook = new Hono()

stripeWebhook.post('/v1/stripe/webhook', async (c) => {
  if (!env.stripeSecretKey || !env.stripeWebhookSecret) {
    return c.json({ error: 'stripe_not_configured' }, 503)
  }

  const stripe = new Stripe(env.stripeSecretKey)
  const sig = c.req.header('stripe-signature')
  if (!sig) return c.json({ error: 'missing_signature' }, 400)

  const rawBody = await c.req.text()
  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(rawBody, sig, env.stripeWebhookSecret)
  } catch (err) {
    console.warn('[stripe] webhook verify failed:', err)
    return c.json({ error: 'invalid_signature' }, 400)
  }

  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object as Stripe.Checkout.Session
      const orgId = session.metadata?.organizationId
      if (!orgId || !session.subscription || !session.customer) break

      const commercial = await prisma.organizationCommercial.findUnique({
        where: { organizationId: orgId },
      })
      if (!commercial) break
      const customerId = String(session.customer)
      if (commercial.stripeCustomerId && commercial.stripeCustomerId !== customerId) {
        console.warn('[stripe] checkout customer mismatch for org', orgId)
        break
      }

      const sub = await stripe.subscriptions.retrieve(String(session.subscription))
      const priceId = sub.items.data[0]?.price.id
      if (!priceId) break

      await applyStripeSubscription({
        organizationId: orgId,
        subscriptionId: sub.id,
        customerId,
        priceId,
        status: sub.status,
      })
      const plan = planFromPriceId(priceId)
      captureProductEvent({
        distinctId: `org:${orgId}`,
        organizationId: orgId,
        insertId: `stripe:${event.id}`,
        processPersonProfile: false,
        ga4: true,
        event: 'subscription_activated',
        properties: {
          plan: plan?.tier,
          seat_limit: plan?.seatLimit,
          status: sub.status,
          currency: session.currency ?? undefined,
          amount_total: session.amount_total ?? undefined,
        },
      })
      break
    }
    case 'customer.subscription.updated': {
      const sub = event.data.object as Stripe.Subscription
      const orgId = sub.metadata?.organizationId
      const commercial = orgId
        ? await prisma.organizationCommercial.findUnique({ where: { organizationId: orgId } })
        : await prisma.organizationCommercial.findFirst({ where: { stripeSubscriptionId: sub.id } })
      if (!commercial) break
      const customerId = String(sub.customer)
      if (commercial.stripeCustomerId && commercial.stripeCustomerId !== customerId) {
        console.warn('[stripe] subscription.updated customer mismatch for org', commercial.organizationId)
        break
      }
      const priceId = sub.items.data[0]?.price.id
      if (!priceId) break
      await applyStripeSubscription({
        organizationId: commercial.organizationId,
        subscriptionId: sub.id,
        customerId,
        priceId,
        status: sub.status,
      })
      const plan = planFromPriceId(priceId)
      captureProductEvent({
        distinctId: `org:${commercial.organizationId}`,
        organizationId: commercial.organizationId,
        insertId: `stripe:${event.id}`,
        processPersonProfile: false,
        ga4: true,
        event: 'subscription_updated',
        properties: { plan: plan?.tier, status: sub.status },
      })
      break
    }
    case 'customer.subscription.deleted': {
      const sub = event.data.object as Stripe.Subscription
      const commercial = await prisma.organizationCommercial.findFirst({
        where: { stripeSubscriptionId: sub.id },
      })
      if (!commercial) break
      const customerId = String(sub.customer)
      if (commercial.stripeCustomerId && commercial.stripeCustomerId !== customerId) {
        console.warn('[stripe] subscription.deleted customer mismatch for org', commercial.organizationId)
        break
      }
      await clearStripeSubscription(commercial.organizationId)
      captureProductEvent({
        distinctId: `org:${commercial.organizationId}`,
        organizationId: commercial.organizationId,
        insertId: `stripe:${event.id}`,
        processPersonProfile: false,
        ga4: true,
        event: 'subscription_canceled',
      })
      break
    }
    case 'invoice.payment_failed': {
      const invoice = event.data.object as Stripe.Invoice
      const subscriptionId = invoice.parent?.subscription_details?.subscription
      if (!subscriptionId) break
      const commercial = await prisma.organizationCommercial.findFirst({
        where: { stripeSubscriptionId: String(subscriptionId) },
      })
      if (!commercial) break
      if (commercial.stripeCustomerId && invoice.customer && commercial.stripeCustomerId !== String(invoice.customer)) {
        console.warn('[stripe] invoice.payment_failed customer mismatch for org', commercial.organizationId)
        break
      }
      // Stripe retries a failed invoice; only the first failure starts the grace period,
      // and operator-locked statuses (suspended/churned) are guarded atomically in WHERE.
      await prisma.organizationCommercial.updateMany({
        where: {
          organizationId: commercial.organizationId,
          status: { notIn: ['grace', 'suspended', 'churned'] },
        },
        data: {
          status: 'grace',
          graceEndsAt: new Date(Date.now() + GRACE_DAYS * 24 * 3600 * 1000),
        },
      })
      break
    }
    default:
      break
  }

  return c.json({ received: true })
})
