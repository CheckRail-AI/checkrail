import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { usageByToolRow, usageByUserRow } from '../src/analytics/csv-export.js'

describe('analytics csv export', () => {
  it('neutralizes formula injection in by-tool rows', () => {
    const row = usageByToolRow({
      mcpServerId: 'github',
      toolName: "=cmd|'/c calc'!A0",
      count: 1,
      lastUsed: null,
      avgLatencyMs: 100,
      errorRate: 0,
      uniqueUsers: 1,
    })
    assert.match(row, /'=cmd/)
  })

  it('neutralizes formula injection in by-user rows', () => {
    const row = usageByUserRow({
      memberId: 'mem_1',
      email: '+HYPERLINK("evil")@test.com',
      name: '@SUM(A1)',
      invocations: 5,
      uniqueTools: 2,
      lastActive: null,
      errorRate: 0.1,
    })
    assert.match(row, /'\+HYPERLINK/)
    assert.match(row, /'@SUM/)
  })
})
