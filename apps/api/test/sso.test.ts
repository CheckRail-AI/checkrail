import { strict as assert } from 'node:assert'
import http from 'node:http'
import { describe, it } from 'node:test'
import { betterFetch } from '@better-fetch/fetch'
import { UpstreamUrlBlockedError } from '@checkrail-ai/credential-broker/ssrf'
import {
  discoverOidcEndpoints,
  domainsOverlap,
  domainVerificationRecords,
  emailInProviderDomain,
  PROVIDER_ID_MAX,
  runWithSafeOidcFetch,
  safeOidcFetch,
  ssoIdentityInDomain,
  validDomains,
  wrapSsoPluginWithSafeFetch,
} from '../src/lib/sso.js'

const doc = {
  issuer: 'https://login.example.com/tenant/v2.0',
  authorization_endpoint: 'https://login.example.com/tenant/oauth2/v2.0/authorize',
  token_endpoint: 'https://login.example.com/tenant/oauth2/v2.0/token',
  jwks_uri: 'https://login.example.com/tenant/discovery/v2.0/keys',
  token_endpoint_auth_methods_supported: ['client_secret_post'],
  scopes_supported: ['openid', 'email', 'profile'],
}
const serve = (body: unknown, seen: string[] = []) => async (url: string) => {
  seen.push(url)
  return Response.json(body)
}

const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }]

describe('discoverOidcEndpoints', () => {
  it('appends the well-known path to the issuer and maps the endpoints', async () => {
    const seen: string[] = []
    const found = await discoverOidcEndpoints('https://login.example.com/tenant/v2.0/', serve(doc, seen), publicDns)
    assert.deepEqual(seen, ['https://login.example.com/tenant/v2.0/.well-known/openid-configuration'])
    assert.equal(found.jwksEndpoint, doc.jwks_uri)
    assert.equal(found.tokenEndpointAuthentication, 'client_secret_post')
    assert.deepEqual(found.scopes, ['openid', 'email', 'profile'])
    assert.equal(found.issuer, doc.issuer, 'as the IdP reports it, not as typed')
  })

  it('never asks for offline_access', async () => {
    const found = await discoverOidcEndpoints(doc.issuer, serve({ ...doc, scopes_supported: ['openid', 'email', 'offline_access'] }), publicDns)
    assert.deepEqual(found.scopes, ['openid', 'email'])
  })

  it('rejects a document for another issuer', async () => {
    await assert.rejects(discoverOidcEndpoints('https://login.example.com/other', serve(doc), publicDns), /returned issuer/)
  })

  it('rejects non-https endpoints', async () => {
    const bad = { ...doc, token_endpoint: 'http://login.example.com/token' }
    await assert.rejects(discoverOidcEndpoints(doc.issuer, serve(bad), publicDns), /missing an https/)
  })
})

describe('emailInProviderDomain', () => {
  it('matches the domain, its subdomains and comma lists', () => {
    assert.equal(emailInProviderDomain('jo@acme.com', 'acme.com'), true)
    assert.equal(emailInProviderDomain('Jo@EU.Acme.com', 'acme.com'), true)
    assert.equal(emailInProviderDomain('jo@sub.io', 'acme.com, sub.io'), true)
  })

  it('rejects other domains, look-alikes and malformed emails', () => {
    assert.equal(emailInProviderDomain('jo@gmail.com', 'acme.com'), false)
    assert.equal(emailInProviderDomain('jo@notacme.com', 'acme.com'), false)
    assert.equal(emailInProviderDomain('jo@acme.com@gmail.com', 'acme.com'), false)
    assert.equal(emailInProviderDomain('acme.com', 'acme.com'), false)
  })
})

describe('provider domains', () => {
  it('needs real domains', () => {
    assert.equal(validDomains('acme.com, acme.io'), true)
    assert.equal(validDomains('com'), false)
    assert.equal(validDomains('acme.com, '), true)
    assert.equal(validDomains('acme .com'), false)
  })

  it('overlap when either could claim the same email', () => {
    assert.equal(domainsOverlap('acme.com', 'acme.com'), true)
    assert.equal(domainsOverlap('eu.acme.com', 'acme.com'), true)
    assert.equal(domainsOverlap('acme.com', 'x.io, eu.acme.com'), true)
    assert.equal(domainsOverlap('acme.com', 'notacme.com'), false)
  })
})

describe('ssoIdentityInDomain', () => {
  const google = { issuer: 'https://accounts.google.com', domain: 'acme.com' }
  it('a Google sign-in must be a Workspace account of the domain (hd), not just an address there', () => {
    assert.equal(ssoIdentityInDomain('jo@acme.com', 'acme.com', google), true)
    assert.equal(ssoIdentityInDomain('jo@acme.com', undefined, google), false)
    assert.equal(ssoIdentityInDomain('jo@acme.com', 'evil.com', google), false)
  })

  it('other IdPs answer for their own accounts: the email domain is enough', () => {
    assert.equal(ssoIdentityInDomain('jo@acme.com', undefined, { issuer: 'https://acme.okta.com', domain: 'acme.com' }), true)
    assert.equal(ssoIdentityInDomain('jo@gmail.com', undefined, { issuer: 'https://acme.okta.com', domain: 'acme.com' }), false)
  })
})

