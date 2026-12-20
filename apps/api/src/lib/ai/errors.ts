export class AiDisabledError extends Error {
  readonly code = 'ai_disabled' as const
  constructor(message = 'AI Assist is disabled for this organization') {
    super(message)
    this.name = 'AiDisabledError'
  }
}

export class AiBudgetExceededError extends Error {
  readonly code = 'ai_budget_exceeded' as const
  constructor(message = 'AI Assist monthly budget exceeded') {
    super(message)
    this.name = 'AiBudgetExceededError'
  }
}

export class AiRateLimitedError extends Error {
  readonly code = 'ai_rate_limited' as const
  readonly retryAfterSec: number
  constructor(retryAfterSec: number, message = 'AI Assist rate limit exceeded') {
    super(message)
    this.name = 'AiRateLimitedError'
    this.retryAfterSec = retryAfterSec
  }
}

export class AiRedactionError extends Error {
  readonly code = 'ai_redaction' as const
  readonly path: string
  constructor(path: string, message?: string) {
    super(message ?? `AI request rejected: secret or keychain material at ${path}`)
    this.name = 'AiRedactionError'
    this.path = path
  }
}

export class AiProviderError extends Error {
  readonly code = 'ai_provider_error' as const
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'AiProviderError'
  }
}

export class AiFeatureDisabledError extends Error {
  readonly code = 'ai_feature_disabled' as const
  constructor(feature: string) {
    super(`AI Assist feature "${feature}" is disabled for this organization`)
    this.name = 'AiFeatureDisabledError'
  }
}

export type AiError =
  | AiDisabledError
  | AiBudgetExceededError
  | AiRateLimitedError
  | AiRedactionError
  | AiProviderError
  | AiFeatureDisabledError

export function isAiError(err: unknown): err is AiError {
  return (
    err instanceof AiDisabledError ||
    err instanceof AiBudgetExceededError ||
    err instanceof AiRateLimitedError ||
    err instanceof AiRedactionError ||
    err instanceof AiProviderError ||
    err instanceof AiFeatureDisabledError
  )
}
