// TypeSafe System One (https://docs.typesafe.ai/api): typed judgments, not generated text.
// Only Noul (probability of yes) is used so far. Plain fetch; the API is one endpoint.

import { isStubProviderForced } from './index.js'

const TYPESAFE_URL = 'https://api.typesafe.ai/v1/systemone'
/** The alias moves on new releases; the ledger records the versioned id that answered. */
export const TYPESAFE_MODEL = 'jev-latest'
const TIMEOUT_MS = 20_000

export interface NoulQuestion {
  type: 'noul'
  instructions: unknown
  criteria?: { true?: unknown; false?: unknown }
}

export interface NoulResult {
  model: string
  nouls: Record<string, number>
  inputTokens: number
  outputTokens: number
}

export type TypeSafeStubHandler = (
  state: unknown,
  questions: Record<string, NoulQuestion>,
) => Record<string, number> | Promise<Record<string, number>>

const unset: TypeSafeStubHandler = () => {
  throw new Error('TypeSafe stub invoked but no stub handler configured')
}
let stubHandler = unset

/** Tests: answer every question with a noul instead of calling TypeSafe. */
export function setTypeSafeStub(handler: TypeSafeStubHandler): void {
  stubHandler = handler
}

export function resetTypeSafeStub(): void {
  stubHandler = unset
}

function httpError(message: string, isRetryable: boolean): Error {
  return Object.assign(new Error(message), { isRetryable })
}

/** Response is untrusted input: every asked id must come back as a noul in [0, 1]. */
function readNouls(body: unknown, ids: string[]): Record<string, number> {
  const answers = (body as { answers?: Record<string, { type?: unknown; noul?: unknown }> } | null)?.answers
  const nouls: Record<string, number> = {}
  for (const id of ids) {
    const a = answers?.[id]
    if (a?.type !== 'noul' || typeof a.noul !== 'number' || !(a.noul >= 0 && a.noul <= 1)) {
      throw httpError(`TypeSafe returned no valid noul for "${id}"`, false)
    }
    nouls[id] = a.noul
  }
  return nouls
}

export async function askNouls(
  apiKey: string,
  state: unknown,
  questions: Record<string, NoulQuestion>,
): Promise<NoulResult> {
  const ids = Object.keys(questions)
  if (isStubProviderForced()) {
    const stubbed = await stubHandler(state, questions)
    const answers = Object.fromEntries(Object.entries(stubbed).map(([id, noul]) => [id, { type: 'noul', noul }]))
    return { model: 'stub', nouls: readNouls({ answers }, ids), inputTokens: 0, outputTokens: 0 }
  }

  const res = await fetch(TYPESAFE_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: TYPESAFE_MODEL, state, questions }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300)
    // 429 / 529 overloaded / 5xx are worth one retry; 401 / 422 are not.
    throw httpError(`TypeSafe HTTP ${res.status}${detail ? `: ${detail}` : ''}`, res.status === 429 || res.status >= 500)
  }
  const body = (await res.json()) as { model?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown } }
  return {
    model: typeof body.model === 'string' ? body.model : TYPESAFE_MODEL,
    nouls: readNouls(body, ids),
    inputTokens: typeof body.usage?.input_tokens === 'number' ? body.usage.input_tokens : 0,
    outputTokens: typeof body.usage?.output_tokens === 'number' ? body.usage.output_tokens : 0,
  }
}
