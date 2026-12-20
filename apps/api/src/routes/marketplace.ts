import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { env } from '../env.js'
import { createDraftVersion, draftMetaFor, findVersionByHash } from '../catalog/skill-pack-store.js'
import { prisma } from '../db.js'
import { CATEGORIES, CONNECTORS, ICON_SITES, SKILLS, iconPath, importedFrom, siteOf, type CatalogSkill } from '../marketplace/catalog.js'
import { requireAnyProductRole, requireMember, requireProductRole } from '../middleware/session.js'
import { rateLimitByKey } from '../middleware/rate-limit.js'
import { GitConcurrencyLimitError } from '../skill-pack-ingest/git-clone.js'
import { GitUrlError } from '../skill-pack-ingest/git-url.js'
import { buildPackArchiveFromDir, ingestFromGit } from '../skill-pack-ingest/index.js'

/**
 * Marketplace: the curated catalog, the same for every org and plan.
 * Per-org state comes from GET /v1/connectors and GET /v1/skill-packs.
 */
export const marketplace = new Hono()

for (const path of ['/v1/marketplace', '/v1/marketplace/*']) {
  marketplace.use(path, requireMember(), requireAnyProductRole('editor', 'security'))
}

/** The catalog this deployment can serve: hosted entries need connector-host (ADR-0027). */
export function deployableConnectors(connectorHostUrl: string | undefined) {
  return CONNECTORS.flatMap((c) => (!c.hosted ? [c] : connectorHostUrl ? [{ ...c, url: `${connectorHostUrl}${c.url}` }] : []))
}

const withIcon = <T extends { site?: string; docsUrl?: string }>(e: T) => {
  const site = siteOf(e)
  return { ...e, icon: site ? iconPath(site) : null }
}

marketplace.get('/v1/marketplace', (c) =>
  c.json({
    categories: CATEGORIES,
    connectors: deployableConnectors(env.connectorHostUrl).map(withIcon),
    skills: SKILLS.map(withIcon),
  }),
)

const ICON_MAX_BYTES = 256 * 1024
const ICON_TTL_MS = 24 * 60 * 60 * 1000
const ICON_MISS_TTL_MS = 60 * 60 * 1000

/**
 * A vendor's icon, fetched by the API so browsers never call vendors or Google. The vendor's
 * own apple-touch-icon (crisp at 180px), then its favicon, then Google's favicon service, which
 * only learns catalog domains, all public anyway. Only images under 256 KB are accepted.
 */
export async function fetchIcon(site: string, fetchImpl: typeof fetch = fetch): Promise<{ bytes: Uint8Array; type: string } | null> {
  // Each candidate with the sites its redirects may land on (Google's service answers from gstatic.com).
  const candidates: [string, string[]][] = [
    [`https://${site}/apple-touch-icon.png`, [site]],
    [`https://${site}/favicon.ico`, [site]],
    [`https://www.google.com/s2/favicons?domain=${encodeURIComponent(site)}&sz=128`, ['google.com', 'gstatic.com']],
  ]
  for (const [url, sites] of candidates) {
    try {
      const res = await fetchFollowing(url, sites, fetchImpl)
      if (!res) continue
      const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (!res.ok || !type.startsWith('image/') || Number(res.headers.get('content-length') ?? 0) > ICON_MAX_BYTES) {
        await res.body?.cancel()
        continue
      }
      const bytes = await readCapped(res, ICON_MAX_BYTES)
      if (bytes && bytes.byteLength > 0) return { bytes, type }
    } catch {
      // Unreachable (no egress on a self-hosted install, a timeout): try the next one.
    }
  }
  return null
}

const ICON_MAX_REDIRECTS = 3

/**
 * GET `url`, following up to three redirects by hand, each only to https on one of `sites` or a
 * subdomain of it; anything else is null. fetch's own following would go wherever the vendor points.
 */
