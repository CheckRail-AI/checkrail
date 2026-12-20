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

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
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
