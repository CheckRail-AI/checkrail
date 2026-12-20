import { env } from '../env.js'

const CONSENT_COOKIE = 'checkrail_consent'
const CONSENT_GRANTED = 'v1:granted'

export interface ProductAnalyticsConfig {
  posthogKey?: string
  posthogHost: string
  ga4MeasurementId?: string
  ga4ApiSecret?: string
}

export interface ProductEventInput {
  /** Opaque user or org identifier (never email or PII). */
  distinctId: string
  event: string
  organizationId?: string
  /** Optional idempotency key sent as PostHog `$insert_id` (e.g. Stripe webhook event.id). */
  insertId?: string
  /**
   * When false, sends `$process_person_profile: false` to PostHog so org-level
   * lifecycle counts never build person profiles for non-consenting visitors.
   */
  processPersonProfile?: boolean
  /**
   * Send to GA4 Measurement Protocol when GA4 env vars are set. Keep false for
   * browser-initiated events (already pushed via GTM dataLayer) to prevent GA4
   * double-counting; set true on server-only Stripe webhook events.
   */
  ga4?: boolean
  properties?: Record<string, string | number | boolean | null | undefined>
}

/** Returns true only when the browser sent `checkrail_consent=v1:granted`. */
export function hasAnalyticsConsent(cookieHeader?: string): boolean {
  if (!cookieHeader) return false
  const prefix = `${CONSENT_COOKIE}=`
  for (const raw of cookieHeader.split(';')) {
    const part = raw.trim()
    if (!part.startsWith(prefix)) continue
    try {
      return decodeURIComponent(part.slice(prefix.length)) === CONSENT_GRANTED
    } catch {
      return false
    }
  }
  return false
}

function cleanProperties(
  raw?: Record<string, string | number | boolean | null | undefined>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  if (!raw) return out
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined && v !== null) out[k] = v
  }
  return out
}

function redactSecrets(message: string): string {
  return message.replace(/([?&]api_secret=)[^&\s]+/gi, '$1[redacted]')
}

/**
 * Sends a pseudonymous server-side conversion/lifecycle event to PostHog EU
 * and (optionally, when `input.ga4 === true`) GA4 Measurement Protocol.
 * Never throws or blocks callers.
 *
 * ponytail: direct fetch() to PostHog /capture/ and GA4 MP avoids adding SDK
 * dependencies to apps/api; upgrade to a batched queue if event volume exceeds
 * ~100/s.
 */
export async function sendProductEvent(
  input: ProductEventInput,
  config: ProductAnalyticsConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const props = cleanProperties(input.properties)
  const requests: Promise<Response>[] = []

  if (config.posthogKey) {
    const posthogProps: Record<string, unknown> = {
      ...props,
      source: 'server',
      ...(input.processPersonProfile === false ? { $process_person_profile: false } : {}),
      ...(input.insertId ? { $insert_id: input.insertId } : {}),
      ...(input.organizationId
        ? {
            organization_id: input.organizationId,
            $groups: { organization: input.organizationId },
          }
        : {}),
    }
    requests.push(
      fetchImpl(`${config.posthogHost.replace(/\/+$/, '')}/capture/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          api_key: config.posthogKey,
          event: input.event,
          distinct_id: input.distinctId,
          properties: posthogProps,
          timestamp: new Date().toISOString(),
        }),
        signal: AbortSignal.timeout(3000),
      }),
    )
  }

  if (input.ga4 === true && config.ga4MeasurementId && config.ga4ApiSecret) {
    const url = new URL('https://www.google-analytics.com/mp/collect')
    url.searchParams.set('measurement_id', config.ga4MeasurementId)
    url.searchParams.set('api_secret', config.ga4ApiSecret)
    requests.push(
      fetchImpl(url.toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: input.distinctId,
          events: [
            {
              name: input.event,
              params: {
                ...props,
                ...(input.organizationId ? { organization_id: input.organizationId } : {}),
                source: 'server',
              },
            },
          ],
        }),
        signal: AbortSignal.timeout(3000),
      }),
    )
  }

  if (requests.length === 0) return

  const results = await Promise.allSettled(requests)
  for (const r of results) {
    if (r.status === 'fulfilled') {
      const res = r.value
      if (!res.ok) {
        console.warn('[analytics] upstream HTTP', res.status)
      }
      await res.body?.cancel().catch(() => {})
    } else {
      const detail = r.reason instanceof Error ? r.reason.message : String(r.reason)
      console.warn('[analytics] capture failed:', redactSecrets(detail))
    }
  }
}

/** Fire-and-forget wrapper using process env (no-op unless configured on Cloud). */
export function captureProductEvent(input: ProductEventInput): void {
  if (!env.posthogKey && !(input.ga4 === true && env.ga4MeasurementId && env.ga4ApiSecret)) return
  void sendProductEvent(input, {
    posthogKey: env.posthogKey,
    posthogHost: env.posthogHost,
    ga4MeasurementId: env.ga4MeasurementId,
    ga4ApiSecret: env.ga4ApiSecret,
  }).catch((err) => {
    const detail = err instanceof Error ? err.message : String(err)
    console.warn('[analytics] capture failed:', redactSecrets(detail))
  })
}
