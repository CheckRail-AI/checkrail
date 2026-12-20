import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

const DEFAULT_API_URL = 'http://localhost:3001'
const API_URL_META = 'checkrail-api-url'

function isLoopbackOrPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (
    host === 'localhost' ||
    host === '::1' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    (!host.includes('.') && !host.includes(':'))
  ) {
    return true
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number)
    if (octets.some((n) => n > 255)) return false
    const [a, b] = octets as [number, number, number, number]
    if (a === 127 || a === 10) return true
    if (a === 192 && b === 168) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  // IPv6 ULA (fc00::/7) and link-local (fe80::/10)
  return host.includes(':') && (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host))
}

/** Validate and normalize an API base URL from env (server-only). */
export function resolveServerApiUrl(raw = process.env.API_URL ?? process.env.NEXT_PUBLIC_API_URL ?? DEFAULT_API_URL): string {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      console.warn(`[checkrail-admin] Ignoring API_URL with unsupported protocol (${url.protocol}); falling back to ${DEFAULT_API_URL}`)
      return DEFAULT_API_URL
    }
    if (process.env.NODE_ENV === 'production' && url.protocol === 'http:') {
      const allowInsecure = process.env.ALLOW_INSECURE_API_URL === '1' || process.env.ALLOW_INSECURE_API_URL === 'true'
      if (!isLoopbackOrPrivateHost(url.hostname) && !allowInsecure) {
        console.warn(
          `[checkrail-admin] Refusing plaintext http:// API_URL (${url.origin}) in production. Use https:// or set ALLOW_INSECURE_API_URL=1 to override; falling back to ${DEFAULT_API_URL}.`,
        )
        return DEFAULT_API_URL
      }
      if (!isLoopbackOrPrivateHost(url.hostname) && allowInsecure) {
        console.warn(`[checkrail-admin] Allowing plaintext http:// API_URL (${url.origin}) via ALLOW_INSECURE_API_URL=1.`)
      }
    }
    return url.href.replace(/\/$/, '') || url.origin
  } catch {
    console.warn(`[checkrail-admin] Invalid API_URL; falling back to ${DEFAULT_API_URL}`)
    return DEFAULT_API_URL
  }
}

/** Return a validated http(s) URL string, or null for unsafe/malformed values (e.g. javascript:, data:). */
export function safeHttpUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.href
  } catch {
    return null
  }
}

/** Runtime API URL — layout meta tag (Coolify preview) overrides build-time `NEXT_PUBLIC_API_URL`. */
export function getApiUrl(): string {
  if (typeof window !== 'undefined') {
    const fromMeta = document.querySelector(`meta[name="${API_URL_META}"]`)?.getAttribute('content')
    if (fromMeta) return fromMeta
  }
  return resolveServerApiUrl()
}

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
