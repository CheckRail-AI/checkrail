import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, sep } from 'node:path'
import { looksLikeRawSecret, validateBundle, type StoredBundleManifest } from '@checkrail-ai/manifest-schema'
import { prisma } from '../db.js'
import { audit } from '../lib/audit.js'
import { makeConnectorResolver } from '../lib/connectors.js'
import { copyBlob, publishedBlobKey } from '../lib/blob-store.js'
import { buildPackArchiveFromDir } from '../skill-pack-ingest/index.js'
import { findPackByRef, makeSkillPackResolver } from './skill-pack-resolver.js'
import { loadDependencyLookup, planDependencyReviews } from './skill-pack-review.js'
import { skillManifestFor } from './skill-manifest.js'
import { createDraftVersion, dependencyList, draftMetaFor } from './skill-pack-store.js'
import { ensureSkillMeta, loadPackVersionForOrg } from './skill-pack-versions.js'

// Authoring writes shared by the admin REST routes and the CheckRail MCP Server.
// ADR-0014: nothing here approves, publishes for an agent, or assigns — the MCP
// server only reaches create/update draft and submit; publish is REST-only.

/** Who is writing. `agent` is set when an Agent Client acts for the member (ADR-0014). */
export interface Actor {
  organizationId: string
  memberId: string
  userId?: string
  agent?: { clientId: string; grantId: string; apiKeyId?: string }
}

export class AuthoringError extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 404 | 409 | 422 | 503,
    detail: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail)
  }
}

/** REST body for an AuthoringError: `{ error, detail, ...extra }`. */
export function authoringErrorBody(e: AuthoringError) {
  return { error: e.code, detail: e.message, ...e.extra }
}

export function memberActor(m: { organizationId: string; memberId: string; userId: string }): Actor {
  return { organizationId: m.organizationId, memberId: m.memberId, userId: m.userId }
}

/** Run an authoring call for a REST route: AuthoringError → `{ error, status }`, anything else rethrows. */
export async function withAuthoring<T>(
  fn: () => Promise<T>,
): Promise<{ value: T } | { error: ReturnType<typeof authoringErrorBody>; status: AuthoringError['status'] }> {
  try {
    return { value: await fn() }
  } catch (e) {
    if (e instanceof AuthoringError) return { error: authoringErrorBody(e), status: e.status }
    throw e
  }
}

export async function actorAudit(
  actor: Actor,
  entry: { action: string; targetType: string; targetId: string; metadata?: Record<string, unknown> },
) {
  await audit({
    organizationId: actor.organizationId,
    actorMemberId: actor.memberId,
    actorUserId: actor.userId ?? null,
    actorType: actor.agent ? 'agent' : 'member',
    ...entry,
    metadata: {
      ...entry.metadata,
      ...(actor.agent?.apiKeyId
        ? { azp: actor.agent.clientId, apiKeyId: actor.agent.apiKeyId }
        : actor.agent
          ? { azp: actor.agent.clientId, grantId: actor.agent.grantId }
          : {}),
    },
  })
}

/**
 * Draft-time validation: unpublished SkillPack refs are fine, they are reviewed
 * with the bundle; so are references to connectors not enabled yet. Publish
 * requires both published and enabled.
 */
export function validateDraftManifest(organizationId: string, manifest: unknown) {
  return validateBundle(manifest, {
    skillPackResolver: makeSkillPackResolver(organizationId),
    allowUnpublishedSkillPacks: true,
    connectorResolver: makeConnectorResolver(organizationId),
    allowUnenabledConnectors: true,
  })
}

export async function validOrThrow(organizationId: string, manifest: unknown): Promise<StoredBundleManifest> {
  const result = await validateDraftManifest(organizationId, manifest)
  if (!result.valid || !result.manifest) {
    throw new AuthoringError('invalid_manifest', 422, 'manifest failed validation', { issues: result.issues })
  }
  return result.manifest
}

// --- Bundles ------------------------------------------------------------------

