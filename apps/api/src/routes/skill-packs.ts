import { Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { prisma } from '../db.js'
import { audit } from '../lib/audit.js'
import { assertSyncAllowed, CommercialError } from '../lib/commercial.js'
import {
  memberActor,
  publishSkillPackVersion,
  submitSkillPackForReview,
  withAuthoring,
} from '../catalog/authoring.js'
import { listSkillPacks } from '../catalog/queries.js'
import { readSkillFile } from '../catalog/skill-manifest.js'
import {
  ensureSkillMeta,
  getSkillPackVersionDetail,
  loadPackVersionForOrg,
  resolveDependencyStatus,
  skillPackVersionDiff,
  skillPackVersionPreview,
  skillPackVersionTree,
} from '../catalog/skill-pack-versions.js'
import {
  getSkillPackArchiveBlockers,
  getSkillPackReferences,
  loadSkillPackReferenceMap,
} from '../catalog/usage.js'
import {
  readBlob,
  verifyBlobDownloadToken,
} from '../lib/blob-store.js'
import {
  catalogSkillNames,
  createDraftVersion,
  dependencyList,
  draftMetaFor,
  findOrCreatePackForSkill,
  findVersionByHash,
} from '../catalog/skill-pack-store.js'
import { requireDevice } from '../middleware/device.js'
import { clientIp, rateLimit, rateLimitByKey, rateLimitFullFor } from '../middleware/rate-limit.js'
import { requireMember, requireAnyProductRole, requireProductRole } from '../middleware/session.js'
import { GitConcurrencyLimitError } from '../skill-pack-ingest/git-clone.js'
import { GitUrlError } from '../skill-pack-ingest/git-url.js'
import { maxSkillPackBytes } from '../skill-pack-ingest/limits.js'
import {
  buildPackArchiveFromDir,
  buildPackArchiveFromZipBytes,
  ingestFromGit,
  ingestFromRegistry,
  listRepoSkills,
  planDependencyClosure,
  resolveDependencies,
  searchRegistry,
  SKILL_NAME_RE,
  withGitClone,
  GitCloneError,
} from '../skill-pack-ingest/index.js'
import {
  loadMemberSyncState,
  memberEntitledToSkillPackVersion,
} from '../sync/member-sync.js'
import { authenticateOrgEndpointMember } from './checkrail-mcp.js'

export const skillPacks = new Hono()

const packSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase alphanumeric + dashes'),
  displayName: z.string().min(1).max(255),
  description: z.string().max(2000).optional(),
})

skillPacks.use('/v1/skill-packs/*', requireMember(), requireProductRole('editor'))
skillPacks.use('/v1/skill-packs', requireMember(), requireProductRole('editor'))
// Device download and token blob GET are registered without session middleware below.

function ingestResponse(
  version: { id: string },
  meta: { warnings: string[]; skillName: string; dependencies: string[] },
) {
  return {
    skillPackVersion: version,
    warnings: meta.warnings,
    skillName: meta.skillName,
    dependencies: meta.dependencies,
  }
}

// --- Catalog ----------------------------------------------------------------

skillPacks.get('/v1/skill-packs', async (c) => {
  const ctx = c.get('member')
  return c.json(await listSkillPacks(ctx.organizationId, c.req.query('includeArchived') === '1'))
})

skillPacks.post('/v1/skill-packs', async (c) => {
  const parsed = packSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const existing = await prisma.skillPack.findUnique({
    where: {
      organizationId_slug: { organizationId: ctx.organizationId, slug: parsed.data.slug },
    },
  })
  if (existing) return c.json({ error: 'slug_taken' }, 409)

  const pack = await prisma.skillPack.create({
    data: {
      organizationId: ctx.organizationId,
      slug: parsed.data.slug,
      displayName: parsed.data.displayName,
      description: parsed.data.description,
    },
  })
  return c.json({ skillPack: pack }, 201)
})

