import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  CONSENT_COOKIE,
  CONSENT_DENIED,
  CONSENT_GRANTED,
  isSensitiveAuthUrl,
  maskReplayAttribute,
  parseConsentCookie,
  sanitizePostHogProperties,
  sanitizeTrackingUrl,
} from '../src/lib/analytics'
import {
  extractClientIp,
  INGEST_MAX_BODY_BYTES,
  INGEST_RATE_LIMIT_MAX,
  resetIngestRateLimit,
} from '../src/lib/ingest-proxy'
import { GET, HEAD, OPTIONS, POST } from '../src/app/ingest/[[...path]]/route'

const originalFetch = globalThis.fetch
const originalKey = process.env.POSTHOG_KEY
const originalPublicKey = process.env.NEXT_PUBLIC_POSTHOG_KEY
const originalProxyHops = process.env.TRUSTED_PROXY_HOPS

afterEach(() => {
  globalThis.fetch = originalFetch
  resetIngestRateLimit()
  if (originalKey === undefined) delete process.env.POSTHOG_KEY
  else process.env.POSTHOG_KEY = originalKey
  if (originalPublicKey === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_KEY
  else process.env.NEXT_PUBLIC_POSTHOG_KEY = originalPublicKey
  if (originalProxyHops === undefined) delete process.env.TRUSTED_PROXY_HOPS
  else process.env.TRUSTED_PROXY_HOPS = originalProxyHops
})

describe('admin analytics helpers', () => {
  it('sanitizeTrackingUrl strips sensitive params while preserving utm_*, ref, gclid, and checkout', () => {
    const dirty =
      'https://app.checkrail.ai/accept-invite?token=sec_123&code=oauth_abc&state=xyz&email=a@b.com&next=/settings&utm_source=linkedin&utm_campaign=launch&ref=ph&gclid=g1&checkout=success'
    assert.equal(
      sanitizeTrackingUrl(dirty),
      'https://app.checkrail.ai/accept-invite?utm_source=linkedin&utm_campaign=launch&ref=ph&gclid=g1&checkout=success',
    )
    assert.equal(sanitizeTrackingUrl('https://app.checkrail.ai/login?token=secret'), 'https://app.checkrail.ai/login')
  })

  it('sanitizePostHogProperties scrubs top-level and nested $set / $set_once URL keys', () => {
    const props = sanitizePostHogProperties({
      $current_url: 'https://app.checkrail.ai/accept-invite?token=secret&utm_source=email',
      $referrer: 'https://app.checkrail.ai/login?code=oauth_code',
      $set: {
        $current_url: 'https://app.checkrail.ai/link/github?state=xyz',
      },
      $set_once: {
        $initial_current_url: 'https://app.checkrail.ai/accept-invite?token=secret&ref=invite',
        $initial_referrer: 'https://mail.example/msg?email=a@b.com',
      },
    })
    assert.equal(props.$current_url, 'https://app.checkrail.ai/accept-invite?utm_source=email')
    assert.equal(props.$referrer, 'https://app.checkrail.ai/login')
    assert.equal((props.$set as Record<string, unknown>).$current_url, 'https://app.checkrail.ai/link/github')
    assert.equal(
      (props.$set_once as Record<string, unknown>).$initial_current_url,
      'https://app.checkrail.ai/accept-invite?ref=invite',
    )
    assert.equal((props.$set_once as Record<string, unknown>).$initial_referrer, 'https://mail.example/msg')
  })

  it('parseConsentCookie parses valid values and ignores malformed encoding', () => {
    assert.equal(parseConsentCookie(''), null)
    assert.equal(parseConsentCookie('a=1; checkrail_consent=v1%3Agranted; b=2'), 'granted')
    assert.equal(parseConsentCookie('checkrail_consent=v1%3Adenied'), 'denied')
    assert.equal(parseConsentCookie('checkrail_consent=%E0%A4%A'), null)
    assert.equal(parseConsentCookie('checkrail_consent=other'), null)
  })

  it('isSensitiveAuthUrl detects /accept-invite, /link/*, and sensitive query params', () => {
    assert.equal(isSensitiveAuthUrl('https://app.checkrail.ai/accept-invite'), true)
    assert.equal(isSensitiveAuthUrl('https://app.checkrail.ai/accept-invite/success'), true)
    assert.equal(isSensitiveAuthUrl('https://app.checkrail.ai/link'), true)
    assert.equal(isSensitiveAuthUrl('https://app.checkrail.ai/link/github'), true)
    assert.equal(isSensitiveAuthUrl('https://app.checkrail.ai/login?token=abc'), true)
    assert.equal(isSensitiveAuthUrl('https://app.checkrail.ai/login?code=123'), true)
    assert.equal(isSensitiveAuthUrl('https://app.checkrail.ai/login?state=xyz'), true)
    assert.equal(isSensitiveAuthUrl('https://app.checkrail.ai/login?email=a@b.com'), true)
    assert.equal(isSensitiveAuthUrl('https://app.checkrail.ai/settings/org?utm_source=docs'), false)
  })

  it('maskReplayAttribute hides labels and link targets but keeps layout attributes', () => {
    for (const name of ['aria-label', 'title', 'placeholder', 'alt', 'value', 'id', 'data-anything-new']) {
      assert.equal(maskReplayAttribute(name, 'jo@acme.com laptop', { tagName: 'BUTTON' }), '*')
    }
    assert.equal(maskReplayAttribute('href', '/connectors/acme-crm', { tagName: 'A' }), '*')
    assert.equal(maskReplayAttribute('href', '/_next/app.css', { tagName: 'LINK' }), '/_next/app.css')
    assert.equal(maskReplayAttribute('_cssText', '.btn { color: red; }', { tagName: 'LINK' }), '.btn { color: red; }')
    assert.equal(maskReplayAttribute('class', 'btn btn-sm'), 'btn btn-sm')
    assert.equal(maskReplayAttribute('viewBox', '0 0 24 24', { tagName: 'svg' }), '0 0 24 24')
  })

  it('trackPageView stops Session Replay and skips $pageview on sensitive SPA routes, resuming only on non-sensitive routes when consented', async () => {
    // Load an isolated module instance so singleton state (bootedPostHog/stoppedReplay) never leaks to other tests.
    const modUrl = new URL('../src/lib/analytics.ts', import.meta.url)
    modUrl.searchParams.set('test', 'trackPageView')
    const { trackPageView } = (await import(modUrl.href)) as typeof import('../src/lib/analytics')
    const origWindow = (globalThis as Record<string, unknown>).window
    const origDocument = (globalThis as Record<string, unknown>).document
    const calls: string[] = []
    let replayConfig: Record<string, unknown> = {}
    const fakePosthog = {
      __SV: 1,
      init: (_token: string, config: Record<string, unknown>) => {
        calls.push('init')
        replayConfig = config.session_recording as Record<string, unknown>
      },
      opt_in_capturing: () => calls.push('opt_in'),
      startSessionRecording: () => calls.push('start_replay'),
      stopSessionRecording: () => calls.push('stop_replay'),
      capture: (event: string, props?: Record<string, unknown>) =>
        calls.push(`capture:${event}:${String(props?.$current_url ?? '')}`),
    }
    const loc = { pathname: '/settings/org', search: '', origin: 'https://app.checkrail.ai', hostname: 'app.checkrail.ai', protocol: 'https:' }
    let cookie = `${CONSENT_COOKIE}=${encodeURIComponent(CONSENT_GRANTED)}`
    ;(globalThis as Record<string, unknown>).window = { location: loc, posthog: fakePosthog }
    ;(globalThis as Record<string, unknown>).document = {
      get cookie() {
        return cookie
      },
      querySelector: (selector: string) => {
        if (selector === 'meta[name="checkrail-posthog-key"]') return { getAttribute: () => 'phc_test_key' }
        if (selector === 'meta[name="checkrail-posthog-host"]') return { getAttribute: () => '/ingest' }
        return null
      },
    }

    try {
      // 1. Initial non-sensitive route boots PostHog and captures $pageview.
      trackPageView('https://app.checkrail.ai/settings/org')
      assert.ok(calls.includes('init'))
      // PostHog silently ignores unknown keys, so pin the exact set of names that do the masking.
      assert.deepEqual(Object.keys(replayConfig).sort(), ['maskAllInputs', 'maskAttributeFn', 'maskTextSelector', 'recordCrossOriginIframes'])
      assert.equal(replayConfig.maskAllInputs, true)
      assert.equal(replayConfig.maskTextSelector, '*')
      assert.ok(calls.includes('capture:$pageview:https://app.checkrail.ai/settings/org'))

      // 2. SPA navigation into /link/github stops replay and skips $pageview.
      calls.length = 0
      loc.pathname = '/link/github'
      loc.search = ''
      trackPageView('https://app.checkrail.ai/link/github')
      assert.deepEqual(calls, ['stop_replay'])

      // 3. SPA navigation into a query-param sensitive route also stops replay and skips $pageview.
      calls.length = 0
      loc.pathname = '/login'
      loc.search = '?token=secret123'
      trackPageView('https://app.checkrail.ai/login?token=secret123')
      assert.deepEqual(calls, ['stop_replay'])

      // 4. Returning to a non-sensitive route while consented resumes replay and captures $pageview.
      calls.length = 0
      loc.pathname = '/bundles'
      loc.search = ''
      trackPageView('https://app.checkrail.ai/bundles')
      assert.deepEqual(calls, ['start_replay', 'capture:$pageview:https://app.checkrail.ai/bundles'])

      // 5. Navigate into /accept-invite, then revoke consent -> returning to / must NOT resume replay.
      calls.length = 0
      loc.pathname = '/accept-invite'
      trackPageView('https://app.checkrail.ai/accept-invite')
      assert.deepEqual(calls, ['stop_replay'])

      calls.length = 0
      cookie = `${CONSENT_COOKIE}=${encodeURIComponent(CONSENT_DENIED)}`
      loc.pathname = '/'
      trackPageView('https://app.checkrail.ai/')
      assert.deepEqual(calls, [])
    } finally {
      if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = origWindow
      if (origDocument === undefined) delete (globalThis as Record<string, unknown>).document
      else (globalThis as Record<string, unknown>).document = origDocument
    }
  })
})

describe('admin /ingest proxy route handler', () => {
  it('returns 404 when POSTHOG_KEY is unset (self-hosted isolation)', async () => {
    delete process.env.POSTHOG_KEY
    delete process.env.NEXT_PUBLIC_POSTHOG_KEY
    let fetched = false
    globalThis.fetch = async () => {
      fetched = true
      return new Response('ok')
    }

    const res = await GET(new Request('https://app.checkrail.ai/ingest/static/array.js'))
    assert.equal(res.status, 404)
    assert.equal(fetched, false)
  })

  it('enforces header allowlist (drops cookie, authorization, origin, referer, custom headers) and hardens response headers', async () => {
    process.env.POSTHOG_KEY = 'phc_test_123'
    let seenUrl = ''
    let seenHeaders: Headers | null = null
    globalThis.fetch = async (input, init) => {
      seenUrl = String(input)
      seenHeaders = new Headers(init?.headers)
      return new Response('console.log(1)', {
        status: 200,
        headers: {
          'content-type': 'application/javascript',
          'content-encoding': 'zstd',
          'set-cookie': 'ph=1; Path=/',
          'access-control-allow-origin': 'https://evil.example',
          'access-control-allow-credentials': 'true',
          'x-upstream-internal': 'leak',
        },
      })
    }

    const res = await GET(
      new Request('https://app.checkrail.ai/ingest/static/array.js?v=1', {
        headers: {
          cookie: 'better-auth.session_token=secret',
          authorization: 'Bearer secret',
          'proxy-authorization': 'Basic secret',
          'x-api-key': 'secret',
          'x-forwarded-for': '203.0.113.10',
          origin: 'https://evil.example',
          referer: 'https://app.checkrail.ai/accept-invite?token=secret_invite',
          'accept-encoding': 'gzip, br, zstd',
          accept: '*/*',
          'user-agent': 'CheckRail-Test/1.0',
        },
      }),
    )

    assert.equal(seenUrl, 'https://eu-assets.i.posthog.com/static/array.js?v=1')
    assert.equal(seenHeaders!.get('cookie'), null)
    assert.equal(seenHeaders!.get('authorization'), null)
    assert.equal(seenHeaders!.get('proxy-authorization'), null)
    assert.equal(seenHeaders!.get('x-api-key'), null)
    assert.equal(seenHeaders!.get('x-forwarded-for'), null)
    assert.equal(seenHeaders!.get('origin'), null)
    assert.equal(seenHeaders!.get('referer'), null)
    assert.equal(seenHeaders!.get('accept-encoding'), null)
    assert.equal(seenHeaders!.get('accept'), '*/*')
    assert.equal(seenHeaders!.get('user-agent'), 'CheckRail-Test/1.0')
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('set-cookie'), null)
    assert.equal(res.headers.get('access-control-allow-origin'), null)
    assert.equal(res.headers.get('access-control-allow-credentials'), null)
    assert.equal(res.headers.get('x-upstream-internal'), null)
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('x-frame-options'), 'DENY')
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'")
    assert.equal(res.headers.get('content-encoding'), null)
    assert.equal(res.headers.get('cache-control'), 'public, max-age=86400')
  })

  it('enforces strict path and method allowlists (blocks arbitrary upstream paths and wrong methods)', async () => {
    process.env.POSTHOG_KEY = 'phc_test_123'
    const seenUrls: string[] = []
    globalThis.fetch = async (input) => {
      seenUrls.push(String(input))
      return new Response('ok', { status: 200 })
    }

    // Disallowed upstream paths (including unrelated PostHog project keys on /array/<key>/config.js) -> 404
    for (const disallowed of [
      '/ingest/',
      '/ingest/api/projects/1/persons',
      '/ingest/admin/login',
      '/ingest/static/index.html',
      '/ingest/static/nested/array.js',
      '/ingest/array/not-a-key/config.js',
      '/ingest/array/phc_other_project/config.js',
      '/ingest/array/phc_other_project/config',
    ]) {
      const res = await GET(new Request(`https://app.checkrail.ai${disallowed}`))
      assert.equal(res.status, 404, `expected 404 for ${disallowed}`)
    }

    // Wrong methods -> 405
    assert.equal((await POST(new Request('https://app.checkrail.ai/ingest/static/array.js', { method: 'POST', body: '{}' }))).status, 405)
    assert.equal((await POST(new Request('https://app.checkrail.ai/ingest/array/phc_test_123/config.js', { method: 'POST', body: '{}' }))).status, 405)
    assert.equal((await HEAD(new Request('https://app.checkrail.ai/ingest/e/', { method: 'HEAD' }))).status, 405)
    assert.equal(seenUrls.length, 0)

    // Allowed endpoints succeed (remote config matches the configured key and does not force 24h cache)
    const configRes = await GET(new Request('https://app.checkrail.ai/ingest/array/phc_test_123/config.js'))
    assert.equal(configRes.status, 200)
    assert.equal(configRes.headers.get('cache-control'), 'no-store')
    assert.equal((await POST(new Request('https://app.checkrail.ai/ingest/i/v0/e/', { method: 'POST', body: '{}' }))).status, 200)
    assert.equal((await POST(new Request('https://app.checkrail.ai/ingest/flags/', { method: 'POST', body: '{}' }))).status, 200)
    assert.deepEqual(seenUrls, [
      'https://eu-assets.i.posthog.com/array/phc_test_123/config.js',
      'https://eu.i.posthog.com/i/v0/e/',
      'https://eu.i.posthog.com/flags/',
    ])
  })

  it('preserves upstream Cache-Control on remote config instead of forcing 24h static caching', async () => {
    delete process.env.POSTHOG_KEY
    process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_public_key_99'
    globalThis.fetch = async () =>
      new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=30' },
      })

    const res = await GET(new Request('https://app.checkrail.ai/ingest/array/phc_public_key_99/config'))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'public, max-age=30')

    // Unrelated project key is rejected even when only NEXT_PUBLIC_POSTHOG_KEY is set.
    const other = await GET(new Request('https://app.checkrail.ai/ingest/array/phc_unrelated/config'))
    assert.equal(other.status, 404)
  })

  it('does not attach a body to OPTIONS requests', async () => {
    process.env.POSTHOG_KEY = 'phc_test_123'
    let seenBody: BodyInit | null | undefined = 'unset'
    globalThis.fetch = async (_input, init) => {
      seenBody = init?.body
      return new Response(null, { status: 204 })
    }
    const res = await OPTIONS(new Request('https://app.checkrail.ai/ingest/e/', { method: 'OPTIONS' }))
    assert.equal(res.status, 204)
    assert.equal(seenBody, undefined)
  })

  it('rejects scheme-relative/traversal paths with 400 and oversized bodies (declared or streamed) with 413', async () => {
    process.env.POSTHOG_KEY = 'phc_test_123'
    let fetched = false
    globalThis.fetch = async () => {
      fetched = true
      return new Response('nope')
    }

    for (const bad of ['/ingest//attacker.example/x', '/ingest/%5cattacker.example/x', '/ingest/static/..%2fsecret', '/ingest/static/%00array.js']) {
      const res = await GET(new Request(`https://app.checkrail.ai${bad}`))
      assert.equal(res.status, 400, `expected 400 for ${bad}`)
    }

    const oversizedDeclared = await POST(
      new Request('https://app.checkrail.ai/ingest/e/', {
        method: 'POST',
        headers: { 'content-length': String(6 * 1024 * 1024) },
        body: 'x',
      }),
    )
    assert.equal(oversizedDeclared.status, 413)

    // Oversized body without a content-length header must also be caught while streaming.
    const bigChunk = new Uint8Array(INGEST_MAX_BODY_BYTES + 1)
    const oversizedStreamed = await POST(
      new Request('https://app.checkrail.ai/ingest/e/', {
        method: 'POST',
        body: bigChunk,
      }),
    )
    assert.equal(oversizedStreamed.status, 413)
    assert.equal(fetched, false)
  })

  it('rate-limits per client IP with 429 and Retry-After', async () => {
    process.env.POSTHOG_KEY = 'phc_test_123'
    globalThis.fetch = async () => new Response('ok', { status: 200 })

    for (let i = 0; i < INGEST_RATE_LIMIT_MAX; i++) {
      const res = await POST(
        new Request('https://app.checkrail.ai/ingest/e/', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.42' },
          body: '{}',
        }),
      )
      assert.equal(res.status, 200, `request ${i + 1} should be allowed`)
    }

    const throttled = await POST(
      new Request('https://app.checkrail.ai/ingest/e/', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.42' },
        body: '{}',
      }),
    )
    assert.equal(throttled.status, 429)
    assert.ok(Number(throttled.headers.get('retry-after')) >= 1)

    // A different client IP is unaffected.
    const otherIp = await POST(
      new Request('https://app.checkrail.ai/ingest/e/', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.99' },
        body: '{}',
      }),
    )
    assert.equal(otherIp.status, 200)
  })

  it('extractClientIp ignores x-real-ip and untrusted forwarding headers when TRUSTED_PROXY_HOPS=0 or chain is short', () => {
    process.env.TRUSTED_PROXY_HOPS = '0'
    assert.equal(
      extractClientIp(new Headers({ 'x-forwarded-for': '203.0.113.5', 'x-real-ip': '203.0.113.6' })),
      'unknown',
    )

    process.env.TRUSTED_PROXY_HOPS = '1'
    assert.equal(extractClientIp(new Headers({ 'x-real-ip': '203.0.113.6' })), 'unknown')
    assert.equal(
      extractClientIp(new Headers({ 'x-forwarded-for': '198.51.100.1, 203.0.113.9', 'x-real-ip': '10.0.0.1' })),
      '203.0.113.9',
    )

    process.env.TRUSTED_PROXY_HOPS = '2'
    assert.equal(extractClientIp(new Headers({ 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.6' })), 'unknown')
    assert.equal(
      extractClientIp(new Headers({ 'x-forwarded-for': '192.0.2.1, 198.51.100.2, 203.0.113.9' })),
      '198.51.100.2',
    )
  })

  it('returns 502 when upstream PostHog fetch throws', async () => {
    process.env.POSTHOG_KEY = 'phc_test_123'
    globalThis.fetch = async () => {
      throw new Error('ECONNREFUSED')
    }
    const res = await POST(new Request('https://app.checkrail.ai/ingest/e/', { method: 'POST', body: '{}' }))
    assert.equal(res.status, 502)
  })
})