export async function createBundleVersion(actor: Actor, bundleId: string, manifest: unknown) {
  const bundle = await prisma.bundle.findFirst({
    where: { id: bundleId, organizationId: actor.organizationId },
  })
  if (!bundle) throw new AuthoringError('not_found', 404, 'bundle not found')
  if (bundle.archivedAt) {
    throw new AuthoringError('bundle_archived', 409, 'restore bundle before creating versions')
  }
  const valid = await validOrThrow(actor.organizationId, manifest)
  const latest = await prisma.bundleVersion.findFirst({
    where: { bundleId: bundle.id },
    orderBy: { version: 'desc' },
  })
  const version = await prisma.bundleVersion.create({
    data: {
      organizationId: actor.organizationId,
      bundleId: bundle.id,
      version: (latest?.version ?? 0) + 1,
      manifest: valid as object,
      createdByMemberId: actor.memberId,
      contributorMemberIds: [actor.memberId],
    },
  })
  await actorAudit(actor, {
    action: 'bundle_version.create',
    targetType: 'bundle_version',
    targetId: version.id,
    metadata: { bundleId: bundle.id, version: version.version },
  })
  return { bundle, bundleVersion: version }
}

/** Agent entry point: the bundle is the manifest's metadata.name, created on first use. */
export async function createBundleDraftFromManifest(actor: Actor, manifest: unknown) {
  const valid = await validOrThrow(actor.organizationId, manifest)
  const slug = valid.metadata.name
  let bundle = await prisma.bundle.findUnique({
    where: { organizationId_slug: { organizationId: actor.organizationId, slug } },
  })
  if (!bundle) {
    bundle = await prisma.bundle.create({
      data: {
        organizationId: actor.organizationId,
        slug,
        displayName: valid.metadata.displayName ?? slug,
        description: valid.metadata.description,
        createdByMemberId: actor.memberId,
      },
    })
    await actorAudit(actor, { action: 'bundle.create', targetType: 'bundle', targetId: bundle.id, metadata: { slug } })
  }
  return createBundleVersion(actor, bundle.id, valid)
}

export async function updateBundleDraft(actor: Actor, versionId: string, manifest: unknown) {
  const version = await prisma.bundleVersion.findFirst({
    where: { id: versionId, organizationId: actor.organizationId },
  })
  if (!version) throw new AuthoringError('not_found', 404, 'bundle version not found')
  if (version.status !== 'draft' && version.status !== 'rejected') {
    throw new AuthoringError('invalid_state', 409, `version is ${version.status}`)
  }
  const valid = await validOrThrow(actor.organizationId, manifest)
  const contributorMemberIds = [
    ...new Set([version.createdByMemberId, ...version.contributorMemberIds, actor.memberId]),
  ]
  const updated = await prisma.bundleVersion.update({
    where: { id: version.id },
    data: {
      manifest: valid as object,
      contributorMemberIds,
      ...(version.status === 'rejected' ? { status: 'draft' } : {}),
    },
  })
  await actorAudit(actor, {
    action: 'bundle_version.update',
    targetType: 'bundle_version',
    targetId: version.id,
    metadata: { bundleId: version.bundleId, version: version.version },
  })
  return updated
}

/** SkillPackVersion rows referenced by a manifest's skillPackRefs (slug or id + version), org-scoped. */
async function referencedPackVersions(organizationId: string, manifest: StoredBundleManifest) {
  const loadVersion = (skillPackId: string, version: number) =>
    prisma.skillPackVersion.findUnique({
      where: { skillPackId_version: { skillPackId, version } },
      include: { skillPack: { select: { slug: true } } },
    })
  // Keyed by version id: the same version may be listed twice (per-target refs, or by id and by slug).
  const rows = new Map<string, NonNullable<Awaited<ReturnType<typeof loadVersion>>>>()
  for (const ref of manifest.spec.skillPackRefs ?? []) {
    const pack = await findPackByRef(organizationId, ref.skillPackId, { id: true })
    const version = pack ? await loadVersion(pack.id, ref.version) : null
    if (!version) {
      throw new AuthoringError('skill_pack_not_found', 409, `${ref.skillPackId}@${ref.version} not found`)
    }
    rows.set(version.id, version)
  }
  return [...rows.values()]
}

/**
 * Submit a bundle draft for security review. Unpublished SkillPack versions it
 * references become child reviews decided together with the bundle (the same
 * grouping task 19 uses for SkillPack dependencies).
 */
/** The bundle version if it is in this org and can be submitted; throws otherwise. */
export async function submittableBundleVersion(organizationId: string, versionId: string) {
  const version = await prisma.bundleVersion.findFirst({ where: { id: versionId, organizationId } })
  if (!version) throw new AuthoringError('not_found', 404, 'bundle version not found')
  if (version.status !== 'draft' && version.status !== 'rejected') {
    throw new AuthoringError('invalid_state', 409, `version is ${version.status}`)
  }
  return version
}