// Overhead allowance for multipart/form-data framing around the uploaded zip file.
const UPLOAD_MULTIPART_OVERHEAD_BYTES = 1024 * 1024
const GENERIC_GIT_URL_ERROR = 'Invalid or disallowed repository URL'

const uploadOrgRateLimit: MiddlewareHandler = async (c, next) => {
  const ctx = c.get('member')
  const orgLimit = rateLimitByKey({
    windowMs: 60_000,
    max: 30,
    key: `skill-pack-upload:${ctx.organizationId}`,
  })
  if (!orgLimit.allowed) {
    return c.json({ error: 'rate_limited' }, 429, {
      'Retry-After': String(orgLimit.retryAfterSec),
    })
  }
  await next()
}

const uploadBodyLimit: MiddlewareHandler = (c, next) =>
  bodyLimit({
    maxSize: maxSkillPackBytes() + UPLOAD_MULTIPART_OVERHEAD_BYTES,
    onError: (ctx) => ctx.json({ error: 'payload_too_large' }, 413),
  })(c, next)

// --- Registry search (before :id routes) ------------------------------------

skillPacks.get(
  '/v1/skill-packs/registry/search',
  rateLimit({ windowMs: 60_000, max: 30 }),
  async (c) => {
    const ctx = c.get('member')
    const orgLimit = rateLimitByKey({
      windowMs: 60_000,
      max: 30,
      key: `skill-pack-registry-search:${ctx.organizationId}`,
    })
    if (!orgLimit.allowed) {
      return c.json({ error: 'rate_limited' }, 429, {
        'Retry-After': String(orgLimit.retryAfterSec),
      })
    }

    const q = (c.req.query('q') ?? '').trim()
    if (q.length > 200) {
      return c.json({ error: 'invalid_request', detail: 'query too long' }, 400)
    }
    try {
      const results = await searchRegistry(q)
      return c.json({ results })
    } catch (e) {
      console.error(
        '[skill-packs] registry search failed:',
        e instanceof Error ? e.message : 'unknown error',
      )
      return c.json({ error: 'registry_unavailable' }, 503)
    }
  },
)

skillPacks.get('/v1/skill-packs/:id', async (c) => {
  const ctx = c.get('member')
  const { map: referenceMap } = await loadSkillPackReferenceMap(ctx.organizationId)
  const pack = await prisma.skillPack.findFirst({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
    include: { versions: { orderBy: { version: 'desc' } } },
  })
  if (!pack) return c.json({ error: 'not_found' }, 404)
  const { count, items } = getSkillPackReferences(pack.id, referenceMap)
  const blockers = getSkillPackArchiveBlockers(pack.id, referenceMap)
  return c.json({
    skillPack: {
      ...pack,
      referenceCount: count,
      references: items,
      canArchive: !pack.archivedAt && blockers.length === 0,
      archiveBlockers: blockers,
      hasPublishedVersions: pack.versions.some((v) => v.status === 'published'),
    },
  })
})

skillPacks.patch('/v1/skill-packs/:id', async (c) => {
  const parsed = packSchema.partial().omit({ slug: true }).safeParse(
    await c.req.json().catch(() => null),
  )
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const updated = await prisma.skillPack.updateMany({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
    data: parsed.data,
  })
  if (updated.count === 0) return c.json({ error: 'not_found' }, 404)
  return c.json({ ok: true })
})

skillPacks.delete('/v1/skill-packs/:id', async (c) => {
  const ctx = c.get('member')
  const id = c.req.param('id')
  const pack = await prisma.skillPack.findFirst({
    where: { id, organizationId: ctx.organizationId },
  })
  if (!pack) return c.json({ error: 'not_found' }, 404)

  const published = await prisma.skillPackVersion.count({
    where: { skillPackId: pack.id, status: 'published' },
  })
  if (published > 0) {
    return c.json({ error: 'has_published_versions', detail: 'archive instead' }, 409)
  }
  await prisma.skillPack.delete({ where: { id: pack.id } })
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'skill_pack.delete',
    targetType: 'skill_pack',
    targetId: id,
  })
  return c.json({ ok: true })
})

