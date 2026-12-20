/**
 * Degraded-mode contract for AI Assist callers (ADR-0030).
 *
 * `runNouls` never throws an HTTP response. Callers MUST:
 * 1. Catch typed AI errors (`isAiError` / specific classes).
 * 2. Fall back to the manual equivalent (keyword search order, severity
 *    order) with a plain user-visible message.
 * 3. Never map AI failures to HTTP 500. Prefer 200 with `ai: null` /
 *    `degraded: true`, or 422/409 with an `ai_*` error code.
 * 4. Never retry more than once on `AiProviderError`.
 *
 * Kill switch / budget / redaction / rate limit are hard stops — do not
 * retry those.
 */
export {
  AiBudgetExceededError,
  AiDisabledError,
  AiFeatureDisabledError,
  AiProviderError,
  AiRateLimitedError,
  AiRedactionError,
  isAiError,
} from './errors.js'
