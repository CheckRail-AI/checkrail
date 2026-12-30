import { PROTOCOL_VERSION_META_KEY, type JSONRPCMessage, type Transport, type TransportSendOptions } from '@modelcontextprotocol/server'
import { fetch as undiciFetch, type Agent, type Response as UndiciResponse } from 'undici'
import { createPinnedDispatcher } from '../upstream/pinned-fetch.js'
import type { PinnedAddress } from '../upstream/ssrf.js'

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024 // 10 MiB
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000
export const DISCOVERY_UPSTREAM_TIMEOUT_MS = 20_000

/** The upstream answered HTTP with an error and no JSON-RPC body (e.g. 401 from a sign-in gate). */
export class UpstreamHttpError extends Error {
  constructor(readonly status: number) {
    super(`upstream answered HTTP ${status}`)
    this.name = 'UpstreamHttpError'
  }
}

/** The upstream response body exceeded the streaming byte cap. */
export class UpstreamResponseTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`upstream response exceeded ${limitBytes} bytes`)
    this.name = 'UpstreamResponseTooLargeError'
  }
}

export async function readResponseTextCapped(
  res: Pick<UndiciResponse, 'headers' | 'body'>,
  maxBytes: number,
): Promise<string> {
  const rawLength = res.headers.get('content-length')
  if (rawLength !== null) {
    const declared = Number(rawLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {})
      throw new UpstreamResponseTooLargeError(maxBytes)
    }
  }
  if (!res.body) return ''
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
        throw new UpstreamResponseTooLargeError(maxBytes)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

export interface UnaryHttpTransportOptions {
  timeoutMs?: number
  maxResponseBytes?: number
  createDispatcher?: (hostname: string, pinned: PinnedAddress) => Agent
}

/** MCP 2026-07-28 repeats the version, method and tool name in headers; a 2025-era message has no envelope and gets none. */
function modernHeaders(message: JSONRPCMessage): Record<string, string> {
  if (!('method' in message)) return {}
  const params = message.params as { name?: unknown; _meta?: Record<string, unknown> } | undefined
  const version = params?._meta?.[PROTOCOL_VERSION_META_KEY]
  if (typeof version !== 'string') return {}
  return {
    'mcp-protocol-version': version,
    'mcp-method': message.method,
    // Only a plain name: a tool name that needs encoding fails at the upstream instead of injecting a header.
    ...(message.method === 'tools/call' && typeof params?.name === 'string' && /^[\x21-\x7e]+$/.test(params.name) ? { 'mcp-name': params.name } : {}),
  }
}

/** Per-call headers the SDK adds (`Mcp-Param-*`). */
const headersOf = (options?: TransportSendOptions): Record<string, string> => Object.fromEntries(new Headers(options?.headers ?? {}))

