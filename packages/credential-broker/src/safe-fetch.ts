import { fetch as undiciFetch, type Agent, type Response as UndiciResponse } from 'undici'
import { createPinnedDispatcher } from './pinned-fetch.js'
import { assertSafeUpstreamUrl, UpstreamUrlBlockedError, type PinnedAddress, type ResolveHost } from './ssrf.js'
import type { Fetch } from './upstream-oauth.js'

export const MAX_SAFE_FETCH_BYTES = 1024 * 1024 // 1 MiB

const NULL_BODY_STATUSES = new Set([204, 205, 304])

async function readBodyCapped(res: Pick<UndiciResponse, 'headers' | 'body'>, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const rawLength = res.headers.get('content-length')
  if (rawLength !== null) {
    const declared = Number(rawLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`provider response exceeded ${maxBytes} bytes`)
    }
  }
  if (!res.body) return new Uint8Array(0)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`provider response exceeded ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export interface SafeFetchOptions {
  maxResponseBytes?: number
  createDispatcher?: (hostname: string, pinned: PinnedAddress) => Agent
  resolveHost?: ResolveHost
}

/**
 * Build a fetch for broker calls to a provider: the SSRF guard, the connection
 * pinned to the address it checked (destroyed after reading a capped body), and
 * no redirects (a 3xx could point back inside).
 */
export function createSafeFetch(options: SafeFetchOptions = {}): Fetch {
  const maxBytes = options.maxResponseBytes ?? MAX_SAFE_FETCH_BYTES
  const makeDispatcher = options.createDispatcher ?? createPinnedDispatcher
  return async (url, init) => {
    const { url: safe, pinnedAddress } = await assertSafeUpstreamUrl(url, options.resolveHost)
    const dispatcher = pinnedAddress ? makeDispatcher(safe.hostname, pinnedAddress) : undefined
    try {
      const res = await undiciFetch(safe, {
        ...(init as Parameters<typeof undiciFetch>[1]),
        redirect: 'manual',
        dispatcher,
      })
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {})
        throw new UpstreamUrlBlockedError('provider redirects are not followed')
      }
      const bytes = await readBodyCapped(res, maxBytes)
      const headers = new Headers()
      res.headers.forEach((value, key) => {
        const lower = key.toLowerCase()
        // Undici already decompressed the body stream when we buffered it.
        if (lower === 'content-encoding' || lower === 'content-length') return
        headers.append(key, value)
      })
      return new Response(NULL_BODY_STATUSES.has(res.status) ? null : bytes, {
        status: res.status,
        statusText: res.statusText,
        headers,
      })
    } finally {
      if (dispatcher) await dispatcher.destroy().catch(() => {})
    }
  }
}

/** Default SSRF-guarded, pinned, response-capped fetch for all broker calls. */
export const safeFetch: Fetch = createSafeFetch()