skillPacks.post('/v1/skill-packs/:id/archive', async (c) => {
  const ctx = c.get('member')
  const id = c.req.param('id')
  const pack = await prisma.skillPack.findFirst({
    where: { id, organizationId: ctx.organizationId },
  })
  if (!pack) return c.json({ error: 'not_found' }, 404)
  if (pack.archivedAt) return c.json({ error: 'already_archived' }, 409)

  const { map: referenceMap } = await loadSkillPackReferenceMap(ctx.organizationId)
  const blockers = getSkillPackArchiveBlockers(id, referenceMap)
  if (blockers.length > 0) {
    return c.json({ error: 'still_in_use', blockers }, 409)
  }

  await prisma.skillPack.update({
    where: { id },
    data: { archivedAt: new Date(), archivedByMemberId: ctx.memberId },
  })
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'skill_pack.archive',
    targetType: 'skill_pack',
    targetId: id,
  })
  return c.json({ ok: true })
})

skillPacks.post('/v1/skill-packs/:id/unarchive', async (c) => {
  const ctx = c.get('member')
  const id = c.req.param('id')
  const pack = await prisma.skillPack.findFirst({
    where: { id, organizationId: ctx.organizationId },
  })
  if (!pack) return c.json({ error: 'not_found' }, 404)
  if (!pack.archivedAt) return c.json({ error: 'not_archived' }, 409)

  await prisma.skillPack.update({
    where: { id },
    data: { archivedAt: null, archivedByMemberId: null },
  })
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'skill_pack.unarchive',
    targetType: 'skill_pack',
    targetId: id,
  })
  return c.json({ ok: true })
})

// --- Ingest -----------------------------------------------------------------

skillPacks.post(
  '/v1/skill-packs/:id/versions/upload',
  rateLimit({ windowMs: 60_000, max: 30 }),
  uploadOrgRateLimit,
  uploadBodyLimit,
  async (c) => {
    const ctx = c.get('member')
    const pack = await prisma.skillPack.findFirst({
      where: { id: c.req.param('id'), organizationId: ctx.organizationId },
    })
    if (!pack) return c.json({ error: 'not_found' }, 404)

    const body = await c.req.parseBody()
    const file = body.file
    if (!file || !(file instanceof File)) {
      return c.json({ error: 'invalid_request', detail: 'multipart field "file" required' }, 400)
    }
    const maxBytes = maxSkillPackBytes()
    if (file.size > maxBytes) {
      return c.json({ error: 'payload_too_large' }, 413)
    }
    const uploadBytes = Buffer.from(await file.arrayBuffer())
    if (uploadBytes.length > maxBytes) {
      return c.json({ error: 'payload_too_large' }, 413)
    }
    let archive
    try {
      archive = await buildPackArchiveFromZipBytes(uploadBytes)
    } catch (e) {
      return c.json(
        { error: 'validation_failed', detail: e instanceof Error ? e.message : 'invalid pack' },
        422,
      )
    }

    const meta = await draftMetaFor(archive, pack, pack.slug)
    const version = await createDraftVersion(pack, archive, {
      source: 'upload',
      sourceRef: { uploadFilename: file.name || 'upload.zip' },
      skillName: meta.skillName,
      dependencies: meta.dependencies,
      createdByMemberId: ctx.memberId,
    })
    return c.json(ingestResponse(version, meta), 201)
  },
)

