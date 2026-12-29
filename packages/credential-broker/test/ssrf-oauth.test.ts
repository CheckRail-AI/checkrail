import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { Agent } from 'undici'
import { createSafeFetch } from '../src/safe-fetch.js'
import { assertSafeUpstreamUrl, UpstreamUrlBlockedError } from '../src/ssrf.js'
import {
  authorizationUrl,
  clientCredentialsToken,
  discoverEndpoints,
  discoverTokenEndpoint,
  exchangeCode,
  refreshTokens,
  registerClient,
  revokeToken,
  UpstreamOAuthError,
} from '../src/upstream-oauth.js'

const resolvesTo = (address: string, family: 4 | 6 = 4) => async () => [{ address, family }]

function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const saved = new Map<string, string | undefined>()
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, process.env[k])
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  const restore = () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  try {
    const res = fn()
    if (res && typeof (res as Promise<void>).finally === 'function') {
      return (res as Promise<void>).finally(restore)
    }
    restore()
    return undefined
  } catch (err) {
    restore()
    throw err
  }
}

test('SSRF blocks RFC 6890 IPv4 special ranges including 100.64.0.0/10 and 198.18.0.0/15', async () => {
  await withEnv({ NODE_ENV: 'test', GATEWAY_ALLOW_LOOPBACK_UPSTREAMS: '0' }, async () => {
    const blocked = [
      'http://0.0.0.0/',
      'http://10.0.0.1/',
      'http://100.64.0.1/',
      'http://100.100.100.200/latest/meta-data/', // Alibaba IMDS in 100.64.0.0/10
      'http://100.127.255.254/',
      'http://127.0.0.1/',
      'http://169.254.169.254/',
      'http://172.16.0.1/',
      'http://192.0.0.1/',
      'http://192.0.2.1/',
      'http://192.88.99.1/',
      'http://192.168.1.1/',
      'http://198.18.0.1/',
      'http://198.19.255.254/',
      'http://198.51.100.1/',
      'http://203.0.113.1/',
      'http://224.0.0.1/',
      'http://240.0.0.1/',
      'http://255.255.255.255/',
    ]
    for (const url of blocked) {
      await assert.rejects(assertSafeUpstreamUrl(url), UpstreamUrlBlockedError, `expected blocked: ${url}`)
    }

    // Adjacent public addresses just outside 100.64.0.0/10 and 198.18.0.0/15 are allowed.
    for (const okIp of ['100.63.255.255', '100.128.0.1', '198.17.255.255', '198.20.0.1', '93.184.216.34']) {
      const res = await assertSafeUpstreamUrl(`https://${okIp}/mcp`)
      assert.deepEqual(res.pinnedAddress, { address: okIp, family: 4 })
    }
  })
})

test('SSRF strips trailing dots from hostnames before blocklist and loopback checks', async () => {
  await withEnv({ NODE_ENV: 'test', GATEWAY_ALLOW_LOOPBACK_UPSTREAMS: '0' }, async () => {
    for (const bad of [
      'http://metadata.google.internal./',
      'http://metadata.google.internal../',
      'http://metadata./',
      'http://service.internal./',
      'http://localhost./',
      'http://sub.localhost./',
      'http://127.0.0.1./',
    ]) {
      await assert.rejects(assertSafeUpstreamUrl(bad), UpstreamUrlBlockedError, `expected blocked: ${bad}`)
    }
  })
})

