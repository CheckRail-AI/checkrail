import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { getConnInfo } from '@hono/node-server/conninfo'
import { env } from '../env.js'
import { handleOrgEndpoint } from '../mcp/org-endpoint.js'
import { authenticateOrgRequest, bearerFrom, orgAuthDeps, plausibleOrgToken } from '../middleware/org.js'
import { deviceTokenSignedByUs, pastUnverifiedExp } from '../lib/tokens.js'
import { cachedPlanRefusal } from '../lib/plan-access.js'
import { KeysUnavailableError } from '../lib/mcp-token.js'

export type RateVerdict = { allowed: true } | { allowed: false; retryAfterSec: number }

export interface RateLimiter {
  /** Count one hit against `key` and say whether it is within the limit. */
  check(key: string, now?: number): RateVerdict
  /** Whether `key` is already at its limit, without counting a hit. */
  peek(key: string, now?: number): RateVerdict
  /** Return one previously counted hit for `key` when the bucket is still live. */
  refund(key: string, now?: number): void
  reset(): void
}

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * ponytail: fixed-window in-memory rate limiter with bounded bucket count. When
 * full, expired buckets go first, then the oldest bucket still under its limit; a
 * bucket at its limit is never evicted before its window ends, so fresh keys cannot
 * flush it. When every bucket is live and at its limit (saturation attack), new keys
 * fail closed until the earliest window expires. Ceiling: finding an evictable bucket
 * is an O(n) scan, and state is single-instance; upgrade path for multi-replica
 * deployments is a shared Redis sliding window.
 */
export function createRateLimiter(opts: {
  windowMs: number
  max: number | (() => number)
  maxEntries?: number
}): RateLimiter {
  const maxEntries = opts.maxEntries ?? 10_000
  const maxLimit = typeof opts.max === 'function' ? opts.max : () => opts.max as number
  const buckets = new Map<string, { count: number; resetAt: number }>()
  const denied = (resetAt: number, now: number): RateVerdict => ({
    allowed: false,
    retryAfterSec: Math.max(1, Math.ceil((resetAt - now) / 1000)),
  })
  const earliestResetAt = (now: number): number => {
    const first = buckets.values().next().value
    return first ? first.resetAt : now + opts.windowMs
  }
  const isSaturated = (now: number): boolean => {
    if (buckets.size < maxEntries) return false
    const limit = maxLimit()
    for (const v of buckets.values()) {
      if (v.resetAt <= now || v.count < limit) return false
    }
    return true
  }
  /** Make room for one more bucket; false when every bucket is live and at its limit. */
  const makeRoom = (now: number): boolean => {
    // Map order is resetAt order, so expired buckets are a prefix.
    for (const [k, v] of buckets) {
      if (v.resetAt <= now) buckets.delete(k)
      else break
    }
    if (buckets.size < maxEntries) return true
    const limit = maxLimit()
    for (const [k, v] of buckets) {
      if (v.count < limit) {
        buckets.delete(k)
        return true
      }
    }
    return false
  }
  return {
    check(key: string, now = Date.now()) {
      let bucket = buckets.get(key)
      if (!bucket || bucket.resetAt <= now) {
        if (bucket) {
          // Delete before re-inserting so Map iteration order stays sorted by resetAt.
          buckets.delete(key)
        } else if (buckets.size >= maxEntries && !makeRoom(now)) {
          return denied(earliestResetAt(now), now)
        }
        bucket = { count: 0, resetAt: now + opts.windowMs }
        buckets.set(key, bucket)
      }
      bucket.count += 1
      return bucket.count > maxLimit() ? denied(bucket.resetAt, now) : { allowed: true }
    },
    peek(key: string, now = Date.now()) {
      const bucket = buckets.get(key)
      if (bucket) {
        return bucket.resetAt > now && bucket.count >= maxLimit() ? denied(bucket.resetAt, now) : { allowed: true }
      }
      return isSaturated(now) ? denied(earliestResetAt(now), now) : { allowed: true }
    },
    refund(key: string, now = Date.now()) {
      const bucket = buckets.get(key)
      if (bucket && bucket.resetAt > now && bucket.count > 0) bucket.count -= 1
    },
    reset() {
      buckets.clear()
    },
  }
}

/**
 * Bounded negative cache for failed pre-auth tokens (hashed) so replaying a bad
 * API key or forged ES256 JWT never repeats Postgres or ECDSA work.
 * ponytail: single-instance Map with FIFO eviction at maxEntries; upgrade path: Redis TTL keys.
 */
