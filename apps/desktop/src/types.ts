export interface OrgContext {
  name: string
  slug: string
  privacyPolicyUrl: string | null
  consentVersion: string
}

export interface AgentStatus {
  orgSlug: string
  orgName: string
  userName: string | null
  userEmail: string | null
  deviceId: string
  lastSyncAt: string | null
  lastSyncOk: boolean | null
  lastError: string | null
  pollIntervalMinutes: number
  bundleCount: number
  appliedCount: number
  pendingSecrets: string[]
  accessRevoked: boolean
  agentVersion: string
  update: { version: string; state: 'notice' | 'waiting' | 'ready' | 'readyAsksAdmin' } | null
}

export type AppView =
  | { screen: 'login' }
  | { screen: 'consent'; org: OrgContext }
  | { screen: 'secrets'; keys: string[]; status: AgentStatus }
  | { screen: 'status'; status: AgentStatus }

export type DriftFlag =
  | { type: 'local_mcp_not_in_catalog'; mcpName: string }
  | { type: 'org_bundle_out_of_date'; expectedVersion: number; actualVersion: number }
  | { type: 'secret_missing'; mcpServerId: string; keyId: string }
  | { type: 'proxy_misconfigured'; mcpServerId: string }
  | {
      type: 'skill_pack_out_of_date'
      skillPackId: string
      expectedVersion: number
      actualVersion: number
    }
  | { type: 'local_skill_pack_unmanaged'; contentHash: string }

export interface BundleMcp {
  id: string
  transport: string
}

export interface BundleConfig {
  slug: string
  version: number
  mcpServers: BundleMcp[]
}

export interface SkillPackConfig {
  slug: string
  skillPackId: string | null
  version: number | null
  installStatus: string
}

export interface ConfigurationDetail {
  proxyMode: string
  bundles: BundleConfig[]
  skillPacks: SkillPackConfig[]
  drift: DriftFlag[]
  mcpCount: number
}

export interface UsageSeriesPoint {
  date: string
  count: number
}

export interface UsageToolRow {
  mcpServerId: string
  toolName: string
  invocations: number
}

export interface UsageDetail {
  totalInvocations: number
  errorRate: number
  lastActive: string | null
  topTools: UsageToolRow[]
  series: UsageSeriesPoint[]
  window: { from: string; to: string }
}

export type UsagePreset = '7d' | '30d' | '90d'

export interface SecretKeyStatus {
  key: string
  configured: boolean
}

export interface AgentSettings {
  orgName: string
  orgSlug: string
  userName: string | null
  userEmail: string | null
  deviceId: string
  agentVersion: string
  apiUrl: string
  privacyPolicyUrl: string | null
  pollIntervalMinutes: number
  proxyMode: string
  launchAtLogin: boolean
  devMode: boolean
}
