import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { validateBundle, type BundleManifest } from '@checkrail-ai/manifest-schema'
import { prisma } from '../db.js'
import { env } from '../env.js'
import { audit } from '../lib/audit.js'
import { CONTROL_PLANE_MCP_PATH, CHECKRAIL_MCP_SERVER_ID } from '../lib/mcp-oauth.js'
import { buildPackArchiveFromDir } from '../skill-pack-ingest/index.js'
import { makeSkillPackResolver } from './skill-pack-resolver.js'
import { createDraftVersion, draftMetaFor } from './skill-pack-store.js'

export const CHECKRAIL_ADMINS_TEAM = 'CheckRail Admins'
export const CHECKRAIL_ADMINS_BUNDLE = 'checkrail-admins'
export const AUTHORING_SKILL = 'authoring-checkrail-bundles'
const SEED_ACTION = 'org.seed.checkrail_admins'
// Audit history keeps the marker written before the rename; it still counts as seeded.
const LEGACY_SEED_ACTION = 'org.seed.semantik_admins'
const SKILL_DIR = fileURLToPath(new URL(`../../skill-packs/${AUTHORING_SKILL}`, import.meta.url))

export function checkrailAdminsManifest(skillVersion: number | null): BundleManifest {
  return {
    apiVersion: 'checkrail/v1',
    kind: 'Bundle',
    metadata: {
      name: CHECKRAIL_ADMINS_BUNDLE,
      displayName: 'CheckRail Admins',
      description:
        'The CheckRail MCP Server and its authoring skill, for the people who run CheckRail: draft bundles and review from your own AI tool.',
    },
    spec: {
      clientTargets: ['cursor', 'claude-code', 'vscode', 'antigravity'],
      mcpServers: [
        {
          id: CHECKRAIL_MCP_SERVER_ID,
          displayName: 'CheckRail',
          transport: 'http',
          // ponytail: the URL is fixed at seed time. A self-hosted install that moves
          // domains keeps the old URL here; the fix is a new bundle version.
          url: `${env.betterAuthUrl}${CONTROL_PLANE_MCP_PATH}`,
          auth: { type: 'oauth' },
          // The admin plane never rides the employee data path (ADR-0014).
          proxy: false,
        },
      ],
      skillPackRefs: skillVersion ? [{ skillPackId: AUTHORING_SKILL, version: skillVersion }] : [],
    },
  } as BundleManifest
}

/**
 * Give an org its first MCP server: a "CheckRail Admins" team with the founding
 * admin, and an approved-but-unpublished bundle holding the CheckRail MCP Server
 * and the authoring skill. Publishing + assigning it is the admin's own first
 * onboarding step — nothing reaches a laptop without a human click.
 *
 * Idempotent: the audit marker means it runs once per org, so a bundle the admin
 * deliberately deleted is never recreated. Concurrent callers (the onboarding page
 * polls) are serialised by an advisory lock on the org.
 *
 * It never adopts what someone else made: an existing `checkrail-admins` bundle stops
 * the seed, and an `authoring-checkrail-bundles` pack it did not create is left out of
 * the pre-approved bundle — a pre-approved bundle must only ship first-party content.
 */
