import { NextRequest } from 'next/server'
import {
  buildDownstreamResponseHeaders,
  buildUpstreamRequestHeaders,
  checkIngestRateLimit,
  classifyIngestRequest,
  configuredPostHogKey,
  extractClientIp,
  INGEST_MAX_BODY_BYTES,
} from '@/lib/ingest-proxy'

export const dynamic = 'force-dynamic'

const DEFAULT_API_ORIGIN = 'https://eu.i.posthog.com'
const DEFAULT_ASSETS_ORIGIN = 'https://eu-assets.i.posthog.com'
const UPSTREAM_TIMEOUT_MS = 10_000

const ERROR_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
}

function parseHttpsOrigin(raw: string | undefined, fallback: string): string {
  if (!raw?.trim()) return fallback
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol === 'https:') return parsed.origin
  } catch {
    // Fall back to default EU Cloud origin on malformed env input.
  }
  return fallback
}

function buildUpstreamUrl(path: string, search: string, origin: string): URL | null {
  const targetUrl = new URL(origin)
  targetUrl.pathname = path
  targetUrl.search = search
  if (targetUrl.origin !== origin) return null
  return targetUrl
}

/** Reads up to `maxBytes` from a Request stream; returns null if the payload exceeds the limit. */
async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get('content-length') ?? 0)
  if (Number.isFinite(declared) && declared > maxBytes) return null
  if (!request.body) return new Uint8Array(0)

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

async function handleProxy(request: NextRequest | Request): Promise<Response> {
  // Self-hosted installs (or Cloud without POSTHOG_KEY) expose no proxy surface.
  const configuredKey = configuredPostHogKey()
  if (!configuredKey) {
    return new Response('Not Found', { status: 404, headers: ERROR_HEADERS })
  }

  const limit = checkIngestRateLimit(extractClientIp(request.headers))
  if (!limit.allowed) {
    return new Response('Too Many Requests', {
      status: 429,
      headers: { ...ERROR_HEADERS, 'retry-after': String(limit.retryAfterSec) },
    })
  }

  const requestUrl = new URL(request.url)
  const method = request.method.toUpperCase()
  const route = classifyIngestRequest(requestUrl.pathname, method, configuredKey)
  if (!route.ok) {
    return new Response(route.message, { status: route.status, headers: ERROR_HEADERS })
  }

  const origin =
    route.kind === 'static' || route.kind === 'config'
      ? parseHttpsOrigin(process.env.POSTHOG_ASSETS_HOST, DEFAULT_ASSETS_ORIGIN)
      : parseHttpsOrigin(process.env.POSTHOG_UPSTREAM_HOST, DEFAULT_API_ORIGIN)

  const targetUrl = buildUpstreamUrl(route.path, requestUrl.search, origin)
  if (!targetUrl) return new Response('Bad Request', { status: 400, headers: ERROR_HEADERS })

  let body: BodyInit | undefined
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const bounded = await readBoundedBody(request, INGEST_MAX_BODY_BYTES)
    if (bounded === null) return new Response('Payload Too Large', { status: 413, headers: ERROR_HEADERS })
    if (bounded.byteLength > 0) {
      body = bounded.buffer.slice(bounded.byteOffset, bounded.byteOffset + bounded.byteLength) as ArrayBuffer
    }
  }

  const forwardHeaders = buildUpstreamRequestHeaders(request.headers, targetUrl.host)

  let upstream: Response
  try {
    upstream = await fetch(targetUrl.toString(), {
      method,
      headers: forwardHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      ...(body !== undefined ? { body } : {}),
    })
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    return new Response(isTimeout ? 'Gateway Timeout' : 'Bad Gateway', {
      status: isTimeout ? 504 : 502,
      headers: ERROR_HEADERS,
    })
  }

  const responseHeaders = buildDownstreamResponseHeaders(upstream.headers, {
    kind: route.kind,
    cacheable: upstream.ok && (method === 'GET' || method === 'HEAD'),
  })

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  })
}

export const GET = handleProxy
export const POST = handleProxy
export const HEAD = handleProxy
export const OPTIONS = handleProxy
