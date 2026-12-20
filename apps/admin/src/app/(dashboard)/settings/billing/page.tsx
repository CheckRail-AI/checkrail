'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { SettingsHeader } from '@/components/section-nav'
import { apiFetch, ApiError } from '@/lib/api'
import { trackEvent } from '@/lib/analytics'
import { useSession } from '@/lib/session'
import { safeHttpUrl } from '@/lib/utils'
import type { BillingSummary } from '@/lib/rbac'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'

// ponytail: mirrors UNLIMITED_SEATS in apps/api/src/lib/commercial.ts (self-hosted, ADR-0026).
const UNLIMITED_SEATS = 1_000_000

type Interval = 'month' | 'year'
type CheckoutPlan = { tier: 'starter' | 'team' | 'business'; seatLimit: number; intervals: Interval[] }
const PLAN_NAMES: Record<CheckoutPlan['tier'], string> = { starter: 'Starter', team: 'Team', business: 'Business' }

function seats(c: BillingSummary): string {
  return c.seatLimit >= UNLIMITED_SEATS ? `${c.activeSeats} (unlimited)` : `${c.activeSeats}/${c.seatLimit}`
}

export default function BillingSettingsPage() {
  const { hasRole } = useSession()
  const router = useRouter()
  const searchParams = useSearchParams()
  const [commercial, setCommercial] = useState<BillingSummary | null>(null)
  const [stripeConfigured, setStripeConfigured] = useState(false)
  const [plans, setPlans] = useState<CheckoutPlan[]>([])
  const [subscribed, setSubscribed] = useState(false)
  const [hasStripeCustomer, setHasStripeCustomer] = useState(false)
  const [interval, setBillingInterval] = useState<Interval>('month')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const trackedSuccessRef = useRef(false)

  useEffect(() => {
    if (searchParams.get('checkout') === 'success' && !trackedSuccessRef.current) {
      trackedSuccessRef.current = true
      trackEvent('checkout_completed', { source: 'redirect' })
    }
  }, [searchParams])

  useEffect(() => {
    if (!hasRole('admin')) {
      router.replace('/')
      return
    }
    apiFetch<{
      commercial: BillingSummary
      stripeConfigured: boolean
      subscribed?: boolean
      hasStripeCustomer?: boolean
      checkout?: CheckoutPlan[]
    }>('/v1/billing/status')
      .then((d) => {
        setCommercial(d.commercial)
        setStripeConfigured(d.stripeConfigured)
        setSubscribed(Boolean(d.subscribed))
        setHasStripeCustomer(Boolean(d.hasStripeCustomer))
        setPlans(d.checkout ?? [])
        if (!(d.checkout ?? []).some((p) => p.intervals.includes('month'))) setBillingInterval('year')
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load billing'))
      .finally(() => setLoading(false))
  }, [hasRole, router])

  async function checkout(plan: CheckoutPlan['tier']) {
    setError(null)
    try {
      const { url } = await apiFetch<{ url: string | null }>('/v1/billing/checkout-session', {
        method: 'POST',
        body: JSON.stringify({ plan, interval }),
      })
      // PostHog receives the authoritative server-side checkout_started event from apps/api.
      const safeUrl = safeHttpUrl(url)
      if (safeUrl) window.location.href = safeUrl
      else if (url) setError('Invalid checkout redirect URL')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Checkout failed')
    }
  }

  async function openPortal() {
    setError(null)
    try {
      const { url } = await apiFetch<{ url: string }>('/v1/billing/portal-session', {
        method: 'POST',
        body: '{}',
      })
      const safeUrl = safeHttpUrl(url)
      if (safeUrl) window.location.href = safeUrl
      else if (url) setError('Invalid billing portal URL')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Portal failed')
    }
  }

  if (!hasRole('admin')) return null

  const checkoutResult = searchParams.get('checkout')
  const yearly =
    plans.some((p) => p.intervals.includes('year')) && plans.some((p) => p.intervals.includes('month'))
  const buyable = plans.filter((p) => p.intervals.includes(interval))
  // A subscribed org changes plan in the Stripe portal (proration there), never via a second checkout.
  const canBuy = commercial != null && !subscribed && (commercial.planTier === 'trial' || commercial.planTier === 'free')

  return (
    <div className="space-y-6">
      <SettingsHeader description="Plan, active seats, and subscription management." />

      {checkoutResult === 'success' ? (
        <Alert>
          <AlertDescription>Checkout completed — subscription will activate shortly.</AlertDescription>
        </Alert>
      ) : null}
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {loading ? (
        <Skeleton className="h-40 w-full" />
      ) : commercial ? (
        <>
          {commercial.status === 'trial' && commercial.trialDaysRemaining > 0 ? (
            <Alert>
              <AlertDescription>
                Trial: {commercial.trialDaysRemaining} day(s) left — {seats(commercial)} seats used.
              </AlertDescription>
            </Alert>
          ) : null}
          {commercial.status === 'grace' ? (
            <Alert variant="destructive">
              <AlertDescription>
                {!subscribed
                  ? `${commercial.activeSeats} active Members; your plan covers ${commercial.seatLimit}. Upgrade or deactivate Members`
                  : 'Your last payment failed. Update your payment method in Manage subscription'}
                {commercial.graceEndsAt ? ` by ${new Date(commercial.graceEndsAt).toLocaleDateString()}` : ''}.
              </AlertDescription>
            </Alert>
          ) : null}

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Current plan</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <dl className="grid grid-cols-2 gap-3 text-sm">
                <dt className="text-muted-foreground">Status</dt>
                <dd>
                  <span className={commercial.status === 'grace' || commercial.status === 'suspended' ? 'badge b-deny' : 'badge b-allow'}>
                    {commercial.status}
                  </span>
                </dd>
                <dt className="text-muted-foreground">Plan</dt>
                <dd className="capitalize">{commercial.planTier}</dd>
                <dt className="text-muted-foreground">Seats</dt>
                <dd className="space-y-1.5">
                  <div>{seats(commercial)}</div>
                  {commercial.seatLimit < UNLIMITED_SEATS && commercial.seatLimit > 0 ? (
                    <div
                      className="progress max-w-[200px]"
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={commercial.seatLimit}
                      aria-valuenow={commercial.activeSeats}
                      aria-label="Seat usage"
                    >
                      <div style={{ width: `${Math.min(100, (commercial.activeSeats / commercial.seatLimit) * 100)}%` }} />
                    </div>
                  ) : null}
                </dd>
              </dl>
              {commercial.deploymentMode === 'self_hosted' ? (
                <p className="text-sm text-muted-foreground">
                  Self-hosted: every feature, no subscription. CheckRail is open source under AGPL-3.0.
                </p>
              ) : stripeConfigured ? (
                <div className="space-y-3">
                  {canBuy ? (
                    <>
                      {yearly ? (
                        <div className="flex gap-2" role="group" aria-label="Billing interval">
                          {(['month', 'year'] as const).map((i) => (
                            <Button
                              key={i}
                              size="sm"
                              variant={interval === i ? 'default' : 'outline'}
                              aria-pressed={interval === i}
                              onClick={() => setBillingInterval(i)}
                            >
                              {i === 'month' ? 'Monthly' : 'Yearly'}
                            </Button>
                          ))}
                        </div>
                      ) : null}
                      <div className="flex flex-wrap gap-2">
                        {buyable.map((p) => (
                          <Button key={p.tier} onClick={() => void checkout(p.tier)}>
                            {PLAN_NAMES[p.tier]} — up to {p.seatLimit} seats
                          </Button>
                        ))}
                      </div>
                    </>
                  ) : null}
                  {hasStripeCustomer ? (
                    <div className="flex flex-wrap gap-2">
                      <Button variant="outline" onClick={() => void openPortal()}>
                        {subscribed ? 'Change plan or payment method' : 'Billing history'}
                      </Button>
                    </div>
                  ) : null}
                  <p className="text-sm text-muted-foreground">
                    One flat price per organization within each plan. Free covers up to 5 seats. More than 200
                    seats? <a className="underline" href="mailto:founders@checkrail.ai?subject=CheckRail%20Enterprise">Contact us for Enterprise</a>.
                  </p>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Stripe is not configured on this API instance. Contact your platform operator to
                  upgrade.
                </p>
              )}
            </CardContent>
          </Card>
        </>
      ) : null}
    </div>
  )
}
