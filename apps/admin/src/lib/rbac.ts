export type ProductRole = 'editor' | 'security' | 'admin'

export interface BillingSummary {
  organizationId: string
  status: string
  deploymentMode: string
  planTier: string
  seatLimit: number
  checkrailAgent: boolean
  activeSeats: number
  activeDevices: number
  trialEndsAt: string | null
  graceEndsAt: string | null
  trialDaysRemaining: number
  /** Operator views only. */
  stripeSubscriptionId?: string | null
}

export type HomeSection = 'guide' | 'welcome'

export interface MeResponse {
  user: { id: string; email: string; name?: string; emailVerified?: boolean }
  organization: { id: string; name: string; slug: string } | null
  /** Every org this user is an active Member of (org switcher). Absent from older APIs. */
  organizations?: { id: string; name: string; slug: string }[]
  /** Self-serve sign-up is on: a user with no org may create one. */
  canCreateOrganization?: boolean
  member: { id: string; orgRole: string } | null
  /** What this Member hid on Home. Absent from older APIs. */
  homeHidden?: HomeSection[]
  productRoles: ProductRole[]
  /** Terms and marketing emails. Null or absent (self-hosted, older APIs): nothing to ask. */
  consent?: { termsRequired: boolean; marketing: boolean } | null
  isPlatformOperator?: boolean
  billing?: BillingSummary | null
  /** Absent from older APIs: treat as licensed so nothing disappears. */
  entitlements?: { checkrailAgent: boolean }
  /** Hosted connectors (ADR-0027): connector-host's public origin, or null when not deployed. */
  connectorHostUrl?: string | null
}

export function hasRole(roles: ProductRole[], required: ProductRole): boolean {
  return roles.includes(required) || roles.includes('admin')
}

export function canAccessRoute(pathname: string, roles: ProductRole[]): boolean {
  if (pathname.startsWith('/settings') || pathname.startsWith('/ai-tools')) return hasRole(roles, 'admin')
  if (pathname.startsWith('/review')) return hasRole(roles, 'security')
  if (pathname.startsWith('/bundles/new')) return hasRole(roles, 'editor')
  if (pathname.startsWith('/bundles')) return hasRole(roles, 'editor')
  return true
}
