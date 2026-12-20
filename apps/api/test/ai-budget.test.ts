import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-000000000000000000000000'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-0000000000000000'

const { DEFAULT_AI_BUDGET_USD, utcMonthBounds } = await import('../src/lib/ai/budget.js')
const { estimateCostMicros } = await import('../src/lib/ai/pricing.js')

describe('ai budget helpers', () => {
  it('cloud default budget is a few dollars', () => {
    assert.ok(DEFAULT_AI_BUDGET_USD > 0 && DEFAULT_AI_BUDGET_USD <= 5)
  })

  it('utc month bounds are UTC midnight', () => {
    const { from, to } = utcMonthBounds(new Date('2026-07-15T12:00:00.000Z'))
    assert.equal(from.toISOString(), '2026-07-01T00:00:00.000Z')
    assert.equal(to.toISOString(), '2026-08-01T00:00:00.000Z')
  })
})

describe('ai pricing', () => {
  it('prices versioned Jev ids by input tokens only', () => {
    assert.equal(estimateCostMicros('jev-2026-09', 1_000_000, 1_000_000), 42_000)
  })
})
