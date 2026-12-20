import { AsyncLocalStorage } from 'node:async_hooks'
import { isLoopbackAllowed, safeFetch } from '@checkrail-ai/credential-broker'
import { assertSafeUpstreamUrl, UpstreamUrlBlockedError, type ResolveHost } from '@checkrail-ai/credential-broker/ssrf'

type Fetch = typeof safeFetch

const oidcFetchStorage = new AsyncLocalStorage<Fetch>()
let originalGlobalFetch: typeof globalThis.fetch | null = null

/**
 * SSRF-safe, IP-pinned, redirect-blocking fetch for runtime OIDC calls
 * (token, JWKS, userinfo, discovery) made by @better-auth/sso.
 */
export async function safeOidcFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  fetchImpl: Fetch = safeFetch,
): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  if (!url.startsWith('https://') && !(isLoopbackAllowed() && url.startsWith('http://'))) {
    throw new UpstreamUrlBlockedError('OIDC endpoint must use https')
  }
  const req = input instanceof Request ? input : null
  const method = init?.method ?? req?.method
  const resolvedMethod = method?.toUpperCase()
  const headers = init?.headers ?? req?.headers
  // Buffer Request bodies so Node's fetch/undici never throws on a ReadableStream without duplex:'half'.
  const body =
    init?.body ??
    (req && resolvedMethod !== 'GET' && resolvedMethod !== 'HEAD' && req.body
      ? await req.arrayBuffer()
      : undefined)
  // Always cap runtime OIDC calls at 10s (Request.prototype.signal is always non-null in Fetch API).
  const callerSignal = init?.signal ?? req?.signal
  const timeoutSignal = AbortSignal.timeout(10_000)
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal
  const cleanInit: RequestInit & { duplex?: 'half' } = {
    ...(method !== undefined ? { method } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(body instanceof ReadableStream ? { duplex: 'half' as const } : {}),
    signal,
    redirect: 'manual',
  }
  return fetchImpl(url, cleanInit)
}

function ensureOidcFetchInterceptor(): void {
  if (originalGlobalFetch !== null) return
  originalGlobalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const scoped = oidcFetchStorage.getStore()
    if (!scoped) return originalGlobalFetch!(input, init)
    return oidcFetchStorage.exit(() => safeOidcFetch(input, init, scoped))
  }) as typeof globalThis.fetch
}

/**
 * Runs an async operation with globalThis.fetch routed through safeOidcFetch for
 * this async context only (concurrent non-SSO fetches stay untouched).
 */
export function runWithSafeOidcFetch<T>(fn: () => Promise<T>, fetchImpl: Fetch = safeFetch): Promise<T> {
  ensureOidcFetchInterceptor()
  return oidcFetchStorage.run(fetchImpl, fn)
}

/**
 * Wraps every @better-auth/sso plugin endpoint so runtime token, JWKS, userinfo,
 * and discovery fetches go through safeFetch (SSRF guard + IP pinning + redirect: 'manual').
 */
export function wrapSsoPluginWithSafeFetch<T extends { endpoints?: Record<string, unknown> }>(
  plugin: T,
  fetchImpl: Fetch = safeFetch,
): T {
  ensureOidcFetchInterceptor()
  if (!plugin.endpoints) return plugin
  const wrapped: Record<string, unknown> = {}
  for (const [key, ep] of Object.entries(plugin.endpoints)) {
    if (typeof ep === 'function') {
      const fn = ep as (...args: unknown[]) => Promise<unknown>
      wrapped[key] = Object.assign(
        (...args: unknown[]) => runWithSafeOidcFetch(() => fn(...args), fetchImpl),
        ep,
      )
    } else {
      wrapped[key] = ep
    }
  }
  return { ...plugin, endpoints: wrapped }
}

export interface OidcEndpoints {
  /** As the IdP reports it: Better Auth checks ID tokens against this exact string. */
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  jwksEndpoint: string
  userInfoEndpoint?: string
  tokenEndpointAuthentication: 'client_secret_basic' | 'client_secret_post'
  scopes?: string[]
}

// Sign-in only: no offline_access (we keep no IdP refresh token, and Okta rejects it unless the app has that grant).
const SCOPES = ['openid', 'email', 'profile']

export const GOOGLE_ISSUER = 'https://accounts.google.com'

const httpsUrl = (value: unknown): string | null =>
  typeof value === 'string' && value.startsWith('https://') && URL.canParse(value) ? value : null

/**
 * OIDC Discovery 1.0 for an admin-entered issuer, through the SSRF guard.
 * Better Auth's own discovery only fetches from `trustedOrigins`, and listing
 * customer IdPs there would also trust them for CSRF and redirects. We hand it
 * the endpoints with `skipDiscovery`, after validating every server-fetched
 * secondary endpoint (`token_endpoint`, `jwks_uri`, `userinfo_endpoint`) against
 * private/reserved/loopback IPs via `assertSafeUpstreamUrl`.
 */
