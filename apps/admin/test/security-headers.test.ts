import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { NextRequest } from 'next/server'
import nextConfig from '../next.config'
import { config as proxyConfig, proxy } from '../src/proxy'
import { resolveServerApiUrl, safeHttpUrl } from '../src/lib/utils'
import {
  buildAdminCsp,
  generateCspNonce,
  HSTS_HEADER,
  isHttpsRequest,
  PERMISSIONS_POLICY,
  referrerPolicyForPath,
  resolvePosthogConnectOrigin,
} from '../src/lib/security-headers'

const originalApiUrl = process.env.API_URL
const originalPublicApiUrl = process.env.NEXT_PUBLIC_API_URL
const originalAllowInsecureApiUrl = process.env.ALLOW_INSECURE_API_URL
const originalProxyHops = process.env.TRUSTED_PROXY_HOPS
const originalNodeEnv = process.env.NODE_ENV

afterEach(() => {
  if (originalApiUrl === undefined) delete process.env.API_URL
  else process.env.API_URL = originalApiUrl
  if (originalPublicApiUrl === undefined) delete process.env.NEXT_PUBLIC_API_URL
  else process.env.NEXT_PUBLIC_API_URL = originalPublicApiUrl
  if (originalAllowInsecureApiUrl === undefined) delete process.env.ALLOW_INSECURE_API_URL
  else process.env.ALLOW_INSECURE_API_URL = originalAllowInsecureApiUrl
  if (originalProxyHops === undefined) delete process.env.TRUSTED_PROXY_HOPS
  else process.env.TRUSTED_PROXY_HOPS = originalProxyHops
  ;(process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv
})

describe('admin security headers & CSP', () => {
  it('buildAdminCsp produces strict production CSP with nonce, frame-ancestors none, and no unsafe-eval', () => {
    const csp = buildAdminCsp({
      nonce: 'testNonce123==',
      apiOrigin: 'https://api.checkrail.ai',
      isDev: false,
      upgradeInsecure: true,
    })

    assert.ok(csp.includes("default-src 'self'"))
    assert.ok(csp.includes("script-src 'self' 'nonce-testNonce123==' 'strict-dynamic'"))
    assert.ok(!csp.includes("'unsafe-eval'"))
    assert.ok(!csp.includes('googletagmanager.com'))
    assert.ok(csp.includes("object-src 'none'"))
    assert.ok(csp.includes("base-uri 'self'"))
    assert.ok(csp.includes("form-action 'self'"))
    assert.ok(csp.includes("frame-ancestors 'none'"))
    assert.ok(csp.includes("connect-src 'self' https://api.checkrail.ai"))
    assert.ok(csp.includes("img-src 'self' data: blob: https://api.checkrail.ai"))
    assert.ok(csp.includes('upgrade-insecure-requests'))
  })

  it('buildAdminCsp omits upgrade-insecure-requests over HTTP and allows unsafe-eval only in dev', () => {
    const prodHttp = buildAdminCsp({
      nonce: 'n1',
      apiOrigin: 'http://localhost:3001',
      isDev: false,
      upgradeInsecure: false,
    })
    assert.ok(!prodHttp.includes('upgrade-insecure-requests'))
    assert.ok(!prodHttp.includes("'unsafe-eval'"))

    const dev = buildAdminCsp({
      nonce: 'n2',
      apiOrigin: 'http://localhost:3001',
      isDev: true,
      upgradeInsecure: false,
    })
    assert.ok(dev.includes("'unsafe-eval'"))
    assert.ok(dev.includes('ws: wss:'))
  })

  it('referrerPolicyForPath enforces no-referrer on /accept-invite and /link/* routes', () => {
    assert.equal(referrerPolicyForPath('/accept-invite'), 'no-referrer')
    assert.equal(referrerPolicyForPath('/accept-invite/abc'), 'no-referrer')
    assert.equal(referrerPolicyForPath('/link'), 'no-referrer')
    assert.equal(referrerPolicyForPath('/link/github'), 'no-referrer')
    assert.equal(referrerPolicyForPath('/'), 'strict-origin-when-cross-origin')
    assert.equal(referrerPolicyForPath('/login'), 'strict-origin-when-cross-origin')
    assert.equal(referrerPolicyForPath('/settings/org'), 'strict-origin-when-cross-origin')
  })

  it('resolvePosthogConnectOrigin returns only https origins and ignores relative /ingest', () => {
    assert.equal(resolvePosthogConnectOrigin(undefined), null)
    assert.equal(resolvePosthogConnectOrigin('/ingest'), null)
    assert.equal(resolvePosthogConnectOrigin('http://insecure.example'), null)
    assert.equal(resolvePosthogConnectOrigin('https://eu.i.posthog.com/extra'), 'https://eu.i.posthog.com')
  })

  it('generateCspNonce returns unique base64 nonces', () => {
    const a = generateCspNonce()
    const b = generateCspNonce()
    assert.notEqual(a, b)
    assert.ok(Buffer.from(a, 'base64').byteLength === 16)
  })

  it('next.config.ts headers configure anti-clickjacking, nosniff, Permissions-Policy, and Referrer-Policy overrides', async () => {
    const prevEnv = process.env.NODE_ENV
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    try {
      const rules = await nextConfig.headers!()
      const globalRule = rules.find((r) => r.source === '/:path*')
      assert.ok(globalRule)
      const map = new Map(globalRule.headers.map((h) => [h.key, h.value]))
      assert.equal(map.get('X-Frame-Options'), 'DENY')
      assert.equal(map.get('X-Content-Type-Options'), 'nosniff')
      assert.equal(map.get('Referrer-Policy'), 'strict-origin-when-cross-origin')
      assert.equal(map.get('Permissions-Policy'), PERMISSIONS_POLICY)
      // HSTS is owned by proxy.ts (gated on !isDev && isHttps), never set unconditionally in next.config.ts.
      assert.equal(map.get('Strict-Transport-Security'), undefined)

      for (const sensitivePath of ['/accept-invite', '/accept-invite/:path*', '/link', '/link/:path*']) {
        const rule = rules.find((r) => r.source === sensitivePath)
        assert.ok(rule, `expected Referrer-Policy override for ${sensitivePath}`)
        assert.ok(rule.headers.some((h) => h.key === 'Referrer-Policy' && h.value === 'no-referrer'))
      }
    } finally {
      ;(process.env as Record<string, string | undefined>).NODE_ENV = prevEnv
    }
  })

  it('GTM is completely removed from admin analytics and root layout', () => {
    const adminRoot = path.resolve(import.meta.dirname, '..')
    const analyticsSrc = readFileSync(path.join(adminRoot, 'src/lib/analytics.ts'), 'utf8')
    const layoutSrc = readFileSync(path.join(adminRoot, 'src/app/layout.tsx'), 'utf8')
    for (const src of [analyticsSrc, layoutSrc]) {
      assert.ok(!/googletagmanager\.com/i.test(src), 'unexpected googletagmanager.com reference')
      assert.ok(!/checkrail-gtm-id/i.test(src), 'unexpected checkrail-gtm-id reference')
      assert.ok(!/\bGTM_ID\b/.test(src), 'unexpected GTM_ID reference')
      assert.ok(!/\bdataLayer\b/.test(src), 'unexpected dataLayer reference')
    }
  })

  it('isHttpsRequest parses X-Forwarded-Proto right-to-left using TRUSTED_PROXY_HOPS', () => {
    process.env.TRUSTED_PROXY_HOPS = '0'
    assert.equal(isHttpsRequest('http:', new Headers({ 'x-forwarded-proto': 'https' })), false)
    assert.equal(isHttpsRequest('https:', new Headers()), true)

    process.env.TRUSTED_PROXY_HOPS = '1'
    assert.equal(isHttpsRequest('http:', new Headers({ 'x-forwarded-proto': 'https, http' })), false)
    assert.equal(isHttpsRequest('http:', new Headers({ 'x-forwarded-proto': 'http, https' })), true)

    process.env.TRUSTED_PROXY_HOPS = '2'
    assert.equal(isHttpsRequest('http:', new Headers({ 'x-forwarded-proto': 'https' })), false)
    assert.equal(isHttpsRequest('http:', new Headers({ 'x-forwarded-proto': 'http, https, http' })), true)
  })
})

describe('admin proxy.ts CSP & headers middleware', () => {
  it('propagates fresh per-request x-nonce and CSP headers and overwrites spoofed x-nonce', () => {
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    process.env.API_URL = 'https://api.checkrail.ai'
    process.env.TRUSTED_PROXY_HOPS = '1'

    const res1 = proxy(
      new NextRequest('http://app.checkrail.ai/login', {
        headers: { 'x-nonce': 'spoofed-nonce', 'x-forwarded-proto': 'https' },
      }),
    )
    const res2 = proxy(
      new NextRequest('http://app.checkrail.ai/login', {
        headers: { 'x-forwarded-proto': 'https' },
      }),
    )

    const nonce1 = res1.headers.get('x-middleware-request-x-nonce')
    const nonce2 = res2.headers.get('x-middleware-request-x-nonce')
    assert.ok(nonce1 && nonce1 !== 'spoofed-nonce')
    assert.ok(nonce2 && nonce2 !== nonce1)

    const csp1 = res1.headers.get('content-security-policy')
    assert.ok(csp1)
    assert.equal(res1.headers.get('x-middleware-request-content-security-policy'), csp1)
    assert.ok(csp1.includes(`'nonce-${nonce1}'`))
    assert.ok(csp1.includes("frame-ancestors 'none'"))
    assert.ok(csp1.includes("connect-src 'self' https://api.checkrail.ai"))
    assert.ok(csp1.includes('upgrade-insecure-requests'))
    assert.equal(res1.headers.get('x-frame-options'), 'DENY')
    assert.equal(res1.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res1.headers.get('referrer-policy'), 'strict-origin-when-cross-origin')
    assert.equal(res1.headers.get('permissions-policy'), PERMISSIONS_POLICY)
    assert.equal(res1.headers.get('strict-transport-security'), HSTS_HEADER)
  })

  it('sets Referrer-Policy: no-referrer on /accept-invite and /link/* routes', () => {
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    for (const p of ['/accept-invite', '/accept-invite/tok_123', '/link/github']) {
      const res = proxy(new NextRequest(`https://app.checkrail.ai${p}`))
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer', `expected no-referrer for ${p}`)
    }
  })

  it('does not enable upgrade-insecure-requests on spoofed X-Forwarded-Proto when TRUSTED_PROXY_HOPS=0 or rightmost hop is http', () => {
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    process.env.API_URL = 'https://api.checkrail.ai'

    process.env.TRUSTED_PROXY_HOPS = '0'
    const zeroHops = proxy(
      new NextRequest('http://127.0.0.1:3000/login', { headers: { 'x-forwarded-proto': 'https' } }),
    )
    assert.ok(!zeroHops.headers.get('content-security-policy')?.includes('upgrade-insecure-requests'))
    assert.equal(zeroHops.headers.get('strict-transport-security'), null)

    process.env.TRUSTED_PROXY_HOPS = '1'
    const spoofedLeft = proxy(
      new NextRequest('http://127.0.0.1:3000/login', { headers: { 'x-forwarded-proto': 'https, http' } }),
    )
    assert.ok(!spoofedLeft.headers.get('content-security-policy')?.includes('upgrade-insecure-requests'))
    assert.equal(spoofedLeft.headers.get('strict-transport-security'), null)
  })

  it('resolveServerApiUrl allows http:// for loopback/private or ALLOW_INSECURE_API_URL=1, and warns on public http:// in prod', () => {
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    delete process.env.ALLOW_INSECURE_API_URL

    assert.equal(resolveServerApiUrl('https://api.checkrail.ai/'), 'https://api.checkrail.ai')
    assert.equal(resolveServerApiUrl('http://127.0.0.1:4001/'), 'http://127.0.0.1:4001')
    assert.equal(resolveServerApiUrl('http://[::1]:3001/'), 'http://[::1]:3001')
    assert.equal(resolveServerApiUrl('http://[fd12:3456::1]:3001/'), 'http://[fd12:3456::1]:3001')
    assert.equal(resolveServerApiUrl('http://[fe80::1]:3001/'), 'http://[fe80::1]:3001')
    assert.equal(resolveServerApiUrl('http://192.168.1.50:3001/'), 'http://192.168.1.50:3001')
    assert.equal(resolveServerApiUrl('http://10.0.0.8:3001'), 'http://10.0.0.8:3001')
    assert.equal(resolveServerApiUrl('http://api:3001'), 'http://api:3001')

    const warnings: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '))
    try {
      assert.equal(resolveServerApiUrl('http://api.example.com:3001'), 'http://localhost:3001')
      assert.equal(resolveServerApiUrl('http://[2606:4700:4700::1111]:3001'), 'http://localhost:3001')
      assert.ok(warnings.some((w) => w.includes('ALLOW_INSECURE_API_URL=1')))

      process.env.ALLOW_INSECURE_API_URL = '1'
      assert.equal(resolveServerApiUrl('http://api.example.com:3001/'), 'http://api.example.com:3001')
      assert.equal(resolveServerApiUrl('http://[2606:4700:4700::1111]:3001/'), 'http://[2606:4700:4700::1111]:3001')
    } finally {
      console.warn = origWarn
    }
  })

  it('safeHttpUrl accepts only http(s) URLs and rejects javascript:, data:, and malformed values', () => {
    assert.equal(safeHttpUrl('https://checkout.stripe.com/c/pay/cs_123'), 'https://checkout.stripe.com/c/pay/cs_123')
    assert.equal(safeHttpUrl('http://localhost:3000/link/github'), 'http://localhost:3000/link/github')
    assert.equal(safeHttpUrl('javascript:alert(1)'), null)
    assert.equal(safeHttpUrl('JAVASCRIPT:alert(1)'), null)
    assert.equal(safeHttpUrl('data:text/html,<script>alert(1)</script>'), null)
    assert.equal(safeHttpUrl('/relative/path'), null)
    assert.equal(safeHttpUrl(''), null)
    assert.equal(safeHttpUrl(undefined), null)
  })

  it('config.matcher covers app routes and excludes static assets and /ingest proxy', () => {
    assert.equal(proxyConfig.matcher.length, 1)
    const re = new RegExp(`^${proxyConfig.matcher[0]}$`)
    for (const matched of ['/', '/login', '/accept-invite', '/link/github', '/settings/org']) {
      assert.ok(re.test(matched), `expected matcher to match ${matched}`)
    }
    for (const excluded of ['/_next/static/chunk.js', '/_next/image?url=x', '/ingest', '/ingest/e/', '/favicon.ico']) {
      assert.ok(!re.test(excluded), `expected matcher to exclude ${excluded}`)
    }
  })
})