test('SSRF blocks non-global IPv6 literals and resolved addresses (hex IPv4-mapped, NAT64, link/site-local, 6to4, Teredo, ULA, %zone)', async () => {
  await withEnv({ NODE_ENV: 'test', GATEWAY_ALLOW_LOOPBACK_UPSTREAMS: '0' }, async () => {
    const blockedLiterals = [
      'http://[::]/',
      'http://[::1]/',
      'http://[0:0:0:0:0:0:0:1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:7f00:1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[::ffff:a9fe:a9fe]/',
      'http://[64:ff9b::169.254.169.254]/',
      'http://[64:ff9b::7f00:1]/',
      'http://[64:ff9b:1::10.0.0.1]/',
      'http://[fe80::1]/',
      'http://[febf::1]/',
      'http://[fec0::1]/',
      'http://[fc00::1]/',
      'http://[fd12:3456::1]/',
      'http://[2002:7f00:1::1]/',
      'http://[2001::1]/',
      'http://[2001:db8::1]/',
      'http://[ff02::1]/',
    ]
    for (const url of blockedLiterals) {
      await assert.rejects(assertSafeUpstreamUrl(url), UpstreamUrlBlockedError, `expected blocked literal: ${url}`)
    }

    const blockedResolved = [
      '::1',
      '::',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '64:ff9b::169.254.169.254',
      '64:ff9b:1::a00:1',
      'fe80::1%eth0',
      'fe80::1%en0',
      '::1%lo0',
      '2001:4860:4860::8888%eth0',
      'fec0::1',
      '2002:7f00:1::1',
      '2001::1',
      'fc00::1',
    ]
    for (const addr of blockedResolved) {
      await assert.rejects(
        assertSafeUpstreamUrl('https://upstream.example/mcp', resolvesTo(addr, 6)),
        UpstreamUrlBlockedError,
        `expected blocked resolved IPv6: ${addr}`,
      )
    }

    // Global unicast IPv6 literals and resolved addresses pass with unbracketed pinnedAddress.
    const lit = await assertSafeUpstreamUrl('https://[2606:4700:4700::1111]/mcp')
    assert.deepEqual(lit.pinnedAddress, { address: '2606:4700:4700::1111', family: 6 })

    const resolved = await assertSafeUpstreamUrl(
      'https://ipv6.example/mcp',
      resolvesTo('2001:4860:4860::8888', 6),
    )
    assert.deepEqual(resolved.pinnedAddress, { address: '2001:4860:4860::8888', family: 6 })
  })
})

test('SSRF ignores GATEWAY_ALLOW_LOOPBACK_UPSTREAMS when NODE_ENV === production', async () => {
  await withEnv({ NODE_ENV: 'production', GATEWAY_ALLOW_LOOPBACK_UPSTREAMS: '1' }, async () => {
    for (const url of ['http://127.0.0.1:8080/', 'http://[::1]:8080/', 'http://localhost:8080/']) {
      await assert.rejects(assertSafeUpstreamUrl(url), UpstreamUrlBlockedError, `must block in prod: ${url}`)
    }
  })

  await withEnv({ NODE_ENV: 'development', GATEWAY_ALLOW_LOOPBACK_UPSTREAMS: '1' }, async () => {
    const v4 = await assertSafeUpstreamUrl('http://127.0.0.1:8080/')
    assert.deepEqual(v4.pinnedAddress, { address: '127.0.0.1', family: 4 })
    const v6 = await assertSafeUpstreamUrl('http://[::1]:8080/')
    assert.deepEqual(v6.pinnedAddress, { address: '::1', family: 6 })
    const host = await assertSafeUpstreamUrl('http://localhost:8080/')
    assert.equal(host.url.hostname, 'localhost')
  })
})