skillPacks.post(
  '/v1/skill-packs/:id/versions/from-git',
  rateLimit({ windowMs: 60_000, max: 15 }),
  async (c) => {
    const ctx = c.get('member')
    const orgLimit = rateLimitByKey({
      windowMs: 60_000,
      max: 15,
      key: `skill-pack-git-ingest:${ctx.organizationId}`,
    })
    if (!orgLimit.allowed) {
      return c.json({ error: 'rate_limited' }, 429, {
        'Retry-After': String(orgLimit.retryAfterSec),
      })
    }

    const parsed = z
      .object({
        repoUrl: z.string().url(),
        ref: z.string().min(1).max(256),
        /** Optional skill folder name inside a multi-skill repo (task 19). */
        skill: z.string().regex(SKILL_NAME_RE).optional(),
      })
      .safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
    }
    const pack = await prisma.skillPack.findFirst({
      where: { id: c.req.param('id'), organizationId: ctx.organizationId },
    })
    if (!pack) return c.json({ error: 'not_found' }, 404)

    let result
    try {
      result = await ingestFromGit(parsed.data.repoUrl, parsed.data.ref, {
        skillName: parsed.data.skill,
        organizationId: ctx.organizationId,
        sourceKind: 'git',
      })
    } catch (e) {
      if (e instanceof GitConcurrencyLimitError) {
        return c.json({ error: 'git_ingest_busy', detail: e.message }, 429, {
          'Retry-After': '5',
        })
      }
      if (e instanceof GitUrlError) {
        console.error('[skill-packs] disallowed git repository URL:', e.message)
        return c.json({ error: 'git_ingest_failed', detail: GENERIC_GIT_URL_ERROR }, 422)
      }
      return c.json(
        { error: 'git_ingest_failed', detail: e instanceof Error ? e.message : 'clone failed' },
        422,
      )
    }

    const meta = await draftMetaFor(
      result.archive,
      pack,
      parsed.data.skill ?? pack.slug,
      result.siblings,
    )
    const version = await createDraftVersion(pack, result.archive, {
      source: 'git',
      sourceRef: result.sourceRef,
      skillName: meta.skillName,
      dependencies: meta.dependencies,
      createdByMemberId: ctx.memberId,
    })
    return c.json(ingestResponse(version, meta), 201)
  },
)

skillPacks.post(
  '/v1/skill-packs/:id/versions/from-registry',
  rateLimit({ windowMs: 60_000, max: 15 }),
  async (c) => {
    const ctx = c.get('member')
    const orgLimit = rateLimitByKey({
      windowMs: 60_000,
      max: 15,
      key: `skill-pack-git-ingest:${ctx.organizationId}`,
    })
    if (!orgLimit.allowed) {
      return c.json({ error: 'rate_limited' }, 429, {
        'Retry-After': String(orgLimit.retryAfterSec),
      })
    }

    const parsed = z.object({ coord: z.string().min(1).max(256) }).safeParse(
      await c.req.json().catch(() => null),
    )
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
    }
    const pack = await prisma.skillPack.findFirst({
      where: { id: c.req.param('id'), organizationId: ctx.organizationId },
    })
    if (!pack) return c.json({ error: 'not_found' }, 404)

    let result
    try {
      result = await ingestFromRegistry(parsed.data.coord, { organizationId: ctx.organizationId })
    } catch (e) {
      if (e instanceof GitConcurrencyLimitError) {
        return c.json({ error: 'git_ingest_busy', detail: e.message }, 429, {
          'Retry-After': '5',
        })
      }
      if (e instanceof GitUrlError) {
        console.error('[skill-packs] disallowed registry repository URL:', e.message)
        return c.json({ error: 'git_ingest_failed', detail: GENERIC_GIT_URL_ERROR }, 422)
      }
      const msg = e instanceof Error ? e.message : 'import failed'
      const code = msg.includes('multiple skills') || msg.includes('@skill')
        ? 'registry_coord_invalid'
        : 'git_ingest_failed'
      return c.json({ error: code, detail: msg }, 422)
    }

    const meta = await draftMetaFor(result.archive, pack, result.sourceRef.skill, result.siblings)
    const version = await createDraftVersion(pack, result.archive, {
      source: 'skills_registry',
      sourceRef: result.sourceRef,
      skillName: meta.skillName,
      dependencies: meta.dependencies,
      createdByMemberId: ctx.memberId,
    })
    return c.json(ingestResponse(version, meta), 201)
  },
)

