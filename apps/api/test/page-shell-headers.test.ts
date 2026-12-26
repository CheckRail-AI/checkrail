import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Hono } from 'hono'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const {
  API_HTML_CSP,
  API_HTML_SECURITY_HEADERS,
  apiHtmlSecurityHeaders,
  apiHtmlSecurityMiddleware,
  htmlPage,
  pageShell,
} = await import('../src/lib/page-shell.js')
const { safeJsonForScript, signInForm } = await import('../src/lib/sign-in-form.js')

describe('API HTML page-shell security headers', () => {
  it('pageShell sets meta referrer=same-origin and HTML-encodes title and org', () => {
    const html = pageShell({
      title: 'Allow <Evil> "Tool"',
      org: 'Acme & Co <script>',
      body: '<main><p>ok</p></main>',
    })
    assert.ok(html.includes('<meta name="referrer" content="same-origin">'))
    assert.ok(html.includes('<title>Allow &lt;Evil&gt; &quot;Tool&quot;</title>'))
    assert.ok(html.includes('<b>Acme &amp; Co &lt;script&gt;</b>'))
  })

  it('API_HTML_SECURITY_HEADERS includes strict CSP, anti-clickjacking, nosniff, same-origin, and no-store', () => {
    assert.equal(API_HTML_SECURITY_HEADERS['X-Frame-Options'], 'DENY')
    assert.equal(API_HTML_SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff')
    assert.equal(API_HTML_SECURITY_HEADERS['Referrer-Policy'], 'same-origin')
    assert.equal(API_HTML_SECURITY_HEADERS['Cache-Control'], 'no-store')
    assert.ok(API_HTML_CSP.includes("frame-ancestors 'none'"))
    assert.ok(API_HTML_CSP.includes("default-src 'none'"))
    assert.ok(API_HTML_CSP.includes("object-src 'none'"))
    assert.ok(API_HTML_CSP.includes("base-uri 'none'"))
    assert.ok(API_HTML_CSP.includes("connect-src 'self'"))
    // OAuth consent form POSTs redirect 302 to client redirect_uris; form-action 'self' would block them in Chromium.
    assert.ok(!API_HTML_CSP.includes("form-action 'self'"))
  })

  it('apiHtmlSecurityHeaders tightens script-src when a scriptNonce is supplied', () => {
    const headers = apiHtmlSecurityHeaders({ scriptNonce: 'abc123==' })
    assert.ok(headers['Content-Security-Policy'].includes("script-src 'nonce-abc123=='"))
    assert.ok(!headers['Content-Security-Policy'].includes("script-src 'unsafe-inline'"))
  })

  it('htmlPage attaches all security headers to Hono HTML responses', async () => {
    const app = new Hono()
    app.get('/consent', (c) => htmlPage(c, pageShell({ title: 'Consent', body: '<main>ok</main>' }), 200))
    app.get('/denied', (c) => htmlPage(c, pageShell({ title: 'Denied', body: '<main>nope</main>' }), 403))

    for (const [path, expectedStatus] of [
      ['/consent', 200],
      ['/denied', 403],
    ] as const) {
      const res = await app.request(path)
      assert.equal(res.status, expectedStatus)
      assert.ok(res.headers.get('content-type')?.startsWith('text/html'))
      assert.equal(res.headers.get('x-frame-options'), 'DENY')
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(res.headers.get('referrer-policy'), 'same-origin')
      assert.equal(res.headers.get('cache-control'), 'no-store')
      assert.ok(res.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"))
    }
  })

  it('apiHtmlSecurityMiddleware applies headers to text/html responses only', async () => {
    const app = new Hono()
    app.use('*', apiHtmlSecurityMiddleware())
    app.get('/page', (c) => c.html(pageShell({ title: 'Login', body: '<main>hi</main>' })))
    app.get('/json', (c) => c.json({ ok: true }))

    const htmlRes = await app.request('/page')
    assert.equal(htmlRes.status, 200)
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY')
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(htmlRes.headers.get('referrer-policy'), 'same-origin')
    assert.equal(htmlRes.headers.get('cache-control'), 'no-store')
    assert.ok(htmlRes.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"))

    const jsonRes = await app.request('/json')
    assert.equal(jsonRes.status, 200)
    assert.equal(jsonRes.headers.get('content-security-policy'), null)
    assert.equal(jsonRes.headers.get('x-frame-options'), null)
  })
})

describe('sign-in-form safeJsonForScript', () => {
  it('escapes <, >, &, U+2028, and U+2029 while preserving valid JSON', () => {
    const payload = '</script><script>alert("xss")</script>&\u2028\u2029<!--'
    const encoded = safeJsonForScript(payload)
    assert.ok(!encoded.includes('<'))
    assert.ok(!encoded.includes('>'))
    assert.ok(!encoded.includes('&'))
    assert.ok(!encoded.includes('\u2028'))
    assert.ok(!encoded.includes('\u2029'))
    assert.ok(encoded.includes('\\u003c/script\\u003e'))
    assert.ok(encoded.includes('\\u0026'))
    assert.ok(encoded.includes('\\u2028'))
    assert.ok(encoded.includes('\\u2029'))
    assert.equal(JSON.parse(encoded), payload)
  })

  it('signInForm prevents </script> breakout from returnTo and errorReturn', () => {
    const attack = '/oauth/mcp/authorize?state=</script><script>alert(1)</script>&x=\u2028\u2029'
    const html = signInForm({ heading: 'Sign in', intro: 'Hi', returnTo: attack, errorReturn: attack, error: '<b>bad</b>' })

    const scriptStart = html.indexOf('<script>')
    const scriptEnd = html.lastIndexOf('</script>')
    assert.ok(scriptStart !== -1 && scriptEnd > scriptStart)
    const scriptBody = html.slice(scriptStart + '<script>'.length, scriptEnd)

    assert.ok(!scriptBody.includes('</script>'), 'script body must never contain a raw closing script tag')
    assert.ok(scriptBody.includes('\\u003c/script\\u003e'))
    assert.ok(html.includes('&lt;b&gt;bad&lt;/b&gt;'))
    // The script is built from a template string: a bad escape would only show in the browser.
    assert.doesNotThrow(() => new Function(scriptBody))
  })
})
