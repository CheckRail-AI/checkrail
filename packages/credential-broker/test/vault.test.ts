import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { connectorHeadersAad, open, orgDataKey, orgTokenAad, parseKek, seal, tokenAad, VaultError } from '../src/vault.js'
import {
  authorizationUrl,
  clientCredentialsToken,
  discoverEndpoints,
  discoverTokenEndpoint,
  exchangeCode,
  pickClientAuthMethod,
  registerClient,
} from '../src/upstream-oauth.js'

test('seal/open round-trips; a different key or different additional data does not decrypt', () => {
  const key = randomBytes(32)
  const blob = seal(key, 'gho_secret', 'linked-account:o:m:a:access')
  assert.equal(blob.includes(Buffer.from('gho_secret')), false, 'ciphertext must not contain the value')
  assert.equal(open(key, blob, 'linked-account:o:m:a:access').toString(), 'gho_secret')
  assert.throws(() => open(randomBytes(32), blob, 'linked-account:o:m:a:access'), VaultError)
  // A blob copied to another member's row does not decrypt there.
  assert.throws(() => open(key, blob, 'linked-account:o:OTHER:a:access'), VaultError)
})

test('each org gets its own data key, wrapped by the KEK and created once', async () => {
  const kek = randomBytes(32)
  const stored = new Map<string, Uint8Array>()
  const store = {
    load: async (id: string) => stored.get(id) ?? null,
    createIfAbsent: async (id: string, w: Buffer) => void (stored.has(id) || stored.set(id, w)),
  }
  const a1 = await orgDataKey(kek, 'org-a', store)
  const a2 = await orgDataKey(kek, 'org-a', store)
  const b = await orgDataKey(kek, 'org-b', store)
  assert.deepEqual(a1, a2)
  assert.notDeepEqual(a1, b)
  assert.equal(Buffer.from(stored.get('org-a')!).includes(a1), false, 'the data key is stored wrapped')
  await assert.rejects(orgDataKey(randomBytes(32), 'org-a', store), VaultError, 'another KEK cannot unwrap it')
  assert.equal(tokenAad({ organizationId: 'o', memberId: 'm', appId: 'a' }, 'refresh'), 'linked-account:o:m:a:refresh')
})

test('CHECKRAIL_CREDENTIAL_KEK must be base64 of 32 bytes; unset disables the broker', () => {
  assert.equal(parseKek(undefined), undefined)
  assert.equal(parseKek('  '), undefined)
  assert.equal(parseKek(randomBytes(32).toString('base64'))?.length, 32)
  assert.throws(() => parseKek(randomBytes(16).toString('base64')), VaultError)
  assert.throws(() => parseKek('not base64 at all!'), VaultError)
})

test('the authorization URL carries PKCE S256, state, scopes and the RFC 8707 resource', () => {
  const url = new URL(
    authorizationUrl(
      { authorizationEndpoint: 'https://github.com/login/oauth/authorize' },
      { clientId: 'c', redirectUri: 'https://api.example.com/v1/linked-accounts/callback', state: 's', codeChallenge: 'x', scopes: ['repo', 'read:org'], resource: 'https://api.githubcopilot.com/mcp/' },
    ),
  )
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('scope'), 'repo read:org')
  assert.equal(url.searchParams.get('resource'), 'https://api.githubcopilot.com/mcp/')
  assert.equal(url.searchParams.get('state'), 's')
})