function createFailedTokenCache(ttlMs = 30_000, maxEntries = 10_000) {
  const entries = new Map<string, number>()
  const digest = (resource: string, token: string) =>
    createHash('sha256').update(`${resource}\0${token}`).digest('base64url')
  return {
    has(resource: string, token: string, now = Date.now()): boolean {
      const key = digest(resource, token)
      const expiresAt = entries.get(key)
      if (expiresAt === undefined) return false
      if (expiresAt <= now) {
        entries.delete(key)
        return false
      }
      return true
    },
    add(resource: string, token: string, now = Date.now()): void {
      const key = digest(resource, token)
      if (entries.has(key)) entries.delete(key)
      else if (entries.size >= maxEntries) {
        for (const [k, exp] of entries) {
          if (exp <= now) entries.delete(k)
          else break
        }
        if (entries.size >= maxEntries) {
          const oldest = entries.keys().next().value
          if (oldest !== undefined) entries.delete(oldest)
        }
      }
      entries.set(key, now + ttlMs)
    },
    reset(): void {
      entries.clear()
    },
  }
}

export const failedTokenCache = createFailedTokenCache()

export function clientIpFrom(xff: string | undefined, socketIp: string | undefined, hops = env.trustedProxyHops): string | null {
  if (hops > 0) {
    const chain = (xff ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    if (chain.length >= hops) return chain[chain.length - hops]!
  }
  return socketIp || null
}

/**
 * Normalize a client IP for rate-limit bucketing:
 * - IPv4-mapped IPv6 (`::ffff:a.b.c.d` / `::ffff:xxxx:yyyy`) unwraps to IPv4 so
 *   dual-stack Node sockets do not collapse all IPv4 callers into one `/64`.
 * - Native IPv6 addresses are masked to their `/64` network prefix so rotating
 *   interface identifiers within one allocation share a bucket.
 */
export function normalizeIpKey(rawIp: string): string {
  let addr = rawIp.trim().toLowerCase()
  // Some proxies append `ip:port` to X-Forwarded-For: `1.2.3.4:5678` or `[2001:db8::1]:5678`.
  // A bare IPv6 address has several colons and no brackets, so it is left alone.
  const v4Port = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(addr)
  if (v4Port) addr = v4Port[1]!
  const v6Port = /^\[([^\]]+)\]:\d{1,5}$/.exec(addr)
  if (v6Port) addr = v6Port[1]!
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1)
  const zoneIdx = addr.indexOf('%')
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx)
  const kind = isIP(addr)
  if (kind === 4) return addr
  if (kind !== 6) return addr || 'unknown'

  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':')
    const v4 = addr.slice(lastColon + 1)
    const parts = v4.split('.').map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return addr
    const hi = ((parts[0]! << 8) | parts[1]!).toString(16)
    const lo = ((parts[2]! << 8) | parts[3]!).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const halves = addr.split('::')
  if (halves.length > 2) return addr
  const groups =
    halves.length === 2
      ? [
          ...(halves[0] ? halves[0].split(':') : []),
          ...Array<string>(8 - ((halves[0] ? halves[0].split(':').length : 0) + (halves[1] ? halves[1].split(':').length : 0))).fill('0'),
          ...(halves[1] ? halves[1].split(':') : []),
        ]
      : halves[0]!.split(':')
  if (groups.length !== 8) return addr

  const nums = groups.map((g) => parseInt(g, 16))
  // Unwrap IPv4-mapped IPv6 (::ffff:0:0/96) to dotted-quad IPv4.
  if (nums[0] === 0 && nums[1] === 0 && nums[2] === 0 && nums[3] === 0 && nums[4] === 0 && nums[5] === 0xffff) {
    const hi = nums[6]!
    const lo = nums[7]!
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`
  }
  return `${nums[0]!.toString(16)}:${nums[1]!.toString(16)}:${nums[2]!.toString(16)}:${nums[3]!.toString(16)}::/64`
}

export function clientIp(c: Context): string {
  let socketIp: string | undefined
  try {
    socketIp = getConnInfo(c).remote.address
  } catch {
    // No Node socket (app.request() in tests).
  }
  return normalizeIpKey(clientIpFrom(c.req.header('x-forwarded-for'), socketIp) ?? 'unknown')
}

export function ipRateLimit(limiter: RateLimiter): MiddlewareHandler {
  return async (c, next) => {
    const verdict = limiter.check(clientIp(c))
    if (!verdict.allowed) {
      return c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(verdict.retryAfterSec) })
    }
    await next()
  }
}

export const MCP_BODY_LIMIT_BYTES = 1024 * 1024

export const gatewayRateLimits = {
  orgMetadataIp: createRateLimiter({ windowMs: 60_000, max: () => positiveIntEnv('GATEWAY_METADATA_IP_RPM', 120) }),
  orgPreAuthIp: createRateLimiter({ windowMs: 60_000, max: () => positiveIntEnv('GATEWAY_ORG_PREAUTH_IP_RPM', 3000) }),
  unauthIp: createRateLimiter({ windowMs: 60_000, max: () => positiveIntEnv('GATEWAY_UNAUTH_IP_RPM', 120) }),
  /**
   * Hard pre-auth per-IP cap for tokens that require DB or ECDSA work (`smk_*` API keys and
   * ES256 JWTs). Checked synchronously before authenticateOrgRequest and refunded on valid auth,
   * so rotating random `smk_<random>` or forged ES256 headers cannot bypass unauthIp or DoS Postgres/ECDSA.
   */
  unauthHardIp: createRateLimiter({
    windowMs: 60_000,
    max: () => positiveIntEnv('GATEWAY_UNAUTH_HARD_IP_RPM', positiveIntEnv('GATEWAY_UNAUTH_IP_RPM', 120)),
  }),
  /** Expired tokens we signed, per address: refreshes are routine, so 10× the failed-auth limit by default. */
  expiredIp: createRateLimiter({ windowMs: 60_000, max: () => positiveIntEnv('GATEWAY_EXPIRED_IP_RPM', 10 * positiveIntEnv('GATEWAY_UNAUTH_IP_RPM', 120)) }),
  principal: createRateLimiter({ windowMs: 60_000, max: () => positiveIntEnv('GATEWAY_PRINCIPAL_RPM', 600) }),
  org: createRateLimiter({ windowMs: 60_000, max: () => positiveIntEnv('GATEWAY_ORG_RPM', 3000) }),
  tunnelUpgradeIp: createRateLimiter({ windowMs: 60_000, max: () => positiveIntEnv('GATEWAY_TUNNEL_UPGRADE_IP_RPM', 300) }),
  /** Failed connector-test tokens per address. Valid calls all come from the API's one address, so they are limited per org. */
  internalTestIp: createRateLimiter({ windowMs: 60_000, max: () => positiveIntEnv('GATEWAY_INTERNAL_TEST_IP_RPM', 60) }),
  internalTestOrg: createRateLimiter({ windowMs: 60_000, max: () => positiveIntEnv('GATEWAY_INTERNAL_TEST_ORG_RPM', 60) }),
}

/** Enforce principal-keyed and org-ceiling rate limits for authenticated MCP requests. */
export function checkPrincipalRateLimit(
  organizationId: string,
  memberId: string,
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const principalVerdict = gatewayRateLimits.principal.check(`org:${organizationId}:member:${memberId}`)
  if (!principalVerdict.allowed) return principalVerdict
  return gatewayRateLimits.org.check(organizationId)
}

/**
 * Org endpoint (ADR-0019): `/org/{orgSlug}/mcp` aggregates the Member's
 * assigned remote servers; `/org/{orgSlug}/mcp/{serverId}` serves one. The
 * gateway is an OAuth protected resource here (RFC 9728) for the API's MCP AS.
 */
export const org = new Hono()

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const SERVER_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/

function target(c: Context) {
  const orgSlug = c.req.param('orgSlug') ?? ''
  const serverId = c.req.param('serverId') ?? null
  if (!env.gatewayUrl || !env.mcpOauthIssuer) return null
  if (!SLUG_RE.test(orgSlug) || (serverId !== null && !SERVER_ID_RE.test(serverId))) return null
  const path = `/org/${orgSlug}/mcp${serverId ? `/${serverId}` : ''}`
  return {
    orgSlug,
    serverId,
    resource: `${env.gatewayUrl}${path}`,
    metadataUrl: `${env.gatewayUrl}/.well-known/oauth-protected-resource${path}`,
  }
}

function metadata(c: Context) {
  const t = target(c)
  if (!t) return c.json({ error: 'not_found' }, 404)
  return c.json({
    resource: t.resource,
    // claude.ai uses only the first entry.
    authorization_servers: [env.mcpOauthIssuer],
    scopes_supported: ['mcp'],
    bearer_methods_supported: ['header'],
    resource_name: 'CheckRail',
  })
}

const metadataLimit = ipRateLimit(gatewayRateLimits.orgMetadataIp)
org.get('/.well-known/oauth-protected-resource/org/:orgSlug/mcp', metadataLimit, metadata)
org.get('/.well-known/oauth-protected-resource/org/:orgSlug/mcp/:serverId', metadataLimit, metadata)

async function serve(c: Context) {
  const t = target(c)
  if (!t) return c.json({ error: 'not_found' }, 404)
  const authorization = c.req.header('authorization')
  const token = bearerFrom(authorization)
  const ip = clientIp(c)
  // claude.ai starts sign-in (or refreshes) only on a 401 that carries resource_metadata, so
  // every 401 and 429 here carries the challenge.
  const challenge = () => {
    const params = [`resource_metadata="${t.metadataUrl}"`, 'scope="mcp"']
    if (authorization) params.push('error="invalid_token"')
    c.header('WWW-Authenticate', `Bearer ${params.join(', ')}`)
  }
  const refuse = (retryAfterSec: number) => {
    challenge()
    return c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retryAfterSec) })
  }
  const unauthorized = () => {
    challenge()
    return c.json({ error: authorization ? 'invalid_token' : 'unauthorized' }, 401)
  }
  // Unconditional pre-auth IP cap bounds concurrent bursts before any DB/crypto work.
  const preAuthVerdict = gatewayRateLimits.orgPreAuthIp.check(ip)
  if (!preAuthVerdict.allowed) return refuse(preAuthVerdict.retryAfterSec)
  // Failed sign-ins are bucketed per address; hosted clients share vendor egress addresses
  // across tenants, so a full bucket never refuses a locally-verified device token or a
  // valid credential within the hard pre-auth failure cap.
  const unauthPeek = gatewayRateLimits.unauthIp.peek(ip)
  const plausible = plausibleOrgToken(token)
  if (!unauthPeek.allowed && !plausible) return refuse(unauthPeek.retryAfterSec)
  // Replayed failed tokens for the same resource skip DB/ECDSA work immediately.
  if (token && failedTokenCache.has(t.resource, token)) {
    const verdict = gatewayRateLimits.unauthIp.check(ip)
    return verdict.allowed ? unauthorized() : refuse(verdict.retryAfterSec)
  }
  // Expired tokens we signed are routine refreshes and do not count as failures; they have
  // their own, larger per-address bucket. Once it is full, a token whose own `exp` has passed
  // is answered 401 without verifying it: it could not authenticate anyway, and a 401 with
  // the challenge (not a 429) is what makes a legitimate client refresh straight away.
  if (token && !gatewayRateLimits.expiredIp.peek(ip).allowed && pastUnverifiedExp(token)) return unauthorized()
  // Hard pre-auth cap for tokens that require DB or ECDSA work (`smk_*` and ES256):
  // counted synchronously before auth (blocking concurrent bursts and random token rotation)
  // and refunded when authentication succeeds or identifies a legitimately expired token.
  const needsHardCap = Boolean(token && plausible && !deviceTokenSignedByUs(token))
  if (needsHardCap) {
    const hardVerdict = gatewayRateLimits.unauthHardIp.check(ip)
    if (!hardVerdict.allowed) return refuse(hardVerdict.retryAfterSec)
  }
  let principal: Awaited<ReturnType<typeof authenticateOrgRequest>>
  try {
    principal = await authenticateOrgRequest(authorization, t, orgAuthDeps)
  } catch (err) {
    if (needsHardCap) gatewayRateLimits.unauthHardIp.refund(ip)
    if (err instanceof KeysUnavailableError) {
      console.warn('[gateway] MCP OAuth signing keys unavailable:', err.cause instanceof Error ? err.cause.message : err.cause)
      return c.json({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '5' })
    }
    throw err
  }
  if (!principal) {
    if (plausible && token) failedTokenCache.add(t.resource, token)
    const verdict = gatewayRateLimits.unauthIp.check(ip)
    return verdict.allowed ? unauthorized() : refuse(verdict.retryAfterSec)
  }
  if (needsHardCap) gatewayRateLimits.unauthHardIp.refund(ip)
  if ('expired' in principal) {
    gatewayRateLimits.expiredIp.check(ip)
    return unauthorized()
  }
  const authVerdict = checkPrincipalRateLimit(principal.organizationId, principal.memberId)
  if (!authVerdict.allowed) {
    return c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(authVerdict.retryAfterSec) })
  }
  const refusal = await cachedPlanRefusal(principal.organizationId)
  if (refusal) return c.json({ error: refusal.error }, refusal.status)
  return handleOrgEndpoint(c, principal, t.serverId)
}

// The SDK buffers whole bodies; 1 MB covers any real MCP request.
const limit = bodyLimit({ maxSize: MCP_BODY_LIMIT_BYTES })
org.all('/org/:orgSlug/mcp', limit, serve)
org.all('/org/:orgSlug/mcp/:serverId', limit, serve)