// --- Version detail / review ------------------------------------------------

skillPacks.get('/v1/skill-pack-versions/:id', requireMember(), requireAnyProductRole('editor', 'security'), async (c) => {
  const ctx = c.get('member')
  const detail = await getSkillPackVersionDetail(ctx.organizationId, c.req.param('id'))
  if (!detail) return c.json({ error: 'not_found' }, 404)
  return c.json(detail)
})

skillPacks.patch('/v1/skill-pack-versions/:id', requireMember(), requireProductRole('editor'), async (c) => {
  const parsed = z
    .object({ dependencies: z.array(z.string().regex(SKILL_NAME_RE)).max(50) })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const version = await loadPackVersionForOrg(c.req.param('id'), ctx.organizationId)
  if (!version) return c.json({ error: 'not_found' }, 404)
  if (version.status !== 'draft' && version.status !== 'rejected') {
    return c.json({ error: 'invalid_state', detail: `version is ${version.status}` }, 409)
  }
  const dependencies = [...new Set(parsed.data.dependencies)].filter(
    (d) => d !== version.skillName && d !== version.skillPack.slug,
  )
  const contributorMemberIds = [
    ...new Set([
      ...(version.createdByMemberId ? [version.createdByMemberId] : []),
      ...version.contributorMemberIds,
      ctx.memberId,
    ]),
  ]
  const updated = await prisma.skillPackVersion.update({
    where: { id: version.id },
    data: { dependencies, contributorMemberIds },
  })
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'skill_pack_version.update',
    targetType: 'skill_pack_version',
    targetId: version.id,
    metadata: { dependencies },
  })
  return c.json({
    skillPackVersion: updated,
    dependencies: await resolveDependencyStatus(ctx.organizationId, dependencies),
  })
})

interface ImportedDependency {
  name: string
  skillPackId: string
  slug: string
  skillPackVersionId: string
  version: number
  reused: boolean
  packCreated: boolean
}

/**
 * Close over the dependency graph (ADR-0016): re-clone this version's source at the
 * recorded SHA, walk SKILL.md mentions transitively, and create one SkillPack
 * (slug = skill name) + draft version per dependency the catalog lacks. Nothing is
 * published here — each draft goes through review like any other version.
 */