export async function discoverOidcEndpoints(
  issuer: string,
  fetch: Fetch = safeFetch,
  resolveHost?: ResolveHost,
): Promise<OidcEndpoints> {
  const base = issuer.replace(/\/+$/, '')
  const res = await fetch(`${base}/.well-known/openid-configuration`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`OIDC discovery for ${base} returned HTTP ${res.status}`)
  const doc = (await res.json().catch(() => null)) as Record<string, unknown> | null
  // OIDC Discovery §4.3: the document's issuer must be the one we asked for.
  if (typeof doc?.issuer !== 'string' || doc.issuer.replace(/\/+$/, '') !== base) {
    throw new Error(`OIDC discovery for ${base} returned issuer ${JSON.stringify(doc?.issuer)}; enter the issuer exactly as the IdP reports it`)
  }
  const authorizationEndpoint = httpsUrl(doc.authorization_endpoint)
  const tokenEndpoint = httpsUrl(doc.token_endpoint)
  const jwksEndpoint = httpsUrl(doc.jwks_uri)
  if (!authorizationEndpoint || !tokenEndpoint || !jwksEndpoint) {
    throw new Error(`OIDC discovery for ${base} is missing an https authorization_endpoint, token_endpoint or jwks_uri`)
  }
  let userInfoEndpoint: string | undefined
  if (doc.userinfo_endpoint !== undefined && doc.userinfo_endpoint !== null && doc.userinfo_endpoint !== '') {
    const parsedUserInfo = httpsUrl(doc.userinfo_endpoint)
    if (!parsedUserInfo) {
      throw new Error(`OIDC discovery for ${base} returned a non-https userinfo_endpoint`)
    }
    userInfoEndpoint = parsedUserInfo
  }

  // Discovery-time SSRF validation for server-fetched secondary endpoints (private/reserved/loopback IPs and DNS).
  await assertSafeUpstreamUrl(tokenEndpoint, resolveHost)
  await assertSafeUpstreamUrl(jwksEndpoint, resolveHost)
  if (userInfoEndpoint) {
    await assertSafeUpstreamUrl(userInfoEndpoint, resolveHost)
  }

  const methods = Array.isArray(doc.token_endpoint_auth_methods_supported) ? doc.token_endpoint_auth_methods_supported : []
  const supported = Array.isArray(doc.scopes_supported) ? doc.scopes_supported : null
  return {
    issuer: doc.issuer,
    authorizationEndpoint,
    tokenEndpoint,
    jwksEndpoint,
    userInfoEndpoint,
    // Same choice Better Auth's discovery makes.
    tokenEndpointAuthentication:
      methods.includes('client_secret_post') && !methods.includes('client_secret_basic') ? 'client_secret_post' : 'client_secret_basic',
    scopes: supported ? SCOPES.filter((scope) => supported.includes(scope)) : SCOPES,
  }
}

const domainList = (domains: string) =>
  domains
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean)

const inDomain = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`)

/** A comma list of at least two-label domains, as entered on the SSO page. */
export function validDomains(domains: string): boolean {
  const list = domainList(domains)
  return list.length > 0 && list.every((d) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d))
}

/**
 * Whether two providers' domain lists could claim the same email. Better Auth
 * picks the provider by email domain across every org, so another org's
 * verified provider must never match. An unverified one claims nothing.
 */
export function domainsOverlap(a: string, b: string): boolean {
  return domainList(a).some((x) => domainList(b).some((y) => inDomain(x, y) || inDomain(y, x)))
}

/**
 * Whether an SSO sign-in's email belongs to the provider's domain(s), the same
 * match Better Auth uses to pick the provider (exact or subdomain, comma list).
 * Better Auth provisions whoever the IdP signs in, and a shared issuer such as
 * accounts.google.com signs in every Google account, consumer accounts on a
 * company address included: there only `hd` says the Workspace manages it.
 */
export function ssoIdentityInDomain(email: string, hd: unknown, provider: { issuer: string; domain: string }): boolean {
  if (!emailInProviderDomain(email, provider.domain)) return false
  return provider.issuer.replace(/\/+$/, '') !== GOOGLE_ISSUER || (typeof hd === 'string' && domainList(provider.domain).some((d) => inDomain(hd.toLowerCase(), d)))
}

export const DOMAIN_VERIFICATION_PREFIX = 'checkrail-verify'

/** Longest Provider ID whose TXT label (`_checkrail-verify-{id}`) fits DNS's 63 characters. */
export const PROVIDER_ID_MAX = 63 - `_${DOMAIN_VERIFICATION_PREFIX}-`.length

/** The DNS TXT records that prove a provider's domains, one per domain: what @better-auth/sso's verify-domain looks up. */
export function domainVerificationRecords(providerId: string, domains: string, token: string): { host: string; value: string }[] {
  const label = `_${DOMAIN_VERIFICATION_PREFIX}-${providerId}`
  return domainList(domains).map((domain) => ({ host: `${label}.${domain}`, value: `${label}=${token}` }))
}

export function emailInProviderDomain(email: string, domains: string): boolean {
  const at = email.trim().toLowerCase().split('@')
  const host = at.length === 2 ? at[1] : ''
  return !!host && domainList(domains).some((d) => inDomain(host, d))
}
