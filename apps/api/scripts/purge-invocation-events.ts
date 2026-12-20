#!/usr/bin/env tsx
import 'dotenv/config'
import { purgeExpiredAiUsageEvents, purgeExpiredInvocationEvents } from '../src/analytics/queries.js'

const invocation = await purgeExpiredInvocationEvents()
const aiUsage = await purgeExpiredAiUsageEvents()

let invocationTotal = 0
for (const row of invocation) {
  if (row.deletedCount > 0) {
    console.log(`[retention] invocation org=${row.organizationId} deleted=${row.deletedCount}`)
  }
  invocationTotal += row.deletedCount
}

let aiTotal = 0
for (const row of aiUsage) {
  if (row.deletedCount > 0) {
    console.log(`[retention] ai_usage org=${row.organizationId} deleted=${row.deletedCount}`)
  }
  aiTotal += row.deletedCount
}

console.log(
  `[retention] done — invocation=${invocationTotal} ai_usage=${aiTotal} across ${invocation.length} org(s)`,
)