skillPacks.post(
  '/v1/skill-pack-versions/:id/import-dependencies',
  requireMember(),
  requireProductRole('editor'),
  rateLimit({ windowMs: 60_000, max: 15 }),
  async (c) => {
    const ctx = c.get('member')
    const orgLimit = rateLimitByKey({
      windowMs: 60_000,
      max: 15,
      key: `skill-pack-git-ingest:${ctx.organizationId}`,
    })
    if (!orgLimit.allowed) {
      return c.json({ error: 'rate_limited' }, 429, {
        'Retry-After': String(orgLimit.retryAfterSec),
      })
    }
    const version = await loadPackVersionForOrg(c.req.param('id'), ctx.organizationId)
  if (!version) return c.json({ error: 'not_found' }, 404)
  const sourceRef = version.sourceRef as { gitUrl?: string; ref?: string; sha?: string } | null
  if (!sourceRef?.gitUrl) {
    return c.json(
      {
        error: 'no_source_repo',
        detail:
          'uploaded packs have no repository to import dependencies from — upload each dependency as its own skill pack',
      },
      409,
    )
  }
  const { mentions } = await ensureSkillMeta(version)
  const storedBefore = dependencyList(version.dependencies)
  // Roots: what SKILL.md says plus what the editor declared (PATCH) — either may be missing.
  const roots = [...new Set([...mentions, ...storedBefore])]
  if (roots.length === 0) return c.json({ imported: [], unresolved: [], dependencies: [] })

  const organizationId = ctx.organizationId
  const available = await catalogSkillNames(organizationId)
  // Mentions the editor dropped while they were resolvable stay dropped (see merge below).
  const unresolvedBefore = new Set(resolveDependencies(mentions, available).unresolved)
  const gitUrl = sourceRef.gitUrl
  const ref = sourceRef.ref ?? 'main'
  let imported: ImportedDependency[]
  let unresolved: string[]
  try {
    ;({ imported, unresolved } = await withGitClone(
      gitUrl,
      sourceRef.sha ?? ref,
      async (cloneDir, _sha, deadlineAt) => {
        const repo = await listRepoSkills(cloneDir)
        const plan = planDependencyClosure(roots, repo, available)
        const known = new Set([...available, ...repo.keys()])
        const out: ImportedDependency[] = []
        for (const name of plan.toImport) {
          // The request has already answered 422 once the deadline passed: write nothing more.
          if (Date.now() >= deadlineAt) throw new GitCloneError('git import timed out')
          const skill = repo.get(name)!
          const archive = await buildPackArchiveFromDir(skill.dir)
          const pack = await findOrCreatePackForSkill(organizationId, name, skill.description)
          const base = { name, skillPackId: pack.id, slug: pack.slug, packCreated: pack.created }
          const existing = await findVersionByHash(pack.id, archive.contentHash)
          if (existing) {
            out.push({ ...base, skillPackVersionId: existing.id, version: existing.version, reused: true })
            continue
          }
          const meta = await draftMetaFor(archive, pack, name, known)
          const draft = await createDraftVersion(pack, archive, {
            source: version.source,
            sourceRef: { gitUrl, ref, sha: sourceRef.sha, skill: name, importedFor: version.id },
            skillName: meta.skillName,
            dependencies: meta.dependencies,
            createdByMemberId: ctx.memberId,
          })
          out.push({ ...base, skillPackVersionId: draft.id, version: draft.version, reused: false })
        }
        return { imported: out, unresolved: plan.unresolved }
      },
      { organizationId, sourceKind: 'git' },
    ))
  } catch (e) {
    if (e instanceof GitConcurrencyLimitError) {
      return c.json({ error: 'git_ingest_busy', detail: e.message }, 429, {
        'Retry-After': '5',
      })
    }
    if (e instanceof GitUrlError) {
      console.error('[skill-packs] disallowed dependency repository URL:', e.message)
      return c.json({ error: 'git_ingest_failed', detail: GENERIC_GIT_URL_ERROR }, 422)
    }
    const detail = e instanceof Error ? e.message : 'import failed'
    // Packs/drafts created before the failure stay (re-running reuses them by content hash).
    return c.json(
      { error: e instanceof GitCloneError ? 'git_ingest_failed' : 'dependency_import_failed', detail },
      422,
    )
  }

  // Add only what this call made resolvable: imported names and mentions that were
  // unresolved before. A mention the editor removed while it was resolvable is not re-added.
  const nowKnown = await catalogSkillNames(organizationId)
  const importedNames = new Set(imported.map((i) => i.name))
  const newlyResolved = mentions.filter(
    (m) => (importedNames.has(m) || unresolvedBefore.has(m)) && nowKnown.has(m),
  )
  const merged = [...new Set([...storedBefore, ...newlyResolved])]
  // Reviewed snapshots keep their dependency list (ADR-0016: versions are immutable once submitted).
  if (version.status === 'draft' || version.status === 'rejected') {
    const contributorMemberIds = [
      ...new Set([
        ...(version.createdByMemberId ? [version.createdByMemberId] : []),
        ...version.contributorMemberIds,
        ctx.memberId,
      ]),
    ]
    await prisma.skillPackVersion.update({
      where: { id: version.id },
      data: { dependencies: merged, contributorMemberIds },
    })
  }
  await audit({
    organizationId,
    actorMemberId: ctx.memberId,
    action: 'skill_pack_version.import_dependencies',
    targetType: 'skill_pack_version',
    targetId: version.id,
    metadata: { imported: imported.map((i) => `${i.slug}@${i.version}`), unresolved },
  })
  return c.json({
    imported,
    unresolved,
    dependencies: await resolveDependencyStatus(organizationId, merged),
  })
})