export async function seedCheckRailAdmins(organizationId: string, founderMemberId: string): Promise<boolean> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`seed:${organizationId}`}))`
      return seedUnderLock(organizationId, founderMemberId)
    },
    { timeout: 30_000 },
  )
}

/** The seeded CheckRail Admins bundle version (the seed marker's target), if this org was seeded. */
export async function seededAdminsVersionId(organizationId: string): Promise<string | null> {
  const marker = await prisma.auditLog.findFirst({
    where: { organizationId, action: { in: [SEED_ACTION, LEGACY_SEED_ACTION] } },
    select: { targetId: true },
  })
  return marker?.targetId ?? null
}

async function seedUnderLock(organizationId: string, founderMemberId: string): Promise<boolean> {
  if (await seededAdminsVersionId(organizationId)) return false
  const founder = await prisma.member.findFirst({ where: { id: founderMemberId, organizationId } })
  if (!founder) return false
  if (
    await prisma.bundle.findUnique({
      where: { organizationId_slug: { organizationId, slug: CHECKRAIL_ADMINS_BUNDLE } },
      select: { id: true },
    })
  ) {
    console.warn(`[seed] ${organizationId} already has a "${CHECKRAIL_ADMINS_BUNDLE}" bundle it did not seed — skipping`)
    return false
  }

  const team =
    (await prisma.team.findFirst({ where: { organizationId, name: CHECKRAIL_ADMINS_TEAM } })) ??
    (await prisma.team.create({
      data: { id: randomUUID(), name: CHECKRAIL_ADMINS_TEAM, organizationId, createdAt: new Date() },
    }))
  if (!(await prisma.teamMember.findFirst({ where: { teamId: team.id, userId: founder.userId } }))) {
    await prisma.teamMember.create({
      data: { id: randomUUID(), teamId: team.id, userId: founder.userId, createdAt: new Date() },
    })
  }

  const skillVersion = await seedAuthoringSkill(organizationId)
  const manifest = checkrailAdminsManifest(skillVersion)
  const check = await validateBundle(manifest, {
    skillPackResolver: makeSkillPackResolver(organizationId),
    allowUnpublishedSkillPacks: true,
  })
  if (!check.valid) throw new Error(`seeded manifest invalid: ${JSON.stringify(check.issues)}`)

  const bundle = await prisma.bundle.create({
    data: {
      organizationId,
      slug: CHECKRAIL_ADMINS_BUNDLE,
      displayName: manifest.metadata.displayName!,
      description: manifest.metadata.description,
      audience: { allMembers: false, teamIds: [team.id] },
      createdByMemberId: founder.id,
    },
  })
  const version = await prisma.bundleVersion.create({
    data: {
      organizationId,
      bundleId: bundle.id,
      version: 1,
      manifest: check.manifest as object,
      // First-party and pre-approved: publishing it is the admin's first step.
      status: 'approved',
      createdByMemberId: founder.id,
    },
  })

  await audit({
    organizationId,
    actorType: 'system',
    action: SEED_ACTION,
    targetType: 'bundle_version',
    targetId: version.id,
    metadata: { teamId: team.id, bundleId: bundle.id, skillVersion },
  })
  return true
}

/**
 * The first-party authoring skill, approved. Returns its version, or null when the
 * org already has a pack with that slug that CheckRail did not create.
 */
async function seedAuthoringSkill(organizationId: string): Promise<number | null> {
  const existing = await prisma.skillPack.findUnique({
    where: { organizationId_slug: { organizationId, slug: AUTHORING_SKILL } },
    select: { id: true, versions: { where: { source: 'first_party' }, select: { version: true }, take: 1 } },
  })
  if (existing) {
    if (existing.versions[0]) return existing.versions[0].version
    console.warn(`[seed] ${organizationId} has a non-first-party "${AUTHORING_SKILL}" pack — seeding without it`)
    return null
  }
  const pack = await prisma.skillPack.create({
    data: {
      organizationId,
      slug: AUTHORING_SKILL,
      displayName: 'Authoring CheckRail bundles',
      description: 'Teaches your AI tool the checkrail/v1 manifest and the review workflow.',
    },
    select: { id: true, organizationId: true, slug: true },
  })
  const archive = await buildPackArchiveFromDir(SKILL_DIR)
  const meta = await draftMetaFor(archive, pack, pack.slug)
  const version = await createDraftVersion(pack, archive, {
    source: 'first_party',
    sourceRef: { path: `apps/api/skill-packs/${AUTHORING_SKILL}` },
    skillName: meta.skillName,
    dependencies: meta.dependencies,
  })
  await prisma.skillPackVersion.update({ where: { id: version.id }, data: { status: 'approved' } })
  return version.version
}

/** Seeding must never block org creation or a page load. */
export function seedCheckRailAdminsSafely(organizationId: string, founderMemberId: string): Promise<void> {
  return seedCheckRailAdmins(organizationId, founderMemberId).then(
    () => undefined,
    (error) => console.error(`[seed] CheckRail Admins for ${organizationId} failed:`, error),
  )
}
