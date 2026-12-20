import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5433/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { hasAnalyticsConsent, sendProductEvent } = await import('../src/lib/analytics.js')
const { resolveProductAnalyticsEnv } = await import('../src/env.js')

describe('server-side product analytics', () => {
  it('resolveProductAnalyticsEnv always strips keys on self_hosted and ignores relative POSTHOG_HOST when unset', () => {
    const sh = resolveProductAnalyticsEnv(
      {
        POSTHOG_KEY: 'phc_secret',
        POSTHOG_HOST: '/ingest',
        GA4_MEASUREMENT_ID: 'G-123',
        GA4_API_SECRET: 'sec',
      },
      'self_hosted',
    )
    assert.equal(sh.posthogKey, undefined)
    assert.equal(sh.ga4MeasurementId, undefined)
    assert.equal(sh.ga4ApiSecret, undefined)
    assert.equal(sh.posthogHost, 'https://eu.i.posthog.com')

    const cloudUnset = resolveProductAnalyticsEnv({ POSTHOG_HOST: '/ingest' }, 'cloud')
    assert.equal(cloudUnset.posthogKey, undefined)
    assert.equal(cloudUnset.posthogHost, 'https://eu.i.posthog.com')

    const cloudSet = resolveProductAnalyticsEnv(
      { POSTHOG_KEY: 'phc_live', POSTHOG_HOST: 'https://eu.i.posthog.com/path' },
      'cloud',
    )
    assert.equal(cloudSet.posthogKey, 'phc_live')
    assert.equal(cloudSet.posthogHost, 'https://eu.i.posthog.com')
  })

  it('parses checkrail_consent cookie safely', () => {
    assert.equal(hasAnalyticsConsent(undefined), false)
    assert.equal(hasAnalyticsConsent('foo=bar; checkrail_consent=v1%3Agranted'), true)
    assert.equal(hasAnalyticsConsent('checkrail_consent=v1%3Adenied'), false)
    assert.equal(hasAnalyticsConsent('checkrail_consent=%E0%A4%A'), false)
  })

  it('makes no network calls when PostHog and GA4 are unset', async () => {
    let calls = 0
    const mockFetch: typeof fetch = async () => {
      calls++
      return new Response('{}', { status: 200 })
    }

    await sendProductEvent(
      { distinctId: 'user-1', organizationId: 'org-1', event: 'organization_created', properties: { trial: true } },
      { posthogHost: 'https://eu.i.posthog.com' },
      mockFetch,
    )

    assert.equal(calls, 0)
  })

  it('sends GA4 MP only when ga4: true and sets $process_person_profile: false when requested', async () => {
    const requests: { url: string; body: Record<string, unknown> }[] = []
    const mockFetch: typeof fetch = async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      return new Response('{"status":1}', { status: 200 })
    }

    const cfg = {
      posthogKey: 'phc_test_key',
      posthogHost: 'https://eu.i.posthog.com',
      ga4MeasurementId: 'G-TEST123',
      ga4ApiSecret: 'secret-xyz',
    }

    // Browser-initiated event: ga4 omitted -> PostHog only (no GA4 double-count).
    await sendProductEvent(
      {
        distinctId: 'org:org-42',
        organizationId: 'org-42',
        processPersonProfile: false,
        event: 'organization_created',
        properties: { trial: true },
      },
      cfg,
      mockFetch,
    )
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.url, 'https://eu.i.posthog.com/capture/')
    assert.equal((requests[0]!.body.properties as Record<string, unknown>).$process_person_profile, false)

    // Server-only Stripe webhook event: ga4: true -> both PostHog ($insert_id) and GA4 MP.
    requests.length = 0
    await sendProductEvent(
      {
        distinctId: 'org:org-42',
        organizationId: 'org-42',
        insertId: 'stripe:evt_123',
        processPersonProfile: false,
        ga4: true,
        event: 'subscription_activated',
        properties: { plan: 'team', seat_limit: 75, ignored: undefined },
      },
      cfg,
      mockFetch,
    )

    assert.equal(requests.length, 2)
    const ph = requests.find((r) => r.url === 'https://eu.i.posthog.com/capture/')
    assert.ok(ph, 'expected PostHog EU capture request')
    const phProps = ph.body.properties as Record<string, unknown>
    assert.equal(phProps.plan, 'team')
    assert.equal(phProps.seat_limit, 75)
    assert.equal(phProps.source, 'server')
    assert.equal(phProps.organization_id, 'org-42')
    assert.equal(phProps.$insert_id, 'stripe:evt_123')
    assert.equal(phProps.$process_person_profile, false)
    assert.deepEqual(phProps.$groups, { organization: 'org-42' })
    assert.ok(!('ignored' in phProps))

    const ga = requests.find((r) => r.url.startsWith('https://www.google-analytics.com/mp/collect'))
    assert.ok(ga, 'expected GA4 Measurement Protocol request')
    assert.ok(ga.url.includes('measurement_id=G-TEST123'))
    assert.ok(ga.url.includes('api_secret=secret-xyz'))
    assert.equal(ga.body.client_id, 'org:org-42')
  })

  it('cancels response bodies, warns on non-2xx, and redacts api_secret on rejection', async () => {
    const warnings: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '))

    let canceled = false
    try {
      const statusFetch: typeof fetch = async () =>
        ({
          ok: false,
          status: 401,
          body: {
            cancel: async () => {
              canceled = true
            },
          },
        }) as unknown as Response

      await sendProductEvent(
        { distinctId: 'user-1', event: 'checkout_started' },
        { posthogKey: 'phc_test_key', posthogHost: 'https://eu.i.posthog.com' },
        statusFetch,
      )
      assert.equal(canceled, true)
      assert.ok(warnings.some((w) => w.includes('401')))

      const failingFetch: typeof fetch = async () => {
        throw new Error('fetch failed for https://www.google-analytics.com/mp/collect?measurement_id=G-1&api_secret=super-secret-token')
      }
      await assert.doesNotReject(() =>
        sendProductEvent(
          { distinctId: 'user-1', ga4: true, event: 'subscription_activated' },
          { posthogHost: 'https://eu.i.posthog.com', ga4MeasurementId: 'G-1', ga4ApiSecret: 'super-secret-token' },
          failingFetch,
        ),
      )
      assert.ok(warnings.every((w) => !w.includes('super-secret-token')))
      assert.ok(warnings.some((w) => w.includes('api_secret=[redacted]')))
    } finally {
      console.warn = origWarn
    }
  })
})