describe('domainVerificationRecords', () => {
  it('gives one TXT record per domain, named as verify-domain looks it up', () => {
    assert.deepEqual(domainVerificationRecords('okta', 'acme.com, Acme.de', 'tok'), [
      { host: '_checkrail-verify-okta.acme.com', value: '_checkrail-verify-okta=tok' },
      { host: '_checkrail-verify-okta.acme.de', value: '_checkrail-verify-okta=tok' },
    ])
  })

  it('fits a DNS label at the longest Provider ID', () => {
    const [record] = domainVerificationRecords('a'.repeat(PROVIDER_ID_MAX), 'acme.com', 'tok')
    assert.equal(record.host.split('.')[0].length, 63)
  })
})

describe('runtime OIDC SSRF protection (safeOidcFetch & SSO callback)', () => {
  it('blocks 302 redirects, private IPs, and non-https URLs in safeOidcFetch', async () => {
    const prevLoopback = process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
    let redirectTargetHit = false
    const srv = http.createServer((req, res) => {
      if (req.url === '/token') {
        res.writeHead(302, { Location: `http://127.0.0.1:${(srv.address() as { port: number }).port}/internal` })
        res.end()
        return
      }
      if (req.url === '/internal') {
        redirectTargetHit = true
        res.writeHead(200)
        res.end('secret')
        return
      }
      if (req.url === '/echo') {
        const chunks: Buffer[] = []
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end(Buffer.concat(chunks).toString('utf8'))
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const { port } = srv.address() as { port: number }
    try {
      // With loopback disallowed, private/loopback IPs and plain http are blocked immediately.
      delete process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
      await assert.rejects(safeOidcFetch('https://127.0.0.1/token'), UpstreamUrlBlockedError)
      await assert.rejects(safeOidcFetch('https://169.254.169.254/latest/meta-data/'), UpstreamUrlBlockedError)
      await assert.rejects(safeOidcFetch('https://10.0.0.1/jwks'), UpstreamUrlBlockedError)
      await assert.rejects(safeOidcFetch('http://login.example.com/token'), UpstreamUrlBlockedError)

      // With loopback allowed for local test server, 302 redirect is refused and never followed,
      // and Request instances with a ReadableStream POST body are forwarded cleanly.
      process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = '1'
      await assert.rejects(
        runWithSafeOidcFetch(() => globalThis.fetch(`http://127.0.0.1:${port}/token`, { method: 'POST' })),
        /redirects are not followed/,
      )
      assert.equal(redirectTargetHit, false, 'redirect target must never be contacted')

      const reqObj = new Request(`http://127.0.0.1:${port}/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=authorization_code&code=abc123',
      })
      const echoRes = await safeOidcFetch(reqObj)
      assert.equal(echoRes.status, 200)
      assert.equal(await echoRes.text(), 'grant_type=authorization_code&code=abc123')

      // Overriding a POST Request's method to GET drops the body instead of throwing TypeError,
      // and a custom fetchImpl calling globalThis.fetch does not recurse infinitely.
      const postAsGet = new Request(`http://127.0.0.1:${port}/echo`, {
        method: 'POST',
        body: 'ignored',
      })
      const getRes = await runWithSafeOidcFetch(
        () => globalThis.fetch(postAsGet, { method: 'GET' }),
        async (url, init) => {
          assert.equal(init?.body, undefined)
          assert.ok(init?.signal instanceof AbortSignal)
          return globalThis.fetch(url, init)
        },
      )
      assert.equal(getRes.status, 200)
      assert.equal(await getRes.text(), '')
    } finally {
      if (prevLoopback === undefined) delete process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
      else process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = prevLoopback
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  it('wraps @better-auth/sso plugin endpoints so runtime betterFetch/fetch calls block 302 redirects and private IPs', async () => {
    const prevLoopback = process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
    let redirectTargetHit = false
    const srv = http.createServer((req, res) => {
      if (req.url === '/token') {
        res.writeHead(302, { Location: `http://127.0.0.1:${(srv.address() as { port: number }).port}/internal` })
        res.end()
        return
      }
      if (req.url === '/internal') {
        redirectTargetHit = true
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'leaked' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const { port } = srv.address() as { port: number }
    try {
      const fakePlugin = wrapSsoPluginWithSafeFetch({
        id: 'sso',
        endpoints: {
          callbackSSO: Object.assign(
            async (url: string) => betterFetch(url, { method: 'POST' }),
            { path: '/sso/callback/:providerId', options: { method: 'GET' } },
          ),
        },
      })
      assert.equal(fakePlugin.endpoints.callbackSSO.path, '/sso/callback/:providerId')

      // 1. Private/metadata IP blocked at callback runtime.
      delete process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
      await assert.rejects(
        fakePlugin.endpoints.callbackSSO('https://169.254.169.254/token'),
        UpstreamUrlBlockedError,
      )
      await assert.rejects(
        fakePlugin.endpoints.callbackSSO('https://127.0.0.1/token'),
        UpstreamUrlBlockedError,
      )

      // 2. 302 redirect on tokenEndpoint blocked at callback runtime and target never hit.
      process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = '1'
      await assert.rejects(
        fakePlugin.endpoints.callbackSSO(`http://127.0.0.1:${port}/token`),
        /redirects are not followed/,
      )
      assert.equal(redirectTargetHit, false, 'redirect target must never be contacted')
    } finally {
      if (prevLoopback === undefined) delete process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
      else process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = prevLoopback
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  it('rejects private-IP and non-HTTPS OIDC providers at runtime in Better Auth SSO flow', async (t) => {
    process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
    process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
    process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-test-device-secret'
    const { prismaBase: db } = await import('../src/db.js')
    const { env } = await import('../src/env.js')
    const { auth } = await import('../src/auth.js')

    const run = Date.now()
    const orgId = `sso-ssrf-${run}`
    const privProviderId = `sso-priv-${run}`
    const httpDiscoveryProviderId = `sso-http-${run}`
    const prevLoopback = process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
    delete process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS

    t.after(async () => {
      if (prevLoopback === undefined) delete process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS
      else process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = prevLoopback
      await db.ssoProvider.deleteMany({ where: { providerId: { in: [privProviderId, httpDiscoveryProviderId] } } })
      await db.organization.deleteMany({ where: { id: orgId } })
    })

    await db.organization.create({ data: { id: orgId, name: 'SSO SSRF', slug: orgId, createdAt: new Date() } })
    await db.ssoProvider.create({
      data: {
        id: `sp-priv-${run}`,
        providerId: privProviderId,
        organizationId: orgId,
        issuer: 'https://idp-priv.example.com',
        domain: `priv-${run}.example`,
        domainVerified: true,
        oidcConfig: JSON.stringify({
          clientId: 'cid',
          clientSecret: 'csec',
          authorizationEndpoint: 'https://idp-priv.example.com/authorize',
          tokenEndpoint: 'https://169.254.169.254/token',
          jwksEndpoint: 'https://169.254.169.254/jwks',
          tokenEndpointAuthentication: 'client_secret_post',
          pkce: false,
          skipDiscovery: true,
        }),
      },
    })

    // 1. Private-IP endpoints are rejected before reaching the upstream.
    const startRes = await auth.handler(
      new Request(`${env.betterAuthUrl}/api/auth/sign-in/sso`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: env.adminOrigin },
        body: JSON.stringify({
          providerId: privProviderId,
          callbackURL: `${env.adminOrigin}/`,
          errorCallbackURL: `${env.adminOrigin}/login`,
        }),
      }),
    )
    assert.equal(startRes.status, 400, 'private-IP OIDC provider must be refused at runtime')
    const startBody = (await startRes.json()) as { code?: string; message?: string }
    assert.equal(startBody.code, 'discovery_private_host')

    // 2. Even for a trustedOrigin (env.adminOrigin, which @better-auth/sso permits through
    //    assertOIDCEndpointAllowed), wrapSsoPluginWithSafeFetch intercepts the live discovery
    //    fetch inside auth.handler and blocks non-HTTPS endpoints via safeOidcFetch.
    await db.ssoProvider.create({
      data: {
        id: `sp-http-${run}`,
        providerId: httpDiscoveryProviderId,
        organizationId: orgId,
        issuer: env.adminOrigin,
        domain: `http-${run}.example`,
        domainVerified: true,
        oidcConfig: JSON.stringify({
          clientId: 'cid',
          clientSecret: 'csec',
          discoveryEndpoint: `${env.adminOrigin}/.well-known/openid-configuration`,
          skipDiscovery: false,
        }),
      },
    })
    const discRes = await auth.handler(
      new Request(`${env.betterAuthUrl}/api/auth/sign-in/sso`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: env.adminOrigin },
        body: JSON.stringify({
          providerId: httpDiscoveryProviderId,
          callbackURL: `${env.adminOrigin}/`,
          errorCallbackURL: `${env.adminOrigin}/login`,
        }),
      }),
    )
    assert.equal(discRes.status, 502, 'safeOidcFetch must intercept runtime discovery inside auth.handler')
    const discBody = (await discRes.json()) as { code?: string; message?: string }
    assert.equal(discBody.code, 'discovery_unexpected_error')
    assert.match(discBody.message ?? '', /OIDC endpoint must use https/)
  })
})