export async function submitBundleForReview(actor: Actor, versionId: string) {
  const version = await submittableBundleVersion(actor.organizationId, versionId)
  const manifest = await validOrThrow(actor.organizationId, version.manifest)
  const packs = await referencedPackVersions(actor.organizationId, manifest)
  const busy = packs.filter((p) => p.status === 'pending_security')
  if (busy.length > 0) {
    throw new AuthoringError(
      'skill_pack_under_review',
      409,
      `${busy.map((p) => `${p.skillPack.slug}@${p.version}`).join(', ')} is already under another review — wait for that decision`,
    )
  }
  const toReview = packs.filter((p) => p.status === 'draft' || p.status === 'rejected')

  const request = await prisma.$transaction(async (tx) => {
    const own = await tx.bundleVersion.updateMany({
      where: { id: version.id, status: { in: ['draft', 'rejected'] } },
      data: { status: 'pending_security' },
    })
    if (own.count !== 1) throw new AuthoringError('invalid_state', 409, 'version is no longer draft/rejected')
    const parent = await tx.reviewRequest.create({
      data: {
        organizationId: actor.organizationId,
        artifactType: 'bundle',
        bundleVersionId: version.id,
        submittedByMemberId: actor.memberId,
      },
    })
    for (const pack of toReview) {
      const flipped = await tx.skillPackVersion.updateMany({
        where: { id: pack.id, status: { in: ['draft', 'rejected'] } },
        data: { status: 'pending_security' },
      })
      if (flipped.count !== 1) {
        throw new AuthoringError('invalid_state', 409, `${pack.skillPack.slug}@${pack.version} changed status — retry`)
      }
      await tx.reviewRequest.create({
        data: {
          organizationId: actor.organizationId,
          artifactType: 'skill_pack',
          skillPackVersionId: pack.id,
          submittedByMemberId: actor.memberId,
          parentReviewRequestId: parent.id,
        },
      })
    }
    return parent
  })
  await actorAudit(actor, {
    action: 'bundle_version.submit_review',
    targetType: 'bundle_version',
    targetId: version.id,
    metadata: {
      reviewRequestId: request.id,
      skillPackReviews: toReview.map((p) => `${p.skillPack.slug}@${p.version}`),
    },
  })
  return { reviewRequest: request, skillPackReviews: toReview.map((p) => ({ slug: p.skillPack.slug, version: p.version })) }
}

/** Publish a SkillPack version: promote its blob and flip the status. Caller checks role. */
export async function publishSkillPackVersion(actor: Actor, versionId: string) {
  const version = await loadPackVersionForOrg(versionId, actor.organizationId)
  if (!version) throw new AuthoringError('not_found', 404, 'skill pack version not found')
  if (version.status !== 'approved') {
    throw new AuthoringError('invalid_state', 409, `version is ${version.status}`)
  }
  const publishedKey = publishedBlobKey(
    version.skillPack.organizationId,
    version.skillPack.slug,
    version.version,
    version.contentHash,
  )
  await copyBlob(version.blobKey, publishedKey)
  const published = await prisma.skillPackVersion.update({
    where: { id: version.id },
    data: {
      status: 'published',
      publishedAt: new Date(),
      blobKey: publishedKey,
      skillManifest: await skillManifestFor({ ...version, blobKey: publishedKey }),
    },
  })
  await actorAudit(actor, {
    action: 'skill_pack_version.publish',
    targetType: 'skill_pack_version',
    targetId: version.id,
    metadata: { skillPackId: version.skillPackId, version: version.version },
  })
  return published
}

/**
 * Publish an approved bundle version (REST, admin only — never an MCP tool).
 * Approved SkillPacks it references were reviewed with it and are published in
 * the same step; anything else unpublished blocks, so a Device only ever sees
 * published SkillPacks.
 */
