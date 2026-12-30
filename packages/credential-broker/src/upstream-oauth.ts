import { isLoopbackAllowed, isLoopbackHost } from './ssrf.js'

/**
 * CheckRail as the OAuth client of a third-party MCP server (ADR-0020). Every
 * network call goes through the injected `fetch`, which callers build from the
 * SSRF guard (safeFetch) so a manifest or an admin cannot point the broker at
 * internal addresses.
 */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>

export interface UpstreamEndpoints {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  revocationEndpoint: string | null
  registrationEndpoint: string | null
  /** The AS accepts an HTTPS URL to a client metadata document as `client_id` (CIMD, MCP spec 2026-07-28). */
  clientIdMetadataDocumentSupported: boolean
  /** The provider's `token_endpoint_auth_methods_supported` (RFC 8414 default when absent: basic only). */
  tokenEndpointAuthMethods: string[]
}

/** How CheckRail presents its client secret to the token endpoint. */
export type ClientAuthMethod = 'client_secret_basic' | 'client_secret_post' | 'none'

export interface UpstreamClient extends Pick<UpstreamEndpoints, 'tokenEndpoint' | 'revocationEndpoint'> {
  clientId: string
  clientSecret: string | null
  /** A stored {@link ClientAuthMethod}; absent means `client_secret_basic`. */
  authMethod?: string
}

export interface UpstreamTokens {
  accessToken: string
  refreshToken: string | null
  /** Null when the provider does not say (GitHub OAuth apps: non-expiring tokens). */
  expiresAt: Date | null
  scope: string | null
}

export class UpstreamOAuthError extends Error {
  /** `invalid_grant` means the refresh token is dead: unlink, the member must link again. */
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'UpstreamOAuthError'
  }
}

const TIMEOUT_MS = 10_000

async function getJson(fetch: Fetch, url: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return null
    }
    const body = (await res.json()) as unknown
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function wellKnown(base: string, suffix: string): string[] {
  const url = new URL(base)
  const path = url.pathname.replace(/\/$/, '')
  // RFC 8414 / RFC 9728 path insertion first, then the root form.
  return [...(path ? [`${url.origin}/.well-known/${suffix}${path}`] : []), `${url.origin}/.well-known/${suffix}`]
}

/**
 * Where an issuer's metadata may live: RFC 8414 and OIDC path insertion, then
 * OIDC Discovery's appended form, which Microsoft Entra serves
 * (`login.microsoftonline.com/organizations/v2.0/.well-known/openid-configuration`).
 */
