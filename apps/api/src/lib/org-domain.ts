import { randomBytes } from 'node:crypto'
import { resolveTxt } from 'node:dns/promises'
import type { PrismaClient } from '../generated/client.js'
import { domainsOverlap } from './sso.js'

/**
 * An org's company domains. An org may claim and verify multiple domains; each
 * claim reserves nothing until proved with a DNS TXT record, and one org owns each
 * verified domain.
 */

export const MAX_DOMAINS_PER_ORG = 50

// ponytail: the common consumer mail domains, not an exhaustive list. A missed one only means
// the domain field is prefilled with it, and claiming it still needs DNS control.
const FREE_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'pm.me', 'gmx.de',
  'gmx.net', 'gmx.com', 'web.de', 't-online.de', 'freenet.de', 'mail.com', 'yandex.com', 'zoho.com',
])

export function isFreeMailDomain(domain: string): boolean {
  return FREE_MAIL.has(domain)
}

/**
 * Organization IDs reserved for CheckRail itself (brand, product routes, infrastructure, and
 * common business subdomains). Enforced on self-serve sign-up; Platform Operators may still
 * provision them if the business needs one.
 */
// ponytail: curated static set + brand prefix; move to config/DB only if sales starts holding custom slugs.
const RESERVED_ORG_SLUGS = new Set([
  // Brand & product
  'checkrail', 'agent-census', 'mcpe',
  // App routes, platform & infrastructure
  'admin', 'alpha', 'api', 'app', 'apps', 'assets', 'auth', 'beta', 'billing', 'blog', 'canary',
  'cdn', 'cloud', 'console', 'dashboard', 'demo', 'dev', 'developer', 'developers', 'docs',
  'documentation', 'download', 'downloads', 'edge', 'enterprise', 'files', 'ftp', 'gateway',
  'git', 'graphql', 'health', 'healthz', 'help', 'home', 'hooks', 'images', 'img', 'internal',
  'localhost', 'login', 'logout', 'mail', 'manage', 'marketplace', 'mcp', 'me', 'media',
  'metrics', 'monitor', 'monitoring', 'mx', 'new', 'ns1', 'ns2', 'oauth', 'operator', 'ops',
  'org', 'orgs', 'organization', 'organizations', 'platform', 'portal', 'pricing', 'prod',
  'production', 'proxy', 'public', 'ready', 'readyz', 'registry', 'root', 'sandbox', 'security',
  'self-hosted', 'settings', 'signin', 'signout', 'signup', 'smtp', 'ssh', 'sso', 'stage',
  'staging', 'static', 'status', 'support', 'sys', 'system', 'team', 'teams', 'telemetry',
  'test', 'testing', 'trial', 'vpn', 'webhook', 'webhooks', 'ws', 'wss', 'www',
  // Business, legal & contact
  'about', 'abuse', 'account', 'accounts', 'careers', 'company', 'compliance', 'contact',
  'feedback', 'info', 'investors', 'jobs', 'legal', 'news', 'no-reply', 'noreply', 'partner',
  'partners', 'press', 'privacy', 'sales', 'terms', 'trust',
])

export function isReservedOrgSlug(slug: string): boolean {
  const s = slug.trim().toLowerCase()
  return RESERVED_ORG_SLUGS.has(s) || s.startsWith('checkrail-')
}

export function emailDomain(email: string): string | null {
  const parts = email.trim().toLowerCase().split('@')
  return parts.length === 2 && parts[1] ? parts[1] : null
}