skillPacks.post('/v1/skill-pack-versions/:id/submit-review', requireMember(), requireProductRole('editor'), async (c) => {
  const result = await withAuthoring(() =>
    submitSkillPackForReview(memberActor(c.get('member')), c.req.param('id')),
  )
  if ('error' in result) return c.json(result.error, result.status)
  const { reviewRequest, plan } = result.value
  const summarize = (d: { name: string; slug: string; version: number; versionId: string; packId: string; status: string; pendingReviewId: string | null }) => ({
    name: d.name,
    slug: d.slug,
    skillPackId: d.packId,
    skillPackVersionId: d.versionId,
    version: d.version,
    status: d.status,
    pendingReviewId: d.pendingReviewId,
  })
  return c.json(
    {
      reviewRequest,
      dependencyReviews: plan.toReview.map(summarize),
      coveredDependencies: plan.covered.map(summarize),
      pendingElsewhere: plan.pendingElsewhere.map(summarize),
    },
    201,
  )
})

skillPacks.post('/v1/skill-pack-versions/:id/publish', requireMember(), requireProductRole('admin'), async (c) => {
  const result = await withAuthoring(() =>
    publishSkillPackVersion(memberActor(c.get('member')), c.req.param('id')),
  )
  if ('error' in result) return c.json(result.error, result.status)
  return c.json({ skillPackVersion: result.value })
})

skillPacks.get('/v1/skill-pack-versions/:id/tree', requireMember(), requireAnyProductRole('editor', 'security'), async (c) => {
  const ctx = c.get('member')
  const version = await loadPackVersionForOrg(c.req.param('id'), ctx.organizationId)
  if (!version) return c.json({ error: 'not_found' }, 404)
  return c.json(await skillPackVersionTree(version))
})

skillPacks.get('/v1/skill-pack-versions/:id/preview', requireMember(), requireAnyProductRole('editor', 'security'), async (c) => {
  const ctx = c.get('member')
  const version = await loadPackVersionForOrg(c.req.param('id'), ctx.organizationId)
  if (!version) return c.json({ error: 'not_found' }, 404)
  const preview = await skillPackVersionPreview(version)
  if (!preview) return c.json({ error: 'not_found', detail: 'SKILL.md missing' }, 404)
  return c.json(preview)
})

skillPacks.get('/v1/skill-pack-versions/:id/diff', requireMember(), requireAnyProductRole('editor', 'security'), async (c) => {
  const ctx = c.get('member')
  const version = await loadPackVersionForOrg(c.req.param('id'), ctx.organizationId)
  if (!version) return c.json({ error: 'not_found' }, 404)
  return c.json(await skillPackVersionDiff(version))
})

// --- Token blob download (local presigned) ------------------------------------

skillPacks.get('/v1/blobs/download', async (c) => {
  const key = c.req.query('key')
  const token = c.req.query('token')
  if (!key || !token || !verifyBlobDownloadToken(token, key)) {
    return c.json({ error: 'forbidden' }, 403)
  }
  const bytes = await readBlob(key)
  return c.body(bytes, 200, {
    'Content-Type': 'application/zip',
    'Content-Length': String(bytes.length),
    'Cache-Control': 'private, max-age=60',
  })
})

// --- Device download ----------------------------------------------------------

