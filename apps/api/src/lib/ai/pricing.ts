/**
 * Approximate USD per 1M tokens → costMicros for budget accounting.
 * ponytail: static table ≠ vendor invoice; refresh when TypeSafe changes prices.
 *
 * Keys match exact ids or an id prefix followed by `-` (versioned ids like `jev-2026-09`);
 * longest key wins.
 */
const PRICE_PER_1M: Record<string, { input: number; output: number }> = {
  // TypeSafe Jev: input tokens only, output is free.
  jev: { input: 0.042, output: 0 },
  stub: { input: 0, output: 0 },
}

/** Estimate only (usage display / vendor budget); unknown ids use a mid-tier price. */
const DEFAULT_PRICE = { input: 1, output: 5 }

function priceFor(model: string): { input: number; output: number } {
  const exact = PRICE_PER_1M[model]
  if (exact) return exact
  let best: string | null = null
  for (const key of Object.keys(PRICE_PER_1M)) {
    if (model.startsWith(`${key}-`) && (!best || key.length > best.length)) best = key
  }
  return best ? PRICE_PER_1M[best]! : DEFAULT_PRICE
}

export function estimateCostMicros(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const price = priceFor(model)
  const usd = (inputTokens / 1_000_000) * price.input + (outputTokens / 1_000_000) * price.output
  return Math.max(0, Math.round(usd * 1_000_000))
}
