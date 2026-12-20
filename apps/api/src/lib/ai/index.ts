import { prisma } from '../../db.js'
import { loadEffectiveBudgetUsd } from './budget.js'
import {
  AiBudgetExceededError,
  AiDisabledError,
  AiFeatureDisabledError,
  AiProviderError,
  AiRateLimitedError,
  AiRedactionError,
} from './errors.js'
import { estimateCostMicros } from './pricing.js'
import { assertAiRateLimit } from './rate-limit.js'
import { assertAiInputSafe } from './redact.js'
import { isStubProviderForced } from './providers/index.js'
import { askNouls, type NoulQuestion } from './providers/typesafe.js'
import { env } from '../../env.js'

/**
 * AI Assist is TypeSafe Jev only (ADR-0030): typed judgments, no generated text.
 * Removed features (review_summary, …) may still appear as `feature` on old ledger rows.
 */
export type AiFeature = 'catalog_search' | 'skill_pack_risk'

export type AiUsageStatus =
  | 'ok'
  | 'disabled'
  | 'budget_exceeded'
  | 'provider_error'
  | 'redacted'
  | 'rate_limited'

async function writeUsage(row: {
  organizationId: string
  memberId: string | null
  feature: string
  promptTemplate: string
  promptVersion: string
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  costMicros: number
  status: AiUsageStatus
  durationMs: number
}): Promise<void> {
  await prisma.aiUsageEvent.create({ data: row })
}

function featureEnabled(flags: unknown, feature: AiFeature): boolean {
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) return true
  const record = flags as Record<string, unknown>
  // Opt-out model: missing/true = enabled; false = disabled
  return record[feature] !== false
}

function isTransientProviderError(err: unknown): boolean {
  if (!(err instanceof Error)) return true
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return false
  // askNouls sets isRetryable (false for 401/422 etc.)
  return (err as { isRetryable?: boolean }).isRetryable !== false
}

/**
 * Kill switch, feature flag, budget, rate limit, redaction — in that order.
 * `fail` writes the ledger row and throws.
 */
async function assertAiGates(
  orgId: string,
  memberId: string,
  feature: AiFeature,
  input: Record<string, unknown>,
  fail: (status: AiUsageStatus, err: Error) => Promise<never>,
): Promise<void> {
  const settings = await prisma.organizationSettings.findUnique({
    where: { organizationId: orgId },
  })
  if (!settings?.aiEnabled) {
    await fail('disabled', new AiDisabledError())
  }
  if (!featureEnabled(settings!.aiFeatureFlags, feature)) {
    await fail('disabled', new AiFeatureDisabledError(feature))
  }
  const budget = await loadEffectiveBudgetUsd(orgId)
  if (budget.overBudget) {
    await fail('budget_exceeded', new AiBudgetExceededError())
  }
  try {
    assertAiRateLimit(orgId, memberId)
  } catch (err) {
    if (err instanceof AiRateLimitedError) {
      await fail('rate_limited', err)
    }
    throw err
  }
  try {
    assertAiInputSafe(input)
  } catch (err) {
    if (err instanceof AiRedactionError) {
      await fail('redacted', err)
    }
    throw err
  }
}

export interface NoulRequest {
  feature: AiFeature
  /** Ledger label for the question set (there is no prompt template); bump on edits. */
  questionSet: string
  version: string
  /** The same questions are asked of each state (e.g. one per file chunk). */
  states: Record<string, unknown>[]
  questions: Record<string, NoulQuestion>
}

/** Parallel TypeSafe requests per runNouls call (the account limit is ~1,200/min). */
const NOUL_CONCURRENCY = 8

/**
 * The single inference seam (ADR-0030): TypeSafe judgments on the operator's TYPESAFE_API_KEY.
 * One gate check and one ledger row per call, however many states it fans out to.
 * Throws typed Ai*Error — callers degrade to their deterministic ordering.
 */
export async function runNouls(
  orgId: string,
  memberId: string,
  req: NoulRequest,
): Promise<{ model: string; nouls: Record<string, number>[] }> {
  const started = Date.now()
  const ledgerBase = {
    organizationId: orgId,
    memberId,
    feature: req.feature,
    promptTemplate: req.questionSet,
    promptVersion: req.version,
    provider: 'typesafe',
    model: 'none',
    inputTokens: 0,
    outputTokens: 0,
    costMicros: 0,
  }
  async function fail(status: AiUsageStatus, err: Error): Promise<never> {
    await writeUsage({ ...ledgerBase, status, durationMs: Date.now() - started })
    throw err
  }

  await assertAiGates(orgId, memberId, req.feature, { states: req.states, questions: req.questions }, fail)

  if (!isStubProviderForced()) {
    const commercial = await prisma.organizationCommercial.findUnique({ where: { organizationId: orgId } })
    // The cloud key is ours: an org that is not active does not spend it.
    if (commercial?.deploymentMode !== 'self_hosted' && (commercial?.status === 'suspended' || commercial?.status === 'churned')) {
      await fail('disabled', new AiDisabledError('AI Assist is off while the organization is not active'))
    }
    if (!env.typesafeApiKey) {
      await fail('disabled', new AiDisabledError('TypeSafe is not configured (TYPESAFE_API_KEY)'))
    }
  }

  async function askOnce(state: Record<string, unknown>) {
    let lastError: unknown
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await askNouls(env.typesafeApiKey ?? 'stub', state, req.questions)
      } catch (err) {
        lastError = err
        if (!isTransientProviderError(err)) break
      }
    }
    throw lastError
  }

  const results: Awaited<ReturnType<typeof askNouls>>[] = new Array(req.states.length)
  try {
    let next = 0
    const worker = async () => {
      while (next < req.states.length) {
        const i = next++
        results[i] = await askOnce(req.states[i]!)
      }
    }
    await Promise.all(Array.from({ length: Math.min(NOUL_CONCURRENCY, req.states.length) }, worker))
  } catch (err) {
    const message = err instanceof Error ? err.message : 'TypeSafe request failed'
    return fail('provider_error', new AiProviderError(message, { cause: err }))
  }

  const model = results[0]?.model ?? 'none'
  const inputTokens = results.reduce((n, r) => n + r.inputTokens, 0)
  const outputTokens = results.reduce((n, r) => n + r.outputTokens, 0)
  await writeUsage({
    ...ledgerBase,
    model,
    inputTokens,
    outputTokens,
    costMicros: estimateCostMicros(model, inputTokens, outputTokens),
    status: 'ok',
    durationMs: Date.now() - started,
  })
  return { model, nouls: results.map((r) => r.nouls) }
}

export {
  AiBudgetExceededError,
  AiDisabledError,
  AiFeatureDisabledError,
  AiProviderError,
  AiRateLimitedError,
  AiRedactionError,
  isAiError,
} from './errors.js'
export { DEFAULT_AI_BUDGET_USD, loadEffectiveBudgetUsd, utcMonthBounds } from './budget.js'
export { setForceStubProvider } from './providers/index.js'
export { setTypeSafeStub, resetTypeSafeStub, type NoulQuestion } from './providers/typesafe.js'
export { resetAiRateLimitBucketsForTests } from './rate-limit.js'
export { assertAiInputSafe } from './redact.js'
