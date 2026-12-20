export const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=()'
export const HSTS_HEADER = 'max-age=31536000; includeSubDomains'

export function trustedProxyHops(): number {
  const raw = process.env.TRUSTED_PROXY_HOPS?.trim()
  if (!raw) return 1
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 && n <= 10 ? n : 1
}

/**
 * Determines whether the client reached the app over HTTPS, reading `X-Forwarded-Proto`
 * right-to-left using `TRUSTED_PROXY_HOPS` (matching client IP hop extraction).
 */
export function isHttpsRequest(protocol: string, headers: Headers): boolean {
  if (protocol === 'https:') return true
  const hops = trustedProxyHops()
  if (hops > 0) {
    const chain = (headers.get('x-forwarded-proto') ?? '')
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean)
    if (chain.length >= hops) return chain[chain.length - hops] === 'https'
  }
  return false
}

/** Token-bearing invite and account-link routes must never leak their URL via Referer. */
export function referrerPolicyForPath(pathname: string): 'no-referrer' | 'strict-origin-when-cross-origin' {
  if (
    pathname === '/accept-invite' ||
    pathname.startsWith('/accept-invite/') ||
    pathname === '/link' ||
    pathname.startsWith('/link/')
  ) {
    return 'no-referrer'
  }
  return 'strict-origin-when-cross-origin'
}

/** Returns an https:// origin if POSTHOG_HOST points off-origin; relative paths (default /ingest) use 'self'. */
export function resolvePosthogConnectOrigin(
  raw = process.env.POSTHOG_HOST ?? process.env.NEXT_PUBLIC_POSTHOG_HOST,
): string | null {
  const trimmed = raw?.trim()
  if (!trimmed || trimmed.startsWith('/')) return null
  try {
    const url = new URL(trimmed)
    return url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

/** Cryptographically random 128-bit base64 nonce for per-request CSP. */
export function generateCspNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Buffer.from(bytes).toString('base64')
}

export interface AdminCspOptions {
  nonce: string
  apiOrigin: string
  posthogOrigin?: string | null
  isDev?: boolean
  upgradeInsecure?: boolean
}

export function buildAdminCsp(opts: AdminCspOptions): string {
  const connectSources = ["'self'", opts.apiOrigin]
  if (opts.posthogOrigin && !connectSources.includes(opts.posthogOrigin)) {
    connectSources.push(opts.posthogOrigin)
  }
  if (opts.isDev) {
    connectSources.push('ws:', 'wss:')
  }
  const scriptSrc = [
    "'self'",
    `'nonce-${opts.nonce}'`,
    "'strict-dynamic'",
    ...(opts.isDev ? ["'unsafe-eval'"] : []),
  ]
  const directives = [
    "default-src 'self'",
    `script-src ${scriptSrc.join(' ')}`,
    // Tailwind/Base UI/Recharts inline styles and CodeMirror style-mod require 'unsafe-inline' for styles only.
    "style-src 'self' 'unsafe-inline'",
    // Vendor icons are served by the API (/v1/public/marketplace-icons/:site).
    `img-src 'self' data: blob: ${opts.apiOrigin}`,
    "font-src 'self' data:",
    `connect-src ${connectSources.join(' ')}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(opts.upgradeInsecure ? ['upgrade-insecure-requests'] : []),
  ]
  return directives.join('; ')
}