export async function publishBundleVersion(actor: Actor, versionId: string) {
  const version = await prisma.bundleVersion.findFirst({
    where: { id: versionId, organizationId: actor.organizationId },
  })
  if (!version) throw new AuthoringError('not_found', 404, 'bundle version not found')
  if (version.status !== 'approved') {
    throw new AuthoringError('invalid_state', 409, `version is ${version.status}`)
  }
  // Validate before touching anything, so an archived pack or a broken closure never
  // leaves SkillPacks published under a bundle that then fails to publish.
  const manifest = await validOrThrow(actor.organizationId, version.manifest)
  const packs = await referencedPackVersions(actor.organizationId, manifest)
  const blocked = packs.filter((p) => p.status !== 'approved' && p.status !== 'published')
  if (blocked.length > 0) {
    throw new AuthoringError(
      'skill_pack_not_approved',
      409,
      `${blocked.map((p) => `${p.skillPack.slug}@${p.version} is ${p.status}`).join(', ')} — only approved or published SkillPacks can ship`,
    )
  }
  for (const pack of packs.filter((p) => p.status === 'approved')) {
    await publishSkillPackVersion(actor, pack.id)
  }
  const strict = await validateBundle(manifest, {
    skillPackResolver: makeSkillPackResolver(actor.organizationId),
    connectorResolver: makeConnectorResolver(actor.organizationId),
  })
  if (!strict.valid) {
    throw new AuthoringError('invalid_manifest', 409, 'manifest no longer validates', { issues: strict.issues })
  }
  const published = await prisma.bundleVersion.update({
    where: { id: version.id },
    data: { status: 'published', publishedAt: new Date() },
  })
  await actorAudit(actor, {
    action: 'bundle_version.publish',
    targetType: 'bundle_version',
    targetId: version.id,
    metadata: { bundleId: version.bundleId, version: version.version },
  })
  return published
}

// --- SkillPacks -----------------------------------------------------------------

export interface SkillFile {
  path: string
  content: string
  encoding?: 'utf8' | 'base64'
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

function safeRelative(path: string): string | null {
  const clean = normalize(path.replaceAll('\\', '/')).replace(/^\.\/+/, '')
  if (!clean || clean.startsWith('/') || clean.split(/[\\/]/).includes('..') || /^[A-Za-z]:/.test(clean)) {
    return null
  }
  return clean
}

/**
 * Create a SkillPack version from an agent-supplied file tree. Files are scanned
 * for raw credentials first: an imported skill must never smuggle a token into
 * the catalog (ADR-0003). Reports the offending paths, never the values.
 */
export async function createSkillPackVersionFromFiles(
  actor: Actor,
  input: { slug: string; displayName?: string; description?: string; files: SkillFile[]; source: 'ai_authored' | 'imported' },
) {
  if (!SLUG_RE.test(input.slug)) {
    throw new AuthoringError('invalid_request', 400, 'slug must be lowercase letters, digits and dashes')
  }
  const files = input.files.map((f) => ({
    ...f,
    rel: safeRelative(f.path),
    bytes: Buffer.from(f.content, f.encoding === 'base64' ? 'base64' : 'utf8'),
  }))
  const badPath = files.find((f) => !f.rel)
  if (badPath) throw new AuthoringError('invalid_request', 400, `unsafe path: ${badPath.path}`)
  const withSecrets = files.filter((f) => looksLikeRawSecret(f.bytes.toString('utf8')))
  if (withSecrets.length > 0) {
    throw new AuthoringError(
      'secret_detected',
      422,
      `remove credentials from ${withSecrets.map((f) => f.rel).join(', ')} — skills must not contain tokens or keys`,
      { paths: withSecrets.map((f) => f.rel) },
    )
  }

  const tmp = await mkdtemp(join(tmpdir(), 'skill-pack-files-'))
  let archive
  try {
    for (const file of files) {
      const target = join(tmp, file.rel!)
      if (!target.startsWith(tmp + sep)) throw new AuthoringError('invalid_request', 400, `unsafe path: ${file.path}`)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, file.bytes)
    }
    archive = await buildPackArchiveFromDir(tmp).catch((e: unknown) => {
      throw new AuthoringError('validation_failed', 422, e instanceof Error ? e.message : 'invalid skill tree')
    })
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }

