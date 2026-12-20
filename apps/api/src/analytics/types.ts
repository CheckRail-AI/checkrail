export interface AnalyticsWindow {
  from: Date
  to: Date
  retentionDays: number
}

export interface DailyTrendPoint {
  date: string
  count: number
  errorRate: number
  /** Refused by tool policy that day; only the org summary fills it. */
  denied?: number
}

export interface ToolRow {
  mcpServerId: string
  toolName: string
  count: number
  lastUsed: string | null
  avgLatencyMs: number
  errorRate: number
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

export interface TeamSummaryRow {
  teamId: string
  teamName: string
  invocations: number
  uniqueUsers: number
  errorRate: number
}

export interface UnusedMcpRow {
  mcpServerId: string
  bundles: { slug: string; version: number }[]
}

export interface ToolUserRow {
  memberId: string
  email: string
  name: string
  invocations: number
  lastUsed: string | null
}

export interface AnalyticsFilters {
  mcpServerId?: string
  toolName?: string
  /** Verified OAuth client id, or the Client Target on rows recorded before the client was. */
  client?: string
}
