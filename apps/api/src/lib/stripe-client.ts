import Stripe from 'stripe'
import { env } from '../env.js'
import { PLAN_SEAT_LIMITS } from './commercial.js'

let stripe: Stripe | null = null

export function getStripe(): Stripe | null {
  if (!env.stripeSecretKey) return null
  if (!stripe) {
    stripe = new Stripe(env.stripeSecretKey)
  }
  return stripe
}

export type PaidTier = 'starter' | 'team' | 'business' | 'enterprise'
export type BillingInterval = 'month' | 'year'
/** Plans an org admin can buy at checkout (ADR-0028); `enterprise` is not sold there. */
export const CHECKOUT_TIERS = ['starter', 'team', 'business'] as const

/** Every Stripe price this API knows. A price not listed here grants nothing (ADR-0028). */
function priceCatalog(): { priceId: string | undefined; tier: PaidTier; interval: BillingInterval }[] {
  return [
    { priceId: env.stripeStarterPriceId, tier: 'starter', interval: 'month' },
    { priceId: env.stripeStarterYearlyPriceId, tier: 'starter', interval: 'year' },
    { priceId: env.stripeTeamPriceId, tier: 'team', interval: 'month' },
    { priceId: env.stripeTeamYearlyPriceId, tier: 'team', interval: 'year' },
    { priceId: env.stripeBusinessPriceId, tier: 'business', interval: 'month' },
    { priceId: env.stripeBusinessYearlyPriceId, tier: 'business', interval: 'year' },
    { priceId: env.stripeEnterprisePriceId, tier: 'enterprise', interval: 'month' },
  ]
}

export function planFromPriceId(priceId: string): { tier: PaidTier; seatLimit: number } | null {
  const hit = priceCatalog().find((p) => p.priceId && p.priceId === priceId)
  return hit ? { tier: hit.tier, seatLimit: PLAN_SEAT_LIMITS[hit.tier] } : null
}

export function priceIdFor(tier: PaidTier, interval: BillingInterval): string | undefined {
  return priceCatalog().find((p) => p.tier === tier && p.interval === interval)?.priceId
}