async function fetchFollowing(url: string, sites: string[], fetchImpl: typeof fetch): Promise<Response | null> {
  for (let hop = 0; hop <= ICON_MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(5_000), headers: { accept: 'image/*' } })
    if (res.status < 300 || res.status > 399) return res
    await res.body?.cancel()
    const location = res.headers.get('location')
    if (!location || !URL.canParse(location, url)) return null
    const next = new URL(location, url)
    if (next.protocol !== 'https:' || !sites.some((s) => next.hostname === s || next.hostname.endsWith(`.${s}`))) return null
    url = next.href
  }
  return null
}

/** The body, or null as soon as it passes `max` bytes; never buffers more than that. */
async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  if (!res.body) return null
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

// ponytail: in-memory, per process; fine for ~60 domains. Restarting refetches.
const iconCache = new Map<string, { at: number; icon: { bytes: Uint8Array; type: string } | null }>()
const iconFetches = new Map<string, Promise<{ bytes: Uint8Array; type: string } | null>>()

/** The cached icon, refetched when stale; concurrent requests for one site share a single fetch. */
export async function cachedIcon(site: string, fetchImpl: typeof fetch = fetch) {
  const hit = iconCache.get(site)
  if (hit && Date.now() - hit.at <= (hit.icon ? ICON_TTL_MS : ICON_MISS_TTL_MS)) return hit.icon
  let pending = iconFetches.get(site)
  if (!pending) {
    pending = fetchIcon(site, fetchImpl)
      .then((icon) => {
        iconCache.set(site, { at: Date.now(), icon })
        return icon
      })
      .finally(() => iconFetches.delete(site))
    iconFetches.set(site, pending)
  }
  return pending
}

/** Public: an <img> carries no session, and the route serves only catalog domains. */
marketplace.get('/v1/public/marketplace-icons/:site', async (c) => {
  const site = c.req.param('site')
  if (!ICON_SITES.has(site)) return c.json({ error: 'not_found' }, 404)
  const icon = await cachedIcon(site)
  // No icon: the admin shows the monogram instead.
  if (!icon) return c.body(null, 404)
  return c.body(icon.bytes.buffer as ArrayBuffer, 200, {
    'content-type': icon.type,
    'cache-control': 'public, max-age=86400',
    'x-content-type-options': 'nosniff',
    // An SVG icon must not run script if someone opens it directly.
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  })
})

const isUniqueViolation = (e: unknown) => (e as { code?: string } | null)?.code === 'P2002'

/**
 * The org's pack for a catalog skill: the one with its slug when that pack is empty or already holds
 * a version from this skill, else a new one. An archived pack, or the org's own pack that happens to
 * share the slug, is refused rather than handed the curated content.
 */
async function packForCatalogSkill(organizationId: string, skill: CatalogSkill) {
  // Twice at most: a create that loses a race (a double-click) re-reads the winner's pack.
  for (let attempt = 0; ; attempt++) {
    const found = await prisma.skillPack.findUnique({
      where: { organizationId_slug: { organizationId, slug: skill.slug } },
      select: { id: true, organizationId: true, slug: true, archivedAt: true, versions: { select: { source: true, sourceRef: true } } },
    })
    if (found) {
      if (found.archivedAt) return { error: 'pack_archived', detail: `Skill pack "${skill.slug}" is archived. Restore it first.` } as const
      if (found.versions.length && !found.versions.some((v) => importedFrom(skill, v.source, v.sourceRef))) {
        return { error: 'slug_taken_by_other_pack', detail: `Your org already has a skill pack "${skill.slug}" that was not added from the Marketplace.` } as const
      }
      return { pack: { id: found.id, organizationId: found.organizationId, slug: found.slug } }
    }
    try {
      const pack = await prisma.skillPack.create({
        data: { organizationId, slug: skill.slug, displayName: skill.slug, description: skill.description },
        select: { id: true, organizationId: true, slug: true },
      })
      return { pack }
    } catch (e) {
      if (!isUniqueViolation(e) || attempt > 0) throw e
    }
  }
}