/** ponytail: buffered unary JSON-RPC — upgrade path: framed tunnel streaming transport. */
export class UnaryHttpTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void

  private readonly timeoutOverrideMs?: number
  private readonly maxResponseBytes: number
  private dispatcher?: Agent
  private closed = false
  /** Given by a server that keeps sessions (Hugging Face), which then refuses every call without it. */
  sessionId?: string
  private readonly inFlight = new Set<AbortController>()

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string> = {},
    pinnedAddress?: PinnedAddress,
    options: UnaryHttpTransportOptions = {},
  ) {
    this.timeoutOverrideMs = options.timeoutMs
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
    const makeDispatcher = options.createDispatcher ?? createPinnedDispatcher
    this.dispatcher = pinnedAddress
      ? makeDispatcher(new URL(url).hostname, pinnedAddress)
      : undefined
  }

  async start(): Promise<void> {}

  async close(): Promise<void> {
    this.closed = true
    for (const controller of this.inFlight) {
      controller.abort(new Error('transport closed'))
    }
    this.inFlight.clear()
    const dispatcher = this.dispatcher
    this.dispatcher = undefined
    // One session per request here, so give it back. In the background: the caller already has its answer.
    if (this.sessionId) void this.endSession(this.sessionId, dispatcher)
    else if (dispatcher) await dispatcher.destroy().catch(() => {})
    this.onclose?.()
  }

  /**
   * Deliver each event as it arrives and stop at the answer to `id`: a server may hold the stream open after it.
   * False when the stream ended without a JSON-RPC message.
   */
  private async deliverEvents(res: UndiciResponse, id: unknown): Promise<boolean> {
    if (!res.body) return false
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let delivered = false
    let total = 0
    let text = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        total += value?.byteLength ?? 0
        if (total > this.maxResponseBytes) throw new UpstreamResponseTooLargeError(this.maxResponseBytes)
        text += done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true })
        // Up to the last complete event; the rest waits for more. Only the new text can complete one.
        const end = Math.max(text.lastIndexOf('\n\n'), text.lastIndexOf('\n\r\n'))
        if (end >= 0) {
          for (const data of sseData(text.slice(0, end))) {
            const m = JSON.parse(data) as Record<string, unknown> | null
            if (!m || typeof m !== 'object' || !('jsonrpc' in m)) continue
            delivered = true
            this.onmessage?.(m as unknown as JSONRPCMessage)
            if (m.id === id && !('method' in m)) return true
          }
          text = text.slice(end)
        }
        if (done) return delivered
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  }

  /** A server may refuse this (405) or be gone: nothing depends on it. */
  private async endSession(sessionId: string, dispatcher?: Agent): Promise<void> {
    try {
      const res = await undiciFetch(this.url, {
        method: 'DELETE',
        headers: { 'mcp-session-id': sessionId, ...this.headers },
        redirect: 'manual',
        dispatcher,
        signal: AbortSignal.timeout(5_000),
      })
      await res.body?.cancel()
    } catch {
      // Best effort.
    } finally {
      await dispatcher?.destroy().catch(() => {})
    }
  }

  timeoutMsFor(message: JSONRPCMessage): number {
    if (this.timeoutOverrideMs !== undefined) return this.timeoutOverrideMs
    const method = 'method' in message ? message.method : undefined
    return method === 'initialize' || method === 'tools/list'
      ? DISCOVERY_UPSTREAM_TIMEOUT_MS
      : DEFAULT_UPSTREAM_TIMEOUT_MS
  }

  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    if (this.closed) throw new Error('transport closed')
    const isNotification = !('id' in message) || message.id === undefined
    const controller = new AbortController()
    this.inFlight.add(controller)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.timeoutMsFor(message))])
    try {
      const res = await undiciFetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...modernHeaders(message), ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}), ...headersOf(options), ...this.headers },
        body: JSON.stringify(message),
        redirect: 'manual',
        dispatcher: this.dispatcher,
        signal,
      })
      if ('method' in message && message.method === 'initialize' && res.ok) this.sessionId = res.headers.get('mcp-session-id') ?? undefined
      if (isNotification || res.status === 202) {
        await res.body?.cancel().catch(() => {})
        return
      }
      // Streamable HTTP servers (GitHub's among them) may answer with SSE: one JSON-RPC message per event.
      const sse = (res.headers.get('content-type') ?? '').includes('text/event-stream')
      if (sse && res.ok) {
        if (!(await this.deliverEvents(res, message.id))) throw new UpstreamHttpError(res.status)
        return
      }
      const text = await readResponseTextCapped(res, this.maxResponseBytes)
      const bodies = sse ? sseData(text) : [text]
      let parsed: unknown[]
      try {
        parsed = bodies.filter(Boolean).map((body) => JSON.parse(body) as unknown)
      } catch (error) {
        // Throw, never only onerror: the request would then wait out the caller's timeout for an answer that is not coming.
        throw res.status >= 300 ? new UpstreamHttpError(res.status) : error
      }
      // A JSON-RPC error body is the server's answer whatever the status; anything else on 3xx/4xx/5xx, or an empty reply, fails fast.
      // 3xx too: redirects are not followed (SSRF pinning), and a moved host (308) must fail fast, not hang.
      if ((res.status >= 300 || parsed.length === 0) && !parsed.some((m) => m && typeof m === 'object' && 'jsonrpc' in m)) {
        throw new UpstreamHttpError(res.status)
      }
      for (const m of parsed) this.onmessage?.(m as JSONRPCMessage)
    } finally {
      this.inFlight.delete(controller)
    }
  }
}

/** The `data` of each complete event in SSE text. */
export function sseData(text: string): string[] {
  return text
    .split(/\r?\n\r?\n/)
    .map((event) =>
      event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n'),
    )
    .filter(Boolean)
}

export type TunnelRpcForwarder = (
  serverId: string,
  body: Uint8Array,
) => Promise<Uint8Array>

/** Device-tunnel stdio upstream — one JSON-RPC request/response per send(). */
export class TunnelRpcTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void

  constructor(
    private readonly serverId: string,
    private readonly forward: TunnelRpcForwarder,
    private readonly maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  ) {}

  async start(): Promise<void> {}

  async close(): Promise<void> {
    this.onclose?.()
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    const isNotification = !('id' in message) || message.id === undefined
    const body = new TextEncoder().encode(JSON.stringify(message))
    try {
      const response = await this.forward(this.serverId, body)
      if (isNotification) return
      if (response.byteLength > this.maxResponseBytes) {
        throw new UpstreamResponseTooLargeError(this.maxResponseBytes)
      }
      const text = new TextDecoder().decode(response)
      if (!text) return
      this.onmessage?.(JSON.parse(text) as JSONRPCMessage)
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      this.onerror?.(err)
      // Throw, never only onerror: the pending request would wait out the SDK's 60 s timeout.
      throw err
    }
  }
}
