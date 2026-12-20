import type { Context, MiddlewareHandler } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'
import { env } from '../env.js'

/** Set by the API on every /api/auth request for Better Auth's rate limiter; a client's value is replaced. */
export const CLIENT_IP_HEADER = 'x-checkrail-client-ip'

/**
 * The client's address. Each of our `hops` reverse proxies (TRUSTED_PROXY_HOPS; 1 = Coolify's
 * Traefik) appends the address it received the request from, so the client is that many
 * entries from the right of X-Forwarded-For. Entries further left came from the client and
 * are ignored. With 0 hops, or a shorter chain (the request skipped the proxy), the socket
 * address is used.
 */
export function clientIpFrom(xff: string | undefined, socketIp: string | undefined, hops: number): string | null {
  if (hops > 0) {
    const chain = (xff ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    if (chain.length >= hops) return chain[chain.length - hops]!
  }
  return socketIp || null
}

export function clientIp(c: Context): string | null {
  let socketIp: string | undefined
  try {
    socketIp = getConnInfo(c).remote.address
  } catch {
    // No Node socket (app.request() in tests).
  }
  return clientIpFrom(c.req.header('x-forwarded-for'), socketIp, env.trustedProxyHops)
}

interface Bucket {
  count: number
  resetAt: number
}

export const DEFAULT_MAX_BUCKETS = 10_000
const MIXED_SWEEP_INTERVAL_MS = 1_000
let lastMixedSweepAt = 0

/**
 * Bound a fixed-window rate-limit map in O(1) amortized time. Because every entry
 * shares the same windowMs and fresh entries append to the tail, resetAt is
 * monotonically non-decreasing in Map iteration order.
 */
function pruneOrderedBuckets(buckets: Map<string, Bucket>, now: number, maxBuckets: number): void {
  if (buckets.size <= maxBuckets) return
  for (const [key, value] of buckets) {
    if (value.resetAt > now) break
    buckets.delete(key)
  }
  while (buckets.size > maxBuckets) {
    const oldest = buckets.keys().next().value
    if (oldest === undefined) break
    buckets.delete(oldest)
  }
}

/**
 * Bound the shared rateLimitByKey map (callers may mix windowMs values).
 * Throttles full expiration sweeps so a saturated key flood cannot force O(N) scans per request.
 */
function pruneMixedBuckets(buckets: Map<string, Bucket>, now: number, maxBuckets: number): void {
  if (buckets.size <= maxBuckets) return
  if (now - lastMixedSweepAt >= MIXED_SWEEP_INTERVAL_MS) {
    lastMixedSweepAt = now
    for (const [key, value] of buckets) {
      if (value.resetAt <= now) buckets.delete(key)
    }
  }
  while (buckets.size > maxBuckets) {
    const oldest = buckets.keys().next().value
    if (oldest === undefined) break
    buckets.delete(oldest)
  }
}

/**
 * Fixed-window in-memory limiter. Good enough for single-instance v1;
 * swap for a shared store when the API scales out.
 */
export function rateLimitByKey(opts: {
  windowMs: number
  max: number
  key: string
  maxBuckets?: number
}): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const buckets = rateLimitByKey.buckets
  const now = Date.now()
  let bucket = buckets.get(opts.key)
  if (!bucket || bucket.resetAt <= now) {
    buckets.delete(opts.key)
    bucket = { count: 0, resetAt: now + opts.windowMs }
    buckets.set(opts.key, bucket)
    pruneMixedBuckets(buckets, now, opts.maxBuckets ?? DEFAULT_MAX_BUCKETS)
  }
  bucket.count += 1
  if (bucket.count > opts.max) {
    return { allowed: false, retryAfterSec: Math.ceil((bucket.resetAt - now) / 1000) }
  }
  return { allowed: true }
}
rateLimitByKey.buckets = new Map<string, Bucket>()

/** Seconds until `key`'s bucket has room, or 0 if it has room now. Never counts. */
export function rateLimitFullFor(key: string, max: number, now = Date.now()): number {
  const bucket = rateLimitByKey.buckets.get(key)
  return bucket && bucket.resetAt > now && bucket.count >= max ? Math.ceil((bucket.resetAt - now) / 1000) : 0
}

export function rateLimit(opts: { windowMs: number; max: number; maxBuckets?: number }): MiddlewareHandler {
  const buckets = new Map<string, Bucket>()
  const maxBuckets = opts.maxBuckets ?? DEFAULT_MAX_BUCKETS

  return async (c, next) => {
    const ip = clientIp(c) ?? 'unknown'
    const now = Date.now()
    let bucket = buckets.get(ip)
    if (!bucket || bucket.resetAt <= now) {
      buckets.delete(ip)
      bucket = { count: 0, resetAt: now + opts.windowMs }
      buckets.set(ip, bucket)
      pruneOrderedBuckets(buckets, now, maxBuckets)
    }
    bucket.count += 1
    if (bucket.count > opts.max) {
      return c.json({ error: 'rate_limited' }, 429, {
        'Retry-After': String(Math.ceil((bucket.resetAt - now) / 1000)),
      })
    }
    await next()
  }
}
