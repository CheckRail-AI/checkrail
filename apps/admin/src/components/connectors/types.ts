import { suggestSlug } from '../../lib/skill-pack-slug'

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

/**
 * The Marketplace entry a connector was added from. By URL first, so a second copy keeps its entry
 * whatever its id; else by id, for one whose URL has changed since; else by host, for a copy whose
 * entry has moved to a new URL there (mcp.vendor.com/v1 → /v2), when only one entry is on that host.
 */
export function entryOf<E extends Pick<CatalogConnector, 'slug' | 'url'>>(c: Pick<Connector, 'slug' | 'url'>, catalog: E[]): E | undefined {
  const exact = catalog.find((e) => e.url === c.url) ?? catalog.find((e) => e.slug === c.slug)
  if (exact) return exact
  // Not URL.parse: Safari 17 and older lack it.
  const host = (url: string) => (URL.canParse(url) ? new URL(url).host : undefined)
  const sameHost = catalog.filter((e) => host(e.url) !== undefined && host(e.url) === host(c.url))
  return sameHost.length === 1 ? sameHost[0] : undefined
}

/** `base` as a connector id nobody has yet: itself, else -2, -3… Ids are at most 63 characters. */
function freeId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const id = `${base.slice(0, 58)}-${n}`
    if (!taken.has(id)) return id
  }
}

/** The id suggested for a copy named `name`: "Stripe EU" → stripe-eu. `fallback` when the name has no usable characters. */
export const copyId = (name: string, fallback: string, taken: ReadonlySet<string>) => freeId(suggestSlug(name).slice(0, 63) || fallback, taken)

/** Name and id a Marketplace entry starts with: its own, or "Stripe 2" and stripe-2 when its id is taken. */
export function entryDefaults(e: Pick<CatalogConnector, 'slug' | 'name'>, taken: ReadonlySet<string>): { slug: string; name: string } {
  const slug = freeId(e.slug, taken)
  return { slug, name: slug === e.slug ? e.name : `${e.name} ${slug.slice(slug.lastIndexOf('-') + 1)}` }
}
