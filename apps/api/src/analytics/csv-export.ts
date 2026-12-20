import { csvRow } from '@checkrail-ai/inventory-schema'
import type { ToolRow, UserSummaryRow } from './types.js'

export function usageByUserRow(u: UserSummaryRow): string {
  return csvRow([
    u.memberId,
    u.email,
    u.name,
    String(u.invocations),
    String(u.uniqueTools),
    u.lastActive ?? '',
    String(u.errorRate),
  ])
}

export function usageByToolRow(t: ToolRow & { uniqueUsers: number }): string {
  return csvRow([
    t.mcpServerId,
    t.toolName,
    String(t.count),
    String(t.uniqueUsers),
    t.lastUsed ?? '',
    String(t.avgLatencyMs),
    String(t.errorRate),
  ])
}
