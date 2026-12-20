/**
 * Strict validation, header allowlisting, and per-IP rate limiting for the
 * Admin Console's first-party PostHog reverse proxy (`/ingest/[[...path]]`).
 */

import { trustedProxyHops } from './security-headers'

export const INGEST_MAX_BODY_BYTES = 2 * 1024 * 1024 // 2 MiB (covers compressed PostHog Session Replay batches)
export const INGEST_RATE_LIMIT_WINDOW_MS = 60_000
export const INGEST_RATE_LIMIT_MAX = 120
const MAX_RATE_LIMIT_BUCKETS = 10_000

const POSTHOG_KEY_RE = /^phc_[A-Za-z0-9_-]+$/
const STATIC_ASSET_RE = /^\/static\/[A-Za-z0-9._-]+\.(?:js|css|map)$/
const REMOTE_CONFIG_RE = /^\/array\/(phc_[A-Za-z0-9_-]+)\/config(?:\.js)?$/

/** Returns the configured PostHog project key (if valid), or null when analytics are disabled. */
export function configuredPostHogKey(): string | null {
  const key = (process.env.POSTHOG_KEY ?? process.env.NEXT_PUBLIC_POSTHOG_KEY)?.trim()
  return key && POSTHOG_KEY_RE.test(key) ? key : null
}

const ALLOWED_INGEST_PATHS = new Set([
  '/e',
  '/e/',
  '/s',
  '/s/',
  '/batch',
  '/batch/',
  '/capture',
  '/capture/',
  '/engage',
  '/engage/',
  '/decide',
  '/decide/',
  '/flags',
  '/flags/',
  '/i/v0/e',
  '/i/v0/e/',
])

/** Strict request header allowlist — Cookie, Authorization, Origin, Referer, and forwarding headers are never sent upstream. */
export const ALLOWED_INGEST_REQUEST_HEADERS = new Set([
  'content-type',
  'content-encoding',
  'accept',
  'accept-language',
  'user-agent',
])

const ALLOWED_INGEST_RESPONSE_HEADERS = new Set([
  'content-type',
  'cache-control',
  'etag',
  'last-modified',
  'vary',
])

export type IngestRouteKind = 'static' | 'config' | 'ingest'

export type ClassifiedIngestRoute =
  | { ok: true; kind: IngestRouteKind; path: string }
  | { ok: false; status: 400 | 404 | 405; message: string }

export function classifyIngestRequest(
  pathname: string,
  method: string,
  configuredKey: string | null = configuredPostHogKey(),
): ClassifiedIngestRoute {
  const rest = pathname.replace(/^\/ingest/, '') || '/'
  let decoded: string
  try {
    decoded = decodeURIComponent(rest)
  } catch {
    return { ok: false, status: 400, message: 'Bad Request' }
  }
  for (const candidate of [rest, decoded]) {
    if (
      !candidate.startsWith('/') ||
      candidate.startsWith('//') ||
      candidate.includes('\\') ||
      candidate.includes('..') ||
      /[\x00-\x1f\x7f]/.test(candidate)
    ) {
      return { ok: false, status: 400, message: 'Bad Request' }
    }
  }

  const upper = method.toUpperCase()
  if (STATIC_ASSET_RE.test(rest)) {
    if (upper !== 'GET' && upper !== 'HEAD' && upper !== 'OPTIONS') {
      return { ok: false, status: 405, message: 'Method Not Allowed' }
    }
    return { ok: true, kind: 'static', path: rest }
  }

  const configMatch = REMOTE_CONFIG_RE.exec(rest)
  if (configMatch) {
    // Only proxy remote config for this deployment's configured PostHog project key.
    if (!configuredKey || configMatch[1] !== configuredKey) {
      return { ok: false, status: 404, message: 'Not Found' }
    }
    if (upper !== 'GET' && upper !== 'HEAD' && upper !== 'OPTIONS') {
      return { ok: false, status: 405, message: 'Method Not Allowed' }
    }
    return { ok: true, kind: 'config', path: rest }
  }

  if (ALLOWED_INGEST_PATHS.has(rest)) {
    if (upper !== 'POST' && upper !== 'GET' && upper !== 'OPTIONS') {
      return { ok: false, status: 405, message: 'Method Not Allowed' }
    }
    return { ok: true, kind: 'ingest', path: rest }
  }

  return { ok: false, status: 404, message: 'Not Found' }
}

