export interface DailyTrendPoint {
  date: string
  count: number
  errorRate: number
  denied?: number
}

export interface UsageSummary {
  totalInvocations: number
  errorRate: number
  /** Calls refused by tool policy (ADR-0021); not counted as errors. */
  deniedCount: number
  /** Calls to a connector whose account the Member has not linked. */
  notLinkedCount: number
  /** Sign-ins refused because the AI tool is not approved; no call happened. */
  notApprovedCount: number
  p95LatencyMs: number | null
  dailyTrend: DailyTrendPoint[]
  topTools: { mcpServerId: string; toolName: string; count: number; errorRate: number; deniedCount: number }[]
  /** Verified OAuth client per call; `client` falls back to the Client Target on older rows. */
  byClient: { client: string | null; clientName: string | null; verified: boolean; count: number; errorRate: number }[]
  window: { from: string; to: string }
}

export interface UserSummaryRow {
  memberId: string
  email: string
  name: string
  invocations: number
  uniqueTools: number
  lastActive: string | null
  errorRate: number
}

export interface ToolRow {
  mcpServerId: string
  toolName: string
  count: number
  lastUsed: string | null
  avgLatencyMs: number
  errorRate: number
  uniqueUsers: number
}

export interface UnusedMcpRow {
  mcpServerId: string
  bundles: { slug: string; version: number }[]
}

export type DatePreset = '7d' | '30d' | '90d'

export function presetQuery(preset: DatePreset): string {
  return `preset=${preset}`
}
