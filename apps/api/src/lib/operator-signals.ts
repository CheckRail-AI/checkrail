/**
 * What a Platform Operator needs to know about a tenant at a glance: how far
 * setup got, and what looks stuck. Pure functions over counts the route already
 * loaded, so the rules are testable without Postgres.
 */

const DAY_MS = 86_400_000

export type OrgTab = 'overview' | 'users' | 'teams' | 'devices' | 'connectors' | 'ai-tools' | 'policies' | 'activity' | 'commercial'

export interface OrgSignals {
  now: Date
  status: string
  trialEndsAt: Date | null
  seatLimit: number
  checkrailAgent: boolean
  activeMembers: number
  pendingInvites: number
  expiredInvites: number
  activeDevices: number
  /** Active Devices that have not checked in for STALE_DEVICE_DAYS. */
  staleDevices: number
  enabledConnectors: number
  connectorsNeedingSetup: number
  connectedAiTools: number
  calls7d: number
  calls30d: number
  errorRate30d: number
  pendingReviews: number
  oldestPendingReviewAt: Date | null
  openAccessRequests: number
  unackedCatalogChanges: number
}

export const STALE_DEVICE_DAYS = 14

export interface Attention {
  severity: 'warn' | 'info'
  text: string
  tab: OrgTab
}

export interface ActivationStep {
  key: string
  label: string
  done: boolean
}

/** Setup milestones, in the order a new org normally reaches them. */
export function activationSteps(s: OrgSignals): ActivationStep[] {
  const steps: ActivationStep[] = [
    { key: 'team', label: 'Teammates joined', done: s.activeMembers > 1 },
    { key: 'connector', label: 'Connector enabled', done: s.enabledConnectors > 0 },
    { key: 'ai-tool', label: 'AI tool connected', done: s.connectedAiTools > 0 },
    { key: 'call', label: 'First MCP call', done: s.calls30d > 0 },
  ]
  if (s.checkrailAgent) steps.push({ key: 'device', label: 'Device enrolled', done: s.activeDevices > 0 })
  return steps
}

export function attentionFlags(s: OrgSignals): Attention[] {
  const flags: Attention[] = []
  const warn = (text: string, tab: OrgTab) => flags.push({ severity: 'warn', text, tab })
  const info = (text: string, tab: OrgTab) => flags.push({ severity: 'info', text, tab })

  if (s.status === 'trial' && s.trialEndsAt) {
    const days = Math.ceil((s.trialEndsAt.getTime() - s.now.getTime()) / DAY_MS)
    if (days <= 5) {
      const quiet = s.calls30d === 0 ? ' and they have made no MCP calls' : ''
      warn(days <= 0 ? `Trial has ended${quiet}` : `Trial ends in ${days} day${days === 1 ? '' : 's'}${quiet}`, 'commercial')
    }
  }
  if (s.status === 'suspended') warn('Organization is suspended', 'commercial')

  if (s.activeMembers >= s.seatLimit) warn('At the seat limit: new invitations will be refused', 'users')
  if (s.activeMembers <= 1 && s.pendingInvites > 0) {
    warn(`Only one person has joined; ${s.pendingInvites} invitation${s.pendingInvites === 1 ? ' is' : 's are'} still pending`, 'users')
  }
  if (s.expiredInvites > 0) info(`${s.expiredInvites} invitation${s.expiredInvites === 1 ? '' : 's'} expired unaccepted`, 'users')

  if (s.enabledConnectors === 0) info('No connector is enabled yet', 'connectors')
  if (s.connectorsNeedingSetup > 0) {
    info(`${s.connectorsNeedingSetup} connector${s.connectorsNeedingSetup === 1 ? '' : 's'} not finished (setup or review)`, 'connectors')
  }

  if (s.enabledConnectors > 0 && s.calls30d === 0) warn('Connectors are enabled but there are no MCP calls in 30 days', 'activity')
  else if (s.calls30d > 0 && s.calls7d === 0) warn('No MCP calls in the last 7 days', 'activity')
  if (s.calls30d >= 20 && s.errorRate30d > 0.2) {
    warn(`${Math.round(s.errorRate30d * 100)}% of MCP calls failed in the last 30 days`, 'activity')
  }

  if (s.openAccessRequests > 0) {
    warn(`${s.openAccessRequests} AI tool access request${s.openAccessRequests === 1 ? '' : 's'} waiting on an admin`, 'ai-tools')
  }
  if (s.pendingReviews > 0 && s.oldestPendingReviewAt) {
    const days = Math.floor((s.now.getTime() - s.oldestPendingReviewAt.getTime()) / DAY_MS)
    const text = `${s.pendingReviews} review${s.pendingReviews === 1 ? '' : 's'} waiting (oldest ${days}d)`
    if (days >= 2) warn(text, 'overview')
    else info(text, 'overview')
  }
  if (s.unackedCatalogChanges > 0) {
    info(`${s.unackedCatalogChanges} MCP tool change${s.unackedCatalogChanges === 1 ? '' : 's'} not acknowledged`, 'policies')
  }

  if (s.activeDevices > 0 && s.staleDevices === s.activeDevices) {
    warn(`No Device has checked in for ${STALE_DEVICE_DAYS} days`, 'devices')
  } else if (s.staleDevices > 0) {
    info(`${s.staleDevices} Device${s.staleDevices === 1 ? '' : 's'} silent for ${STALE_DEVICE_DAYS}+ days`, 'devices')
  }

  return flags.sort((a, b) => Number(b.severity === 'warn') - Number(a.severity === 'warn'))
}