function metadataUrls(issuer: string): string[] {
  const appended = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`
  return [...new Set([...wellKnown(issuer, 'oauth-authorization-server'), ...wellKnown(issuer, 'openid-configuration'), appended])]
}

const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null)

/**
 * Require HTTPS on every discovered OAuth endpoint and issuer. Loopback HTTP
 * is allowed only in non-production with GATEWAY_ALLOW_LOOPBACK_UPSTREAMS=1.
 */
function assertOAuthEndpointUrl(raw: string, label: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new UpstreamOAuthError('invalid_metadata', `${label} is not a valid URL`)
  }
  if (url.username || url.password) {
    throw new UpstreamOAuthError('invalid_metadata', `${label} must not contain credentials`)
  }
  if (url.protocol === 'https:') return raw
  if (url.protocol === 'http:' && isLoopbackAllowed() && isLoopbackHost(url.hostname)) return raw
  throw new UpstreamOAuthError('invalid_metadata', `${label} must use https`)
}

const stripTrailingSlash = (s: string) => s.replace(/\/$/, '')

/** RFC 8414 §3.3 issuer verification against the issuer URL metadata was fetched from. */
function issuerMatches(expected: string, actual: string | null): boolean {
  if (!actual) return false
  const normExpected = stripTrailingSlash(expected)
  const normActual = stripTrailingSlash(actual)
  if (normActual === normExpected) return true
  // Microsoft Entra multi-tenant OIDC discovery returns `{tenantid}` in place of
  // `common` / `organizations` / `consumers` (same HTTPS origin and path shape).
  const entraTemplate = normExpected.replace(
    /^(https:\/\/login\.microsoftonline\.com\/)(?:common|organizations|consumers)(\/v2\.0)$/,
    '$1{tenantid}$2',
  )
  return entraTemplate !== normExpected && normActual === entraTemplate
}

async function resolveIssuer(serverUrl: string, fetch: Fetch): Promise<string> {
  assertOAuthEndpointUrl(serverUrl, 'server URL')
  let issuer = new URL(serverUrl).origin
  for (const url of wellKnown(serverUrl, 'oauth-protected-resource')) {
    const prm = await getJson(fetch, url)
    const first = Array.isArray(prm?.authorization_servers) ? str(prm!.authorization_servers[0]) : null
    if (first) {
      issuer = first
      break
    }
  }
  return assertOAuthEndpointUrl(issuer, 'authorization server issuer')
}

function authMethods(meta: Record<string, unknown>): string[] {
  const listed = Array.isArray(meta.token_endpoint_auth_methods_supported)
    ? meta.token_endpoint_auth_methods_supported.filter((m): m is string => typeof m === 'string')
    : []
  return listed.length > 0 ? listed : ['client_secret_basic']
}

/** The first method CheckRail speaks that the provider accepts; null when it accepts none of them (e.g. only `private_key_jwt`). */
export function pickClientAuthMethod(supported: string[]): ClientAuthMethod | null {
  return (['client_secret_basic', 'client_secret_post', 'none'] as const).find((m) => supported.includes(m)) ?? null
}

/**
 * RFC 9728 protected-resource metadata of the MCP server → its first
 * authorization server → RFC 8414 (or OIDC) metadata. Servers without
 * protected-resource metadata are treated as their own issuer.
 */
export async function discoverEndpoints(serverUrl: string, fetch: Fetch): Promise<UpstreamEndpoints> {
  const issuer = await resolveIssuer(serverUrl, fetch)
  let lastInvalidError: UpstreamOAuthError | null = null
  for (const url of metadataUrls(issuer)) {
    const meta = await getJson(fetch, url)
    const authorizationEndpoint = str(meta?.authorization_endpoint)
    const tokenEndpoint = str(meta?.token_endpoint)
    if (meta && authorizationEndpoint && tokenEndpoint) {
      const metaIssuer = str(meta.issuer)
      if (!issuerMatches(issuer, metaIssuer)) {
        lastInvalidError = new UpstreamOAuthError('invalid_metadata', 'OAuth metadata issuer does not match discovered issuer')
        continue
      }
      assertOAuthEndpointUrl(authorizationEndpoint, 'authorization_endpoint')
      assertOAuthEndpointUrl(tokenEndpoint, 'token_endpoint')
      const revocationEndpoint = str(meta.revocation_endpoint)
      if (revocationEndpoint) assertOAuthEndpointUrl(revocationEndpoint, 'revocation_endpoint')
      const registrationEndpoint = str(meta.registration_endpoint)
      if (registrationEndpoint) assertOAuthEndpointUrl(registrationEndpoint, 'registration_endpoint')
      return {
        issuer: metaIssuer!,
        authorizationEndpoint,
        tokenEndpoint,
        revocationEndpoint,
        registrationEndpoint,
        clientIdMetadataDocumentSupported: meta.client_id_metadata_document_supported === true,
        tokenEndpointAuthMethods: authMethods(meta),
      }
    }
  }
  if (lastInvalidError) throw lastInvalidError
  throw new UpstreamOAuthError('discovery_failed', `no OAuth authorization server metadata found for ${new URL(serverUrl).origin}`)
}

/**
 * Like {@link discoverEndpoints}, for `client_credentials` Connectors:
 * only `token_endpoint` is required (M2M AS metadata may omit `authorization_endpoint`).
 */
export async function discoverTokenEndpoint(
  serverUrl: string,
  fetch: Fetch,
): Promise<{ issuer: string; tokenEndpoint: string; revocationEndpoint: string | null; tokenEndpointAuthMethods: string[] }> {
  const issuer = await resolveIssuer(serverUrl, fetch)
  let lastInvalidError: UpstreamOAuthError | null = null
  for (const url of metadataUrls(issuer)) {
    const meta = await getJson(fetch, url)
    const tokenEndpoint = str(meta?.token_endpoint)
    if (meta && tokenEndpoint) {
      const metaIssuer = str(meta.issuer)
      if (!issuerMatches(issuer, metaIssuer)) {
        lastInvalidError = new UpstreamOAuthError('invalid_metadata', 'OAuth metadata issuer does not match discovered issuer')
        continue
      }
      assertOAuthEndpointUrl(tokenEndpoint, 'token_endpoint')
      const revocationEndpoint = str(meta.revocation_endpoint)
      if (revocationEndpoint) assertOAuthEndpointUrl(revocationEndpoint, 'revocation_endpoint')
      return {
        issuer: metaIssuer!,
        tokenEndpoint,
        revocationEndpoint,
        tokenEndpointAuthMethods: authMethods(meta),
      }
    }
  }
  if (lastInvalidError) throw lastInvalidError
  throw new UpstreamOAuthError('discovery_failed', `no OAuth token endpoint found for ${new URL(serverUrl).origin}`)
}

/**
 * RFC 7591 DCR: the fallback when the admin has no app to enter. Asks for an
 * auth method the provider advertises (PostHog rejects `client_secret_basic`)
 * and keeps whichever one the provider says it registered.
 */
export async function registerClient(
  registrationEndpoint: string,
  input: { redirectUri: string; clientName: string; authMethod: ClientAuthMethod },
  fetch: Fetch,
): Promise<{ clientId: string; clientSecret: string | null; authMethod: ClientAuthMethod }> {
  assertOAuthEndpointUrl(registrationEndpoint, 'registration_endpoint')
  const res = await fetch(registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: input.clientName,
      redirect_uris: [input.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: input.authMethod,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
  const clientId = str(body?.client_id)
  if (!res.ok || !clientId) {
    throw new UpstreamOAuthError(str(body?.error) ?? 'registration_failed', `dynamic client registration failed (HTTP ${res.status})`)
  }
  return {
    clientId,
    clientSecret: str(body?.client_secret),
    authMethod: pickClientAuthMethod([str(body?.token_endpoint_auth_method) ?? input.authMethod]) ?? input.authMethod,
  }
}

/**
 * RFC 8707 resource for a server URL with a query: providers differ on whether it is part of the resource, so
 * use the one they advertise (RFC 9728). One naming another server is ignored: its tokens are not ours to request.
 */
export async function resourceFor(serverUrl: string, fetch: Fetch): Promise<string> {
  if (!serverUrl.includes('?')) return serverUrl
  const { origin, pathname, search } = new URL(serverUrl)
  const prm = await getJson(fetch, `${origin}/.well-known/oauth-protected-resource${pathname.replace(/\/$/, '')}${search}`)
  const resource = str(prm?.resource)
  return resource?.split('?')[0] === serverUrl.split('?')[0] ? resource! : serverUrl
}

export function authorizationUrl(
  endpoints: Pick<UpstreamEndpoints, 'authorizationEndpoint'>,
  input: { clientId: string; redirectUri: string; state: string; codeChallenge: string; scopes: string[]; resource: string },
): string {
  assertOAuthEndpointUrl(endpoints.authorizationEndpoint, 'authorization_endpoint')
  const url = new URL(endpoints.authorizationEndpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', input.clientId)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('state', input.state)
  url.searchParams.set('code_challenge', input.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  if (input.scopes.length > 0) url.searchParams.set('scope', input.scopes.join(' '))
  // RFC 8707, which the MCP authorization spec requires of clients.
  url.searchParams.set('resource', input.resource)
  // Google sends a refresh token only for offline access, and on a repeat sign-in only after a new consent.
  // Without one the link dies with its first access token, after an hour.
  if (url.hostname === 'accounts.google.com') {
    url.searchParams.set('access_type', 'offline')
    url.searchParams.set('prompt', 'consent')
  }
  return url.toString()
}

function clientAuth(client: UpstreamClient, params: URLSearchParams): Record<string, string> {
  if (!client.clientSecret || client.authMethod === 'none') {
    params.set('client_id', client.clientId)
    return {}
  }
  if (client.authMethod === 'client_secret_post') {
    params.set('client_id', client.clientId)
    params.set('client_secret', client.clientSecret)
    return {}
  }
  const encode = (v: string) => encodeURIComponent(v).replace(/%20/g, '+')
  return { authorization: `Basic ${Buffer.from(`${encode(client.clientId)}:${encode(client.clientSecret)}`).toString('base64')}` }
}

async function tokenRequest(client: UpstreamClient, params: URLSearchParams, fetch: Fetch, now: Date): Promise<UpstreamTokens> {
  assertOAuthEndpointUrl(client.tokenEndpoint, 'token_endpoint')
  const headers = {
    'content-type': 'application/x-www-form-urlencoded',
    // GitHub answers form-encoded unless asked for JSON.
    accept: 'application/json',
    ...clientAuth(client, params),
  }
  const res = await fetch(client.tokenEndpoint, {
    method: 'POST',
    headers,
    body: params.toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  let body: Record<string, unknown>
  try {
    body = JSON.parse(text) as Record<string, unknown>
  } catch {
    body = Object.fromEntries(new URLSearchParams(text))
  }
  const accessToken = str(body.access_token)
  // GitHub reports errors with HTTP 200 and an `error` field.
  if (!res.ok || str(body.error) || !accessToken) {
    throw new UpstreamOAuthError(str(body.error) ?? `http_${res.status}`, `token request failed (HTTP ${res.status})`)
  }
  const expiresIn = Number(body.expires_in)
  return {
    accessToken,
    refreshToken: str(body.refresh_token),
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(now.getTime() + expiresIn * 1000) : null,
    scope: str(body.scope),
  }
}

export function exchangeCode(
  client: UpstreamClient,
  input: { code: string; codeVerifier: string; redirectUri: string; resource: string },
  fetch: Fetch,
  now = new Date(),
): Promise<UpstreamTokens> {
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
    resource: input.resource,
  })
  return tokenRequest(client, params, fetch, now)
}

export function refreshTokens(
  client: UpstreamClient,
  input: { refreshToken: string; resource: string; scopes: string[] },
  fetch: Fetch,
  now = new Date(),
): Promise<UpstreamTokens> {
  const params = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: input.refreshToken, resource: input.resource })
  if (input.scopes.length > 0) params.set('scope', input.scopes.join(' '))
  return tokenRequest(client, params, fetch, now)
}

/** RFC 6749 §4.4 OAuth 2.0 Client Credentials Grant for org-shared Connectors. */
export function clientCredentialsToken(
  client: UpstreamClient,
  input: { resource?: string; scopes: string[] },
  fetch: Fetch,
  now = new Date(),
): Promise<UpstreamTokens> {
  const params = new URLSearchParams({ grant_type: 'client_credentials' })
  if (input.resource) params.set('resource', input.resource)
  if (input.scopes.length > 0) params.set('scope', input.scopes.join(' '))
  return tokenRequest(client, params, fetch, now)
}

/**
 * RFC 7009, only when the provider advertises a revocation endpoint. Best
 * effort: the caller deletes the stored token whatever happens here. Returns
 * whether the provider confirmed (HTTP 200).
 */
export async function revokeToken(
  client: UpstreamClient,
  input: { token: string; hint: 'refresh_token' | 'access_token' },
  fetch: Fetch,
): Promise<boolean> {
  if (!client.revocationEndpoint) return false
  const params = new URLSearchParams({ token: input.token, token_type_hint: input.hint })
  try {
    assertOAuthEndpointUrl(client.revocationEndpoint, 'revocation_endpoint')
    const res = await fetch(client.revocationEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...clientAuth({ ...client }, params) },
      body: params.toString(),
      signal: AbortSignal.timeout(5_000),
    })
    await res.body?.cancel().catch(() => {})
    return res.ok
  } catch {
    return false
  }
}
