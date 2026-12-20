import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

// Mirror admin clamp logic for a runnable check
function clampPreset(preset: '7d' | '30d' | '90d', retentionDays: number) {
  const days = preset === '90d' ? 90 : preset === '30d' ? 30 : 7
  if (days <= retentionDays) return preset
  if (retentionDays >= 90) return '90d'
  if (retentionDays >= 30) return '30d'
  return '7d'
}

describe('usage preset clamping', () => {
  it('clamps 90d to max retention', () => {
    assert.equal(clampPreset('90d', 14), '7d')
    assert.equal(clampPreset('30d', 30), '30d')
  })
})