/**
 * Add a catalog skill: the SkillPack (slug = skill name) and a draft version from the
 * pinned commit, or CheckRail's bundled folder. Reviewed like any other version.
 * Adding the same content again returns the existing version.
 */
marketplace.post('/v1/marketplace/skills/:slug', requireProductRole('editor'), async (c) => {
  const skill = SKILLS.find((s) => s.slug === c.req.param('slug'))
  if (!skill) return c.json({ error: 'not_found' }, 404)
  const { organizationId, memberId } = c.get('member')

  if (skill.source.kind === 'git') {
    const orgLimit = rateLimitByKey({
      windowMs: 60_000,
      max: 15,
      key: `skill-pack-git-ingest:${organizationId}`,
    })
    if (!orgLimit.allowed) {
      return c.json({ error: 'rate_limited' }, 429, {
        'Retry-After': String(orgLimit.retryAfterSec),
      })
    }
  }

  // Ingest first: a failed fetch leaves no empty pack behind.
  let imported
  try {
    imported =
      skill.source.kind === 'git'
        ? await ingestFromGit(skill.source.repoUrl, skill.source.ref, {
            skillName: skill.source.skill,
            organizationId,
            sourceKind: 'marketplace',
          })
        : {
            archive: await buildPackArchiveFromDir(fileURLToPath(new URL(`../../skill-packs/${skill.slug}`, import.meta.url))),
            siblings: [],
            sourceRef: { path: skill.source.path },
          }
  } catch (e) {
    if (e instanceof GitConcurrencyLimitError) {
      return c.json({ error: 'git_ingest_busy', detail: e.message }, 429, {
        'Retry-After': '5',
      })
    }
    if (e instanceof GitUrlError) {
      console.error('[marketplace] disallowed git repository URL:', e.message)
      return c.json({ error: 'git_ingest_failed', detail: 'Invalid or disallowed repository URL' }, 422)
    }
    return c.json({ error: 'git_ingest_failed', detail: e instanceof Error ? e.message : 'import failed' }, 422)
  }

  const found = await packForCatalogSkill(organizationId, skill)
  if ('error' in found) return c.json(found, 409)
  const { pack } = found

  const existing = await findVersionByHash(pack.id, imported.archive.contentHash)
  if (existing) return c.json({ skillPackId: pack.id, skillPackVersion: existing, reused: true })

  const meta = await draftMetaFor(imported.archive, pack, skill.slug, imported.siblings)
  let version
  try {
    version = await createDraftVersion(pack, imported.archive, {
      source: skill.source.kind,
      sourceRef: imported.sourceRef,
      skillName: meta.skillName,
      dependencies: meta.dependencies,
      createdByMemberId: memberId,
    })
  } catch (e) {
    if (!isUniqueViolation(e)) throw e
    version = null // a concurrent add took the version number
  }
  // A concurrent add (a double-click) can create the same content too: keep the earliest draft only.
  // ponytail: a dropped draft's staging blob stays behind; no cleanup of staging keys exists yet.
  const earliest = await prisma.skillPackVersion.findFirst({
    where: { skillPackId: pack.id, contentHash: imported.archive.contentHash },
    orderBy: { version: 'asc' },
    select: { id: true, version: true, status: true, skillName: true, dependencies: true },
  })
  if (!earliest) throw new Error('skill pack version vanished during import')
  if (!version || version.id !== earliest.id) {
    if (version) await prisma.skillPackVersion.delete({ where: { id: version.id } })
    return c.json({ skillPackId: pack.id, skillPackVersion: earliest, reused: true })
  }
  return c.json(
    { skillPackId: pack.id, skillPackVersion: version, reused: false, warnings: meta.warnings, dependencies: meta.dependencies },
    201,
  )
})