/** Builds a clean header bag containing ONLY allowlisted headers plus upstream Host. */
export function buildUpstreamRequestHeaders(incoming: Headers, targetHost: string): Headers {
  const out = new Headers()
  for (const [key, value] of incoming.entries()) {
    if (ALLOWED_INGEST_REQUEST_HEADERS.has(key.toLowerCase())) {
      out.set(key, value)
    }
  }
  out.set('host', targetHost)
  return out
}

/** Builds a sanitized downstream response header bag with strict anti-sniffing/anti-framing headers. */
export function buildDownstreamResponseHeaders(
  upstreamHeaders: Headers,
  opts: { kind: IngestRouteKind; cacheable: boolean },
): Headers {
  const out = new Headers()
  for (const [key, value] of upstreamHeaders.entries()) {
    if (ALLOWED_INGEST_RESPONSE_HEADERS.has(key.toLowerCase())) {
      out.set(key, value)
    }
  }
  out.set('x-content-type-options', 'nosniff')
  out.set('x-frame-options', 'DENY')
  out.set('referrer-policy', 'no-referrer')
  out.set('content-security-policy', "default-src 'none'; frame-ancestors 'none'")
  if (opts.kind === 'static' && opts.cacheable) {
    out.set('cache-control', 'public, max-age=86400')
  } else if (opts.kind === 'config' && !out.has('cache-control')) {
    // Preserve PostHog's upstream Cache-Control for remote config; default to no-store so live kill-switches apply immediately.
    out.set('cache-control', 'no-store')
  }
  return out
}

/**
 * Extracts client IP from trusted reverse-proxy hops (right-to-left in X-Forwarded-For),
 * matching `apps/api/src/middleware/rate-limit.ts`. Never trusts `x-real-ip` or
 * forwarding headers when `TRUSTED_PROXY_HOPS=0` or the chain is shorter than `hops`.
 */
export function extractClientIp(headers: Headers): string {
  const hops = trustedProxyHops()
  if (hops > 0) {
    const chain = (headers.get('x-forwarded-for') ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
    if (chain.length >= hops) return chain[chain.length - hops]!
  }
  return 'unknown'
}

interface Bucket {
  count: number
  resetAt: number
}

// ponytail: fixed-window in-memory limiter (single-instance ceiling; swap for shared store on multi-replica scale-out).
const buckets = new Map<string, Bucket>()

export function checkIngestRateLimit(
  ip: string,
  opts: { now?: number; windowMs?: number; max?: number } = {},
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const now = opts.now ?? Date.now()
  const windowMs = opts.windowMs ?? INGEST_RATE_LIMIT_WINDOW_MS
  const max = opts.max ?? INGEST_RATE_LIMIT_MAX

  let bucket = buckets.get(ip)
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs }
    buckets.set(ip, bucket)
  }
  bucket.count += 1
  if (bucket.count > max) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) }
  }

  if (buckets.size > MAX_RATE_LIMIT_BUCKETS) {
    for (const [key, value] of buckets) {
      if (value.resetAt <= now) buckets.delete(key)
    }
    // Hard cap even if all entries are within the current window (e.g. spoofed-IP flood).
    while (buckets.size > MAX_RATE_LIMIT_BUCKETS) {
      const oldest = buckets.keys().next().value
      if (oldest === undefined) break
      buckets.delete(oldest)
    }
  }
  return { allowed: true }
}

export function resetIngestRateLimit(): void {
  buckets.clear()
}