skillPacks.get('/v1/skill-pack-versions/:id/download', requireDevice(), async (c) => {
  const ctx = c.get('device')

  try {
    await assertSyncAllowed(prisma, ctx.organizationId)
  } catch (err) {
    if (err instanceof CommercialError) {
      return c.json({ error: err.code, detail: err.message }, err.status)
    }
    throw err
  }

  const version = await prisma.skillPackVersion.findUnique({
    where: { id: c.req.param('id') },
    include: { skillPack: { select: { id: true, slug: true, organizationId: true } } },
  })
  if (!version || version.status !== 'published') {
    return c.json({ error: 'not_found' }, 404)
  }
  if (version.skillPack.organizationId !== ctx.organizationId) {
    return c.json({ error: 'not_found' }, 404)
  }

  const syncState = await loadMemberSyncState(ctx.organizationId, ctx.memberId)
  if (
    !syncState ||
    !memberEntitledToSkillPackVersion(syncState.mergedManifest, version.skillPack, version.version)
  ) {
    return c.json({ error: 'forbidden' }, 403)
  }

  const bytes = await readBlob(version.blobKey)
  return c.body(bytes, 200, {
    'Content-Type': 'application/zip',
    'Content-Length': String(bytes.length),
    'Cache-Control': 'private, max-age=60',
  })
})

// --- One file, for the gateway's Org endpoint (ADR-0032) ------------------------

export const SKILL_FILE_MEMBER_RPM = 300
const SKILL_FILE_FAILED_AUTH_IP_RPM = 60

/**
 * The gateway fetches one file of an assigned SkillPack with the Member's own Org endpoint token.
 * Everything the Member may not read answers the same 404, so ids and paths cannot be probed.
 * ponytail: each read opens the whole archive (a servable pack unpacks to 16 MiB at most). Upgrade
 * path: a small LRU keyed by contentHash, if reads show up in measurements.
 */
skillPacks.get('/v1/skill-pack-versions/:id/file', async (c) => {
  const limited = (retryAfterSec: number) => c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retryAfterSec) })
  const failedKey = `skill-file:unauth-ip:${clientIp(c) ?? 'unknown'}`
  const fullFor = rateLimitFullFor(failedKey, SKILL_FILE_FAILED_AUTH_IP_RPM)
  if (fullFor) return limited(fullFor)
  const principal = await authenticateOrgEndpointMember(c.req.header('authorization'))
  const verdict = principal
    ? rateLimitByKey({ windowMs: 60_000, max: SKILL_FILE_MEMBER_RPM, key: `skill-file:member:${principal.memberId}` })
    : rateLimitByKey({ windowMs: 60_000, max: SKILL_FILE_FAILED_AUTH_IP_RPM, key: failedKey })
  if (!verdict.allowed) return limited(verdict.retryAfterSec)
  if (!principal) return c.json({ error: 'unauthorized' }, 401)

  const notFound = () => c.json({ error: 'not_found' }, 404)
  const { organizationId, memberId } = principal
  const [settings, version, syncState] = await Promise.all([
    prisma.organizationSettings.findUnique({ where: { organizationId }, select: { skillsOverMcpEnabled: true } }),
    prisma.skillPackVersion.findUnique({
      where: { id: c.req.param('id') },
      omit: { skillManifest: false },
      include: { skillPack: { select: { id: true, slug: true, organizationId: true } } },
    }),
    loadMemberSyncState(organizationId, memberId),
  ])
  if (
    !settings?.skillsOverMcpEnabled ||
    !version ||
    version.status !== 'published' ||
    version.skillPack.organizationId !== organizationId ||
    !syncState ||
    !memberEntitledToSkillPackVersion(syncState.mergedManifest, version.skillPack, version.version)
  ) {
    return notFound()
  }

  const file = await readSkillFile(version, c.req.query('path') ?? '')
  if (file.kind === 'not_found') return notFound()
  if (file.kind === 'digest_mismatch') {
    console.error(`[skill-packs] ${version.id}: stored archive does not match its published digests`)
    return c.json({ error: 'digest_mismatch' }, 500)
  }
  return c.body(new Uint8Array(file.bytes), 200, {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  })
})
