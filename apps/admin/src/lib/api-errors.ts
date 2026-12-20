import { ApiError } from './api'

interface ApiIssue {
  path?: (string | number)[]
  message?: string
}

const ERROR_LABELS: Record<string, string> = {
  invalid_request: 'Invalid request',
  validation_failed: 'Validation failed',
  git_ingest_failed: 'Git import failed',
  registry_resolve_failed: 'Could not resolve registry coordinate',
  registry_unavailable: 'Skills registry unavailable',
  registry_coord_invalid: 'Invalid registry coordinate',
  slug_taken: 'That slug is already in use',
}

/** Turn API error payloads into user-facing copy. */
export function formatApiError(err: unknown): string {
  if (!(err instanceof ApiError)) {
    return err instanceof Error ? err.message : 'Request failed'
  }

  const body = err.body as Record<string, unknown> | undefined
  if (body?.issues && Array.isArray(body.issues)) {
    return (body.issues as ApiIssue[])
      .map((issue) => {
        const field = issue.path?.length ? String(issue.path.join('.')) : 'field'
        const label = field === 'slug' ? 'Slug' : field
        return `${label}: ${issue.message ?? 'invalid'}`
      })
      .join(' · ')
  }

  const code = typeof body?.error === 'string' ? body.error : err.message
  const detail = typeof body?.detail === 'string' ? body.detail : null
  const label = ERROR_LABELS[code] ?? code.replace(/_/g, ' ')

  if (detail) return `${label} — ${detail}`
  return label
}