  const existing = await prisma.skillPack.findUnique({
    where: { organizationId_slug: { organizationId: actor.organizationId, slug: input.slug } },
    select: { id: true, organizationId: true, slug: true, archivedAt: true },
  })
  if (existing?.archivedAt) throw new AuthoringError('archived', 409, `SkillPack "${input.slug}" is archived`)
  const pack =
    existing ??
    (await prisma.skillPack.create({
      data: {
        organizationId: actor.organizationId,
        slug: input.slug,
        displayName: input.displayName ?? input.slug,
        description: input.description,
      },
      select: { id: true, organizationId: true, slug: true, archivedAt: true },
    }))
  const meta = await draftMetaFor(archive, pack, pack.slug)
  const version = await createDraftVersion(pack, archive, {
    source: input.source,
    sourceRef: actor.agent ? { via: 'mcp', clientId: actor.agent.clientId } : { via: 'api' },
    skillName: meta.skillName,
    dependencies: meta.dependencies,
    createdByMemberId: actor.memberId,
  })
  await actorAudit(actor, {
    action: 'skill_pack_version.create',
    targetType: 'skill_pack_version',
    targetId: version.id,
    metadata: { skillPackId: pack.id, slug: pack.slug, version: version.version, source: input.source },
  })
  return { skillPack: pack, skillPackVersion: version, warnings: meta.warnings, dependencies: meta.dependencies }
}

/** The SkillPack version if it is in this org and can be submitted; throws otherwise. */
export async function submittableSkillPackVersion(organizationId: string, versionId: string) {
  const version = await loadPackVersionForOrg(versionId, organizationId)
  if (!version) throw new AuthoringError('not_found', 404, 'skill pack version not found')
  if (version.status !== 'draft' && version.status !== 'rejected') {
    throw new AuthoringError('invalid_state', 409, `version is ${version.status}`)
  }
  return version
}

/**
 * Submit a SkillPack version for review. Task 19 / ADR-0016: its dependency closure
 * is reviewed with it; draft/rejected dependency versions become child reviews.
 */
export async function submitSkillPackForReview(actor: Actor, versionId: string) {
  const version = await submittableSkillPackVersion(actor.organizationId, versionId)

  await ensureSkillMeta(version)
  const lookup = await loadDependencyLookup(actor.organizationId, { excludeVersionId: version.id })
  const plan = planDependencyReviews(dependencyList(version.dependencies), lookup, [
    version.skillPack.slug,
    ...(version.skillName ? [version.skillName] : []),
  ])
  if (plan.missing.length > 0) {
    throw new AuthoringError(
      'dependency_missing',
      409,
      `import ${plan.missing.map((m) => `"${m}"`).join(', ')} into the catalog before submitting — reviewers must see every skill this one invokes`,
      { missing: plan.missing },
    )
  }

  // The plan was computed outside the transaction: every status flip is guarded so a
  // concurrent submit of the same draft dependency cannot double-pend it.
  const request = await prisma.$transaction(async (tx) => {
    const parent = await tx.reviewRequest.create({
      data: {
        organizationId: actor.organizationId,
        artifactType: 'skill_pack',
        skillPackVersionId: version.id,
        submittedByMemberId: actor.memberId,
      },
    })
    const own = await tx.skillPackVersion.updateMany({
      where: { id: version.id, status: { in: ['draft', 'rejected'] } },
      data: { status: 'pending_security' },
    })
    if (own.count !== 1) throw new AuthoringError('invalid_state', 409, 'version is no longer draft/rejected')
    for (const dep of plan.toReview) {
      const flipped = await tx.skillPackVersion.updateMany({
        where: { id: dep.versionId, status: { in: ['draft', 'rejected'] } },
        data: { status: 'pending_security' },
      })
      if (flipped.count !== 1) {
        throw new AuthoringError('invalid_state', 409, `dependency ${dep.slug}@${dep.version} changed status during submit — retry`)
      }
      await tx.reviewRequest.create({
        data: {
          organizationId: actor.organizationId,
          artifactType: 'skill_pack',
          skillPackVersionId: dep.versionId,
          submittedByMemberId: actor.memberId,
          parentReviewRequestId: parent.id,
        },
      })
    }
    return parent
  })
  await actorAudit(actor, {
    action: 'skill_pack_version.submit_review',
    targetType: 'skill_pack_version',
    targetId: version.id,
    metadata: {
      reviewRequestId: request.id,
      dependencyReviews: plan.toReview.map((d) => `${d.slug}@${d.version}`),
      pendingElsewhere: plan.pendingElsewhere.map((d) => `${d.slug}@${d.version}`),
      covered: plan.covered.map((d) => `${d.slug}@${d.version}`),
    },
  })
  return { reviewRequest: request, plan }
}