test('Google is asked for offline access, so the link outlives its first access token; others are not', () => {
  const input = { clientId: 'c', redirectUri: 'https://api.example.com/cb', state: 's', codeChallenge: 'x', scopes: ['a'], resource: 'https://gmailmcp.googleapis.com/mcp/v1self' }
  const google = new URL(authorizationUrl({ authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth' }, input)).searchParams
  assert.equal(google.get('access_type'), 'offline')
  assert.equal(google.get('prompt'), 'consent')
  const other = new URL(authorizationUrl({ authorizationEndpoint: 'https://github.com/login/oauth/authorize' }, input)).searchParams
  assert.equal(other.has('access_type'), false)
  assert.equal(other.has('prompt'), false)
})

test('org-shared Connector AADs and client_credentials token exchange', async () => {
  assert.equal(connectorHeadersAad({ organizationId: 'o', mcpServerId: 'brave' }), 'connector-headers:o:brave')
  assert.equal(orgTokenAad({ organizationId: 'o', id: 'app-1' }), 'org-token:o:app-1:access')

  let seenAuth = ''
  let seenBody = ''
  const fakeFetch = async (url: string, init: RequestInit) => {
    if (url.includes('.well-known/oauth-protected-resource')) {
      return new Response(JSON.stringify({ authorization_servers: ['https://auth.example.com'] }), { status: 200 })
    }
    if (url.includes('.well-known/oauth-authorization-server')) {
      return new Response(JSON.stringify({ issuer: 'https://auth.example.com', token_endpoint: 'https://auth.example.com/oauth/token' }), { status: 200 })
    }
    seenAuth = (init.headers as Record<string, string>).authorization ?? ''
    seenBody = String(init.body ?? '')
    return new Response(JSON.stringify({ access_token: 'm2m_tok', expires_in: 3600, scope: 'hr:read' }), { status: 200 })
  }
  const disc = await discoverTokenEndpoint('https://mcp.example.com/v1', fakeFetch)
  assert.equal(disc.tokenEndpoint, 'https://auth.example.com/oauth/token')

  const now = new Date('2026-10-25T12:00:00Z')
  const tok = await clientCredentialsToken(
    { tokenEndpoint: disc.tokenEndpoint, revocationEndpoint: null, clientId: 'cid', clientSecret: 'csec' },
    { resource: 'https://mcp.example.com/v1', scopes: ['hr:read'] },
    fakeFetch,
    now,
  )
  assert.equal(tok.accessToken, 'm2m_tok')
  assert.equal(tok.expiresAt?.toISOString(), '2026-10-25T13:00:00.000Z')
  assert.equal(seenAuth, `Basic ${Buffer.from('cid:csec').toString('base64')}`)
  const params = new URLSearchParams(seenBody)
  assert.equal(params.get('grant_type'), 'client_credentials')
  assert.equal(params.get('scope'), 'hr:read')
  assert.equal(params.get('resource'), 'https://mcp.example.com/v1')
})

test('DCR asks for an auth method the provider advertises, and the token exchange uses it (PostHog: no client_secret_basic)', async () => {
  assert.equal(pickClientAuthMethod(['client_secret_basic', 'client_secret_post']), 'client_secret_basic')
  assert.equal(pickClientAuthMethod(['none', 'client_secret_post', 'private_key_jwt']), 'client_secret_post')
  assert.equal(pickClientAuthMethod(['private_key_jwt']), null)

  const seen: { url: string; headers: Record<string, string>; body: string }[] = []
  const fakeFetch = async (url: string, init: RequestInit) => {
    if (url.includes('oauth-protected-resource')) {
      return new Response(JSON.stringify({ authorization_servers: ['https://oauth.example.com'] }), { status: 200 })
    }
    if (url.includes('oauth-authorization-server')) {
      return new Response(
        JSON.stringify({
          issuer: 'https://oauth.example.com',
          authorization_endpoint: 'https://oauth.example.com/authorize',
          token_endpoint: 'https://oauth.example.com/token',
          registration_endpoint: 'https://oauth.example.com/register',
          token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'private_key_jwt'],
        }),
        { status: 200 },
      )
    }
    seen.push({ url, headers: init.headers as Record<string, string>, body: String(init.body ?? '') })
    if (url.endsWith('/register')) {
      const asked = JSON.parse(String(init.body)).token_endpoint_auth_method
      if (asked === 'client_secret_basic') return new Response(JSON.stringify({ error: 'invalid_client_metadata' }), { status: 400 })
      return new Response(JSON.stringify({ client_id: 'cid', client_secret: 'csec', token_endpoint_auth_method: asked }), { status: 201 })
    }
    return new Response(JSON.stringify({ access_token: 'tok', refresh_token: 'rt', expires_in: 3600 }), { status: 200 })
  }

  const endpoints = await discoverEndpoints('https://mcp.example.com/mcp', fakeFetch)
  const authMethod = pickClientAuthMethod(endpoints.tokenEndpointAuthMethods)!
  const registered = await registerClient(endpoints.registrationEndpoint!, { redirectUri: 'https://api.example.com/cb', clientName: 'CheckRail', authMethod }, fakeFetch)
  assert.deepEqual(registered, { clientId: 'cid', clientSecret: 'csec', authMethod: 'client_secret_post' })

  const tokens = await exchangeCode(
    { tokenEndpoint: endpoints.tokenEndpoint, revocationEndpoint: null, ...registered },
    { code: 'c', codeVerifier: 'v', redirectUri: 'https://api.example.com/cb', resource: 'https://mcp.example.com/mcp' },
    fakeFetch,
  )
  assert.equal(tokens.accessToken, 'tok')
  const token = seen.find((r) => r.url.endsWith('/token'))!
  assert.equal(token.headers.authorization, undefined, 'one auth method only: no Basic header alongside the body secret')
  const params = new URLSearchParams(token.body)
  assert.equal(params.get('client_id'), 'cid')
  assert.equal(params.get('client_secret'), 'csec')
})

test('discovery finds Microsoft Entra metadata at the OIDC appended path (Work IQ MCP)', async () => {
  const asked: string[] = []
  const fakeFetch = async (url: string) => {
    asked.push(url)
    if (url === 'https://workiq.svc.cloud.microsoft/.well-known/oauth-protected-resource/mcp') {
      return new Response(JSON.stringify({ authorization_servers: ['https://login.microsoftonline.com/organizations/v2.0'] }), { status: 200 })
    }
    if (url === 'https://login.microsoftonline.com/organizations/v2.0/.well-known/openid-configuration') {
      return new Response(
        JSON.stringify({
          issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
          authorization_endpoint: 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize',
          token_endpoint: 'https://login.microsoftonline.com/organizations/oauth2/v2.0/token',
          token_endpoint_auth_methods_supported: ['client_secret_post', 'private_key_jwt', 'client_secret_basic'],
        }),
        { status: 200 },
      )
    }
    return new Response('{}', { status: 404 })
  }
  const endpoints = await discoverEndpoints('https://workiq.svc.cloud.microsoft/mcp', fakeFetch)
  assert.equal(endpoints.authorizationEndpoint, 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize')
  assert.equal(endpoints.tokenEndpoint, 'https://login.microsoftonline.com/organizations/oauth2/v2.0/token')
  assert.equal(endpoints.registrationEndpoint, null)
  assert.equal(endpoints.clientIdMetadataDocumentSupported, false)
  assert.equal(new Set(asked).size, asked.length, 'no metadata URL is fetched twice')
  const tokenOnly = await discoverTokenEndpoint('https://workiq.svc.cloud.microsoft/mcp', fakeFetch)
  assert.equal(tokenOnly.tokenEndpoint, endpoints.tokenEndpoint)
})

test('CIMD: discovery reads client_id_metadata_document_supported; a public client sends client_id and no secret (ElevenLabs shape)', async () => {
  const seen: { url: string; headers: Record<string, string>; body: string }[] = []
  const fakeFetch = async (url: string, init: RequestInit) => {
    if (url === 'https://api.example.com/.well-known/oauth-protected-resource/v1/mcp') {
      return new Response(JSON.stringify({ authorization_servers: ['https://auth.example.com'] }), { status: 200 })
    }
    if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
      return new Response(
        JSON.stringify({
          issuer: 'https://auth.example.com',
          authorization_endpoint: 'https://example.com/oauth/authorize',
          token_endpoint: 'https://auth.example.com/v1/oauth/token',
          token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'private_key_jwt'],
          client_id_metadata_document_supported: true,
        }),
        { status: 200 },
      )
    }
    seen.push({ url, headers: init.headers as Record<string, string>, body: String(init.body ?? '') })
    return new Response(JSON.stringify({ access_token: 'tok', expires_in: 60 }), { status: 200 })
  }
  const endpoints = await discoverEndpoints('https://api.example.com/v1/mcp', fakeFetch)
  assert.equal(endpoints.registrationEndpoint, null)
  assert.equal(endpoints.clientIdMetadataDocumentSupported, true)
  const clientId = 'https://checkrail.example/v1/linked-accounts/client-metadata.json'
  await exchangeCode(
    { tokenEndpoint: endpoints.tokenEndpoint, revocationEndpoint: null, clientId, clientSecret: null, authMethod: 'none' },
    { code: 'c', codeVerifier: 'v', redirectUri: 'https://checkrail.example/cb', resource: 'https://api.example.com/v1/mcp' },
    fakeFetch,
  )
  const params = new URLSearchParams(seen[0].body)
  assert.equal(params.get('client_id'), clientId)
  assert.equal(params.get('client_secret'), null)
  assert.equal(seen[0].headers.authorization, undefined)
})
