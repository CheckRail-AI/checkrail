import { getApiUrl } from './utils'

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public body?: unknown,
  ) {
    super(message)
  }
}

const PREFETCH_TTL_MS = 5000
const prefetched = new Map<string, { at: number; body: Promise<unknown> }>()

/** Start GETs a page is about to make. The next apiFetch of the same path takes the answer, once and within 5 s. */
export function prefetch(paths: readonly string[]) {
  for (const path of paths) {
    const known = prefetched.get(path)
    if (known && Date.now() - known.at < PREFETCH_TTL_MS) continue
    const body = request<unknown>(path, {})
    body.catch(() => undefined) // The page that takes it handles the error.
    prefetched.set(path, { at: Date.now(), body })
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (init.method && init.method !== 'GET') {
    // A write makes what was read before it old, also when a read starts while it runs.
    prefetched.clear()
    return request<T>(path, init).finally(() => prefetched.clear())
  }
  init.signal?.throwIfAborted()
  const early = prefetched.get(path)
  prefetched.delete(path)
  if (!early || Date.now() - early.at >= PREFETCH_TTL_MS) return request<T>(path, init)
  // Aborted meanwhile: say so, whether the answer came or failed.
  return early.body.finally(() => init.signal?.throwIfAborted()) as Promise<T>
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  const res = await fetch(`${getApiUrl()}${path}`, {
    ...init,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  })
  const body = await res.json().catch(() => null)
  if (!res.ok) {
    throw new ApiError(
      // HTTP/2 has no status text, and an empty message would hide the error alert.
      (typeof body?.error === 'string' && body.error) || res.statusText || `Request failed (${res.status})`,
      res.status,
      body,
    )
  }
  return body as T
}