/** `https://www.Acme.com/x` → `acme.com`; null unless it is a domain with at least two labels. */
export function normalizeDomain(input: string): string | null {
  const host = input.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split(/[/?#:]/)[0]!.replace(/^www\./, '').replace(/\.$/, '')
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) && host.length <= 253 ? host : null
}

/** Split a comma-, semicolon-, or newline-separated domain input into trimmed items. */
export function splitDomainInput(input: string): string[] {
  return input
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** The domain and the parents a verified owner could hold: `eu.acme.com` → [`eu.acme.com`, `acme.com`]. */
export function domainAndParents(domain: string): string[] {
  const labels = domain.split('.')
  return labels.slice(0, -1).map((_, i) => labels.slice(i).join('.'))
}

/**
 * The org (other than `exceptOrgId`) that has proved this domain, or one overlapping it, by
 * DNS: a verified company domain (the domain itself, then the nearest parent, then any
 * subdomain) or a verified SSO provider. One owner across both, so sign-up and SSO routing
 * never point a domain at two orgs.
 */
export async function domainOwner(
  db: Pick<PrismaClient, 'organizationDomain' | 'organizationSettings' | 'ssoProvider'>,
  domain: string,
  exceptOrgId?: string,
): Promise<string | null> {
  const match = { OR: [{ verifiedDomain: { in: domainAndParents(domain) } }, { verifiedDomain: { endsWith: `.${domain}` } }] }
  const [domainRows, legacyRows] = await Promise.all([
    db.organizationDomain.findMany({ where: match, select: { organizationId: true, verifiedDomain: true } }),
    db.organizationSettings.findMany({ where: match, select: { organizationId: true, verifiedDomain: true } }),
  ])
  const rank = (d: string) => (d === domain ? 0 : domain.endsWith(`.${d}`) ? domain.length - d.length : 1_000 + d.length)
  const company = [...domainRows, ...legacyRows]
    .filter((r) => r.verifiedDomain && r.organizationId !== exceptOrgId)
    .sort((a, b) => rank(a.verifiedDomain!) - rank(b.verifiedDomain!))[0]
  if (company) return company.organizationId
  const sso = await db.ssoProvider.findMany({ where: { domainVerified: true }, select: { domain: true, organizationId: true } })
  return sso.find((p) => p.organizationId && p.organizationId !== exceptOrgId && domainsOverlap(p.domain, domain))?.organizationId ?? null
}

export const newDomainToken = () => randomBytes(18).toString('base64url')

/** The TXT record an admin publishes to prove the claim. */
export function domainRecord(domain: string, token: string): { host: string; value: string } {
  return { host: `_checkrail-verify.${domain}`, value: `checkrail-verify=${token}` }
}

export type ResolveTxt = (host: string) => Promise<string[][]>

let defaultResolveTxt: ResolveTxt = resolveTxt

/** Override the DNS TXT resolver in tests. Pass null to restore `node:dns/promises`. */
export function setDnsResolver(fn: ResolveTxt | null): void {
  defaultResolveTxt = fn ?? resolveTxt
}

const DNS_TIMEOUT_MS = 5_000

/** Whether DNS has the TXT record. A lookup failure or timeout counts as no. */
export async function dnsHasRecord(domain: string, token: string, resolve: ResolveTxt = defaultResolveTxt): Promise<boolean> {
  const { host, value } = domainRecord(domain, token)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const records = await Promise.race([
      resolve(host).catch(() => [] as string[][]),
      new Promise<string[][]>((r) => {
        timer = setTimeout(() => r([]), DNS_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
    return records.some((chunks) => chunks.join('').trim() === value)
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface OrgDomainView {
  id: string
  domain: string
  verified: boolean
  verifiedAt: string | null
  record: { host: string; value: string } | null
}

/**
 * List an org's claimed and verified domains, merging any legacy `organizationSettings`
 * claim (rolling deploys or direct DB updates) that isn't in `organizationDomain` yet.
 */
export async function listOrgDomains(
  db: Pick<PrismaClient, 'organizationDomain' | 'organizationSettings'>,
  organizationId: string,
): Promise<{ domains: OrgDomainView[]; autoJoin: boolean }> {
  const [rows, settings] = await Promise.all([
    db.organizationDomain.findMany({ where: { organizationId }, orderBy: [{ createdAt: 'asc' }, { domain: 'asc' }] }),
    db.organizationSettings.findUnique({
      where: { organizationId },
      select: { domain: true, domainToken: true, verifiedDomain: true, autoJoin: true },
    }),
  ])
  const domains: OrgDomainView[] = rows.map((row) => {
    const verified = Boolean(row.verifiedDomain || settings?.verifiedDomain === row.domain)
    return {
      id: row.id,
      domain: row.domain,
      verified,
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      record: verified ? null : domainRecord(row.domain, row.token),
    }
  })
  const legacyDomain = settings?.verifiedDomain ?? settings?.domain ?? null
  if (legacyDomain && !domains.some((d) => d.domain === legacyDomain)) {
    const verified = Boolean(settings?.verifiedDomain)
    domains.unshift({
      id: 'legacy',
      domain: legacyDomain,
      verified,
      verifiedAt: null,
      record: !verified && settings?.domainToken ? domainRecord(legacyDomain, settings.domainToken) : null,
    })
  }
  const hasVerified = domains.some((d) => d.verified)
  return { domains, autoJoin: Boolean(hasVerified && settings?.autoJoin) }
}

/**
 * Dual-write the org's primary domain back to `organizationSettings` for rolling-deploy
 * and rollback compatibility (docs/migrations.md), and turn off auto-join if the
 * org no longer has any verified domain.
 */
export async function syncLegacySettingsDomain(
  db: Pick<PrismaClient, 'organizationDomain' | 'organizationSettings'>,
  organizationId: string,
): Promise<void> {
  const rows = await db.organizationDomain.findMany({ where: { organizationId }, orderBy: [{ createdAt: 'asc' }, { domain: 'asc' }] })
  const primaryVerified = rows.find((r) => r.verifiedDomain)
  const primary = primaryVerified ?? rows[0] ?? null
  if (primary) {
    const data = {
      domain: primary.domain,
      domainToken: primary.token,
      verifiedDomain: primaryVerified ? primaryVerified.verifiedDomain : null,
      ...(primaryVerified ? {} : { autoJoin: false }),
    }
    await db.organizationSettings.upsert({
      where: { organizationId },
      create: { organizationId, ...data },
      update: data,
    })
  } else {
    await db.organizationSettings.updateMany({
      where: { organizationId },
      data: { domain: null, domainToken: null, verifiedDomain: null, autoJoin: false },
    })
  }
}

/** Separate from the trial; the Terms (clause 3.2) and the privacy policy state it. */
const UNVERIFIED_DOMAIN_DAYS = 30

/**
 * Release unverified claims after UNVERIFIED_DOMAIN_DAYS. The org keeps running;
 * an admin can name and verify domains again later.
 */
export async function expireUnverifiedDomains(
  db: Pick<PrismaClient, 'organizationDomain' | 'organizationSettings'>,
  now = new Date(),
): Promise<number> {
  const before = new Date(now.getTime() - UNVERIFIED_DOMAIN_DAYS * 86_400_000)
  const expiredRows = await db.organizationDomain.findMany({
    where: { verifiedDomain: null, createdAt: { lte: before } },
    select: { organizationId: true },
  })
  const deletedDomains = await db.organizationDomain.deleteMany({
    where: { verifiedDomain: null, createdAt: { lte: before } },
  })
  const affectedOrgIds = [...new Set(expiredRows.map((r) => r.organizationId))]
  for (const orgId of affectedOrgIds) {
    await syncLegacySettingsDomain(db, orgId)
  }
  const clearedLegacy = await db.organizationSettings.updateMany({
    where: {
      domain: { not: null },
      verifiedDomain: null,
      organization: { createdAt: { lte: before }, domains: { none: {} } },
    },
    data: { domain: null, domainToken: null },
  })
  return deletedDomains.count + clearedLegacy.count
}