test('OAuth discovery enforces RFC 8414 §3.3 issuer match and rejects non-HTTPS endpoints', async () => {
  await withEnv({ NODE_ENV: 'test', GATEWAY_ALLOW_LOOPBACK_UPSTREAMS: '0' }, async () => {
    // Mismatched meta.issuer rejected in both discoverEndpoints and discoverTokenEndpoint.
    const mismatchFetch = async (url: string) => {
      if (url.includes('oauth-protected-resource')) {
        return new Response(JSON.stringify({ authorization_servers: ['https://as.example.com'] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          issuer: 'https://evil.example.com',
          authorization_endpoint: 'https://as.example.com/authorize',
          token_endpoint: 'https://as.example.com/token',
        }),
        { status: 200 },
      )
    }
    await assert.rejects(
      discoverEndpoints('https://mcp.example.com/mcp', mismatchFetch),
      (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
    )
    await assert.rejects(
      discoverTokenEndpoint('https://mcp.example.com/mcp', mismatchFetch),
      (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
    )

    // Missing meta.issuer rejected.
    const missingIssuerFetch = async (url: string) => {
      if (url.includes('oauth-protected-resource')) {
        return new Response(JSON.stringify({ authorization_servers: ['https://as.example.com'] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          authorization_endpoint: 'https://as.example.com/authorize',
          token_endpoint: 'https://as.example.com/token',
        }),
        { status: 200 },
      )
    }
    await assert.rejects(
      discoverEndpoints('https://mcp.example.com/mcp', missingIssuerFetch),
      (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
    )

    // Non-HTTPS endpoints (http://, javascript:) rejected across all discovered fields.
    const badEndpointCases: Record<string, string>[] = [
      { authorization_endpoint: 'http://as.example.com/authorize', token_endpoint: 'https://as.example.com/token' },
      { authorization_endpoint: 'javascript:alert(1)', token_endpoint: 'https://as.example.com/token' },
      { authorization_endpoint: 'https://as.example.com/authorize', token_endpoint: 'http://as.example.com/token' },
      {
        authorization_endpoint: 'https://as.example.com/authorize',
        token_endpoint: 'https://as.example.com/token',
        registration_endpoint: 'http://as.example.com/register',
      },
      {
        authorization_endpoint: 'https://as.example.com/authorize',
        token_endpoint: 'https://as.example.com/token',
        revocation_endpoint: 'http://as.example.com/revoke',
      },
    ]
    for (const fields of badEndpointCases) {
      const badFetch = async (url: string) => {
        if (url.includes('oauth-protected-resource')) {
          return new Response(JSON.stringify({ authorization_servers: ['https://as.example.com'] }), { status: 200 })
        }
        return new Response(JSON.stringify({ issuer: 'https://as.example.com', ...fields }), { status: 200 })
      }
      await assert.rejects(
        discoverEndpoints('https://mcp.example.com/mcp', badFetch),
        (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
      )
    }

    // Non-HTTPS authorization_servers entry in PRM rejected.
    const httpIssuerFetch = async (url: string) => {
      if (url.includes('oauth-protected-resource')) {
        return new Response(JSON.stringify({ authorization_servers: ['http://as.example.com'] }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }
    await assert.rejects(
      discoverEndpoints('https://mcp.example.com/mcp', httpIssuerFetch),
      (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
    )

    // authorizationUrl and registerClient reject http:// and javascript: directly.
    assert.throws(
      () =>
        authorizationUrl(
          { authorizationEndpoint: 'http://as.example.com/authorize' },
          { clientId: 'c', redirectUri: 'https://api.example.com/cb', state: 's', codeChallenge: 'x', scopes: [], resource: 'https://mcp.example.com' },
        ),
      (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
    )
    assert.throws(
      () =>
        authorizationUrl(
          { authorizationEndpoint: 'javascript:alert(1)' },
          { clientId: 'c', redirectUri: 'https://api.example.com/cb', state: 's', codeChallenge: 'x', scopes: [], resource: 'https://mcp.example.com' },
        ),
      (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
    )
    await assert.rejects(
      registerClient('http://as.example.com/register', { redirectUri: 'https://api.example.com/cb', clientName: 'x', authMethod: 'none' }, async () => new Response('{}')),
      (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
    )
  })
})

test('OAuth discovery permits loopback http: only when non-production and GATEWAY_ALLOW_LOOPBACK_UPSTREAMS=1', async () => {
  const loopbackFetch = async (url: string) => {
    if (url.includes('oauth-protected-resource')) {
      return new Response(JSON.stringify({ authorization_servers: ['http://127.0.0.1:4567'] }), { status: 200 })
    }
    return new Response(
      JSON.stringify({
        issuer: 'http://127.0.0.1:4567',
        authorization_endpoint: 'http://127.0.0.1:4567/authorize',
        token_endpoint: 'http://127.0.0.1:4567/token',
      }),
      { status: 200 },
    )
  }

  await withEnv({ NODE_ENV: 'development', GATEWAY_ALLOW_LOOPBACK_UPSTREAMS: '1' }, async () => {
    const endpoints = await discoverEndpoints('http://127.0.0.1:4567/mcp', loopbackFetch)
    assert.equal(endpoints.tokenEndpoint, 'http://127.0.0.1:4567/token')
  })

  await withEnv({ NODE_ENV: 'production', GATEWAY_ALLOW_LOOPBACK_UPSTREAMS: '1' }, async () => {
    await assert.rejects(
      discoverEndpoints('http://127.0.0.1:4567/mcp', loopbackFetch),
      (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
    )
  })
})

test('OAuth discovery treats trailing-slash issuers as equal, supports Entra {tenantid}, and falls back across candidates', async () => {
  await withEnv({ NODE_ENV: 'test', GATEWAY_ALLOW_LOOPBACK_UPSTREAMS: '0' }, async () => {
    // 1. Trailing-slash normalization: expected without slash, metadata with slash (and vice versa).
    const slashMetaFetch = async (url: string) => {
      if (url.includes('oauth-protected-resource')) {
        return new Response(JSON.stringify({ authorization_servers: ['https://as.example.com'] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          issuer: 'https://as.example.com/',
          authorization_endpoint: 'https://as.example.com/authorize',
          token_endpoint: 'https://as.example.com/token',
        }),
        { status: 200 },
      )
    }
    const res1 = await discoverEndpoints('https://mcp.example.com/mcp', slashMetaFetch)
    assert.equal(res1.issuer, 'https://as.example.com/')

    const slashExpectedFetch = async (url: string) => {
      if (url.includes('oauth-protected-resource')) {
        return new Response(JSON.stringify({ authorization_servers: ['https://as.example.com/'] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          issuer: 'https://as.example.com',
          token_endpoint: 'https://as.example.com/token',
        }),
        { status: 200 },
      )
    }
    const res2 = await discoverTokenEndpoint('https://mcp.example.com/mcp', slashExpectedFetch)
    assert.equal(res2.issuer, 'https://as.example.com')

    // 2. Microsoft Entra multi-tenant {tenantid} template works for common/organizations/consumers
    //    (with or without trailing slash), while non-Entra {tenantid} is rejected.
    for (const tenant of ['common', 'organizations', 'consumers']) {
      const entraFetch = async (url: string) => {
        if (url.includes('oauth-protected-resource')) {
          return new Response(
            JSON.stringify({ authorization_servers: [`https://login.microsoftonline.com/${tenant}/v2.0/`] }),
            { status: 200 },
          )
        }
        if (url === `https://login.microsoftonline.com/${tenant}/v2.0/.well-known/openid-configuration`) {
          return new Response(
            JSON.stringify({
              issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
              authorization_endpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
              token_endpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      }
      const entra = await discoverEndpoints('https://mcp.example.com/mcp', entraFetch)
      assert.equal(entra.issuer, 'https://login.microsoftonline.com/{tenantid}/v2.0')
    }

    const fakeEntraFetch = async (url: string) => {
      if (url.includes('oauth-protected-resource')) {
        return new Response(JSON.stringify({ authorization_servers: ['https://evil.example.com/organizations/v2.0'] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          issuer: 'https://evil.example.com/{tenantid}/v2.0',
          authorization_endpoint: 'https://evil.example.com/authorize',
          token_endpoint: 'https://evil.example.com/token',
        }),
        { status: 200 },
      )
    }
    await assert.rejects(
      discoverEndpoints('https://mcp.example.com/mcp', fakeEntraFetch),
      (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
    )

    // 3. Candidate fallback: first metadata URL has a mismatched issuer, later candidate matches.
    const fallbackFetch = async (url: string) => {
      if (url.includes('oauth-protected-resource')) {
        return new Response(JSON.stringify({ authorization_servers: ['https://as.example.com/tenant-a'] }), { status: 200 })
      }
      if (url === 'https://as.example.com/.well-known/oauth-authorization-server/tenant-a') {
        // First candidate returns wrong issuer; discovery must continue to next candidate.
        return new Response(
          JSON.stringify({
            issuer: 'https://as.example.com',
            authorization_endpoint: 'https://as.example.com/authorize',
            token_endpoint: 'https://as.example.com/token',
          }),
          { status: 200 },
        )
      }
      if (url === 'https://as.example.com/tenant-a/.well-known/openid-configuration') {
        return new Response(
          JSON.stringify({
            issuer: 'https://as.example.com/tenant-a',
            authorization_endpoint: 'https://as.example.com/tenant-a/authorize',
            token_endpoint: 'https://as.example.com/tenant-a/token',
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    }
    const found = await discoverEndpoints('https://mcp.example.com/mcp', fallbackFetch)
    assert.equal(found.issuer, 'https://as.example.com/tenant-a')
    assert.equal(found.tokenEndpoint, 'https://as.example.com/tenant-a/token')
    const foundToken = await discoverTokenEndpoint('https://mcp.example.com/mcp', fallbackFetch)
    assert.equal(foundToken.tokenEndpoint, 'https://as.example.com/tenant-a/token')
  })
})

test('createSafeFetch destroys per-call pinned Agent, cancels 3xx body, and caps streaming response size', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
      return
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://169.254.169.254/' }).end('redirecting')
      return
    }
    if (req.url === '/big-chunked') {
      res.writeHead(200, { 'content-type': 'application/json' })
      for (let i = 0; i < 16; i++) res.write('x'.repeat(128))
      res.end()
      return
    }
    res.writeHead(204).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  server.unref()
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  const agents: Agent[] = []
  const fetcher = createSafeFetch({
    maxResponseBytes: 512,
    createDispatcher: () => {
      const a = new Agent()
      agents.push(a)
      return a
    },
  })

  try {
    await withEnv({ NODE_ENV: 'development', GATEWAY_ALLOW_LOOPBACK_UPSTREAMS: '1' }, async () => {
      const ok = await fetcher(`${base}/ok`, {})
      assert.equal(ok.status, 200)
      assert.deepEqual(await ok.json(), { ok: true })
      assert.equal(agents.at(-1)!.destroyed, true, 'Agent destroyed after 200 response')

      const noContent = await fetcher(`${base}/empty`, {})
      assert.equal(noContent.status, 204)
      assert.equal(agents.at(-1)!.destroyed, true, 'Agent destroyed after 204 response')

      await assert.rejects(fetcher(`${base}/redirect`, {}), UpstreamUrlBlockedError)
      assert.equal(agents.at(-1)!.destroyed, true, 'Agent destroyed on 3xx redirect')

      await assert.rejects(fetcher(`${base}/big-chunked`, {}), /exceeded 512 bytes/)
      assert.equal(agents.at(-1)!.destroyed, true, 'Agent destroyed on oversize body')
    })
  } finally {
    server.close()
  }
})

test('tokenRequest and revokeToken enforce assertOAuthEndpointUrl and revokeToken cancels response body', async () => {
  await withEnv({ NODE_ENV: 'test', GATEWAY_ALLOW_LOOPBACK_UPSTREAMS: '0' }, async () => {
    let fetchCalls = 0
    const neverFetch = async () => {
      fetchCalls++
      return new Response('{}')
    }
    const httpClient = {
      clientId: 'cid',
      clientSecret: 'sec',
      tokenEndpoint: 'http://as.example.com/token',
      revocationEndpoint: 'http://as.example.com/revoke',
    }
    await assert.rejects(
      exchangeCode(httpClient, { code: 'c', codeVerifier: 'v', redirectUri: 'https://cb', resource: 'https://r' }, neverFetch),
      (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
    )
    await assert.rejects(
      refreshTokens(httpClient, { refreshToken: 'r', resource: 'https://r', scopes: [] }, neverFetch),
      (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
    )
    await assert.rejects(
      clientCredentialsToken(httpClient, { scopes: [] }, neverFetch),
      (err: unknown) => err instanceof UpstreamOAuthError && err.code === 'invalid_metadata',
    )
    assert.equal(
      await revokeToken(httpClient, { token: 't', hint: 'refresh_token' }, neverFetch),
      false,
      'revokeToken remains best-effort non-throwing while refusing non-HTTPS endpoints',
    )
    assert.equal(fetchCalls, 0, 'non-HTTPS OAuth endpoints must never be fetched')

    let cancelled = false
    const fakeStream = new ReadableStream({
      start() {},
      cancel() {
        cancelled = true
      },
    })
    const ok = await revokeToken(
      { ...httpClient, revocationEndpoint: 'https://as.example.com/revoke' },
      { token: 't', hint: 'refresh_token' },
      async () => new Response(fakeStream, { status: 200 }),
    )
    assert.equal(ok, true)
    assert.equal(cancelled, true, 'revokeToken cancels response body stream')
  })
})

test('the resource indicator drops the server URL query at every OAuth step', async () => {
  const resource = 'https://mcp.example.com/v2/mcp?tools=all'
  const sent: (string | null)[] = []
  const fetch = async (_url: unknown, init?: { body?: unknown }) => {
    sent.push(new URLSearchParams(String(init?.body)).get('resource'))
    return new Response(JSON.stringify({ access_token: 'a' }))
  }
  const client = { clientId: 'c', clientSecret: null, tokenEndpoint: 'https://as.example.com/token', revocationEndpoint: null }
  const authorize = authorizationUrl(
    { authorizationEndpoint: 'https://as.example.com/authorize' },
    { clientId: 'c', redirectUri: 'https://cb', state: 's', codeChallenge: 'x', scopes: [], resource },
  )
  sent.push(new URL(authorize).searchParams.get('resource'))
  await exchangeCode(client, { code: 'c', codeVerifier: 'v', redirectUri: 'https://cb', resource }, fetch as never)
  await refreshTokens(client, { refreshToken: 'r', resource, scopes: [] }, fetch as never)
  await clientCredentialsToken(client, { resource, scopes: [] }, fetch as never)
  assert.deepEqual(sent, Array(4).fill('https://mcp.example.com/v2/mcp'))
})
