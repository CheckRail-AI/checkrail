/** Connector shapes as `/v1/connectors` returns them. */
export type ConnectorStatus = 'draft' | 'needs_sign_in_setup' | 'in_review' | 'enabled' | 'disabled'

export interface Connector {
  id: string
  slug: string
  name: string
  description: string | null
  url: string
  /** The Marketplace entry's icon (by host or slug); null for the org's own servers. */
  icon?: string | null
  transport: 'http' | 'sse'
  auth:
    | { type: 'none' }
    | { type: 'oauth'; scopes: string[] }
    | { type: 'client_credentials'; scopes: string[] }
    | { type: 'static_headers'; headerNames: string[] }
  status: ConnectorStatus
  signIn: { configured: boolean; source: 'admin' | 'dcr' | 'cimd' | 'headers' | null } | null
  createdBy: { actorType: 'member' | 'agent' | 'system'; memberId: string | null; oauthClientId: string | null }
  enabledAt: string | null
  createdAt: string
  access?: { allMembers: boolean; teamIds: string[] }
  linkedAccounts?: number
  /** List views only: the rules in one phrase and the week's calls. */
  policy?: string
  calls7d?: number
  /** List views only: tool changes waiting for a decision (0 without the security role). */
  toolChanges?: number
}

export interface DeviceOnlyServer {
  slug: string
  name: string
  transport: string
  reason: 'runs_locally' | 'laptop_credentials' | 'direct'
  bundles: string[]
  policy: string
  calls7d: number
  devices: number
  toolChanges: number
}

/** A Marketplace catalog entry as `/v1/marketplace` returns it. */
export interface CatalogConnector {
  slug: string
  name: string
  publisher: string
  category: string
  description: string
  url: string
  transport: 'http' | 'sse'
  signIn: 'dcr' | 'org_app' | 'headers' | 'none'
  scopes: string
  status: 'ga' | 'preview'
  docsUrl: string
  verifiedAt: string
  /** A shared credential (`static_headers`): which form the credential step opens on, and its labels. */
  credential?: SharedCredential
  /** Served by CheckRail's connector-host (ADR-0027); the API lists it only when connector-host is configured. */
  hosted?: boolean
  /** Known but not addable yet; the text says why (shown greyed out in the Marketplace). */
  unavailable?: string
  /** More categories it also shows under. */
  alsoIn?: string[]
  /** The API path of the vendor's icon, or null. */
  icon?: string | null
}

/** A Marketplace skill as `/v1/marketplace` returns it. */
export interface CatalogSkill {
  slug: string
  publisher: string
  category: string
  description: string
  source: { kind: 'git'; repoUrl: string; ref: string; skill: string } | { kind: 'first_party'; path: string }
  license: string
  uses: string[]
  /** The API path of the publisher's icon, or null (CheckRail's own skills). */
  icon?: string | null
}

/** How a catalog entry's shared credential is entered: HTTP Basic, a Bearer token, or a named header. */
export type SharedCredential =
  | { scheme: 'basic'; labels: readonly [string, string] }
  | { scheme: 'bearer'; label: string }
  | { scheme: 'other'; header: string; label: string }

export const SIGN_IN: Record<CatalogConnector['signIn'], { label: string; cls: string }> = {
  dcr: { label: 'One-click sign-in', cls: 'badge b-allow' },
  org_app: { label: 'Org OAuth app', cls: 'badge b-key' },
  headers: { label: 'Shared API key', cls: 'badge b-key' },
  none: { label: 'No sign-in', cls: 'badge' },
}

export const STATUS_LABEL: Record<ConnectorStatus, string> = {
  draft: 'Draft',
  needs_sign_in_setup: 'Needs sign-in setup',
  in_review: 'In review',
  enabled: 'Enabled',
  disabled: 'Disabled',
}

export const DEVICE_ONLY_REASON: Record<DeviceOnlyServer['reason'], string> = {
  runs_locally: 'runs on the laptop (stdio)',
  laptop_credentials: 'uses credentials kept on the laptop',
  direct: 'connects directly, outside the proxy',
}

/** A tool as "Test with your account" lists it or the catalog stores it. */
export interface CatalogTool {
  name: string
  description?: string | null
  readOnlyHint: boolean | null
  destructiveHint: boolean | null
  unannotated: boolean
  /** Denied until a rule allows it by name (Gmail's sending tools). */
  offByDefault?: boolean
}

export interface TeamRef {
  id: string
  name: string
  memberCount?: number
}

/** Two letters for a logo tile: "GitHub" → GH, "Postgres (internal)" → PI. */
export function monogram(name: string) {
  const words = name.replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean)
  if (words.length >= 2) return (words[0]![0]! + words[1]![0]!).toUpperCase()
  const w = words[0] ?? '?'
  const caps = w.replace(/[^A-Z]/g, '')
  return (caps.length >= 2 ? caps.slice(0, 2) : w.slice(0, 2)).toUpperCase()
}

export function hostOf(url: string) {
  try {
    const u = new URL(url)
    return u.host + (u.pathname === '/' ? '' : u.pathname.replace(/\/$/, ''))
  } catch {
    return url
  }
}
