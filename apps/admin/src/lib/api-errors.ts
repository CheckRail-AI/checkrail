import { ApiError } from './api'

interface ApiIssue {
  /** Request bodies: a key path. Manifests: a pointer string, whose message already names the entry. */
  path?: (string | number)[] | string
  message?: string
}

const ERROR_LABELS: Record<string, string> = {
  invalid_request: 'Invalid request',
  validation_failed: 'Validation failed',
  git_ingest_failed: 'Git import failed',
  registry_resolve_failed: 'Could not resolve registry coordinate',
  registry_unavailable: 'Skills registry unavailable',
  registry_coord_invalid: 'Invalid registry coordinate',
  invalid_manifest: 'This bundle is not ready',
  audience_required: 'Nobody chosen',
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
        if (typeof issue.path === 'string') return issue.message ?? 'invalid'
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
