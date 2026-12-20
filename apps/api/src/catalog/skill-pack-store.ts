import { randomUUID } from 'node:crypto'
import { prisma } from '../db.js'
import { stagingBlobKey, writeBlob } from '../lib/blob-store.js'
import type { PackArchive } from '../skill-pack-ingest/archive.js'
import { SKILL_MD } from '../skill-pack-ingest/limits.js'
import {
  parseSkillMeta,
  resolveDependencies,
  skillMetaWarnings,
  type SkillMeta,
} from '../skill-pack-ingest/skill-meta.js'
import { dependencyList } from './skill-pack-resolver.js'

export interface PackRef {
  id: string
  organizationId: string
  slug: string
}

/** Slugs + skill names every version in the org catalog provides (archived packs excluded). */
export async function catalogSkillNames(organizationId: string): Promise<Set<string>> {
  const packs = await prisma.skillPack.findMany({
    where: { organizationId, archivedAt: null },
    select: { slug: true, versions: { select: { skillName: true } } },
  })
  const names = new Set<string>()
  for (const p of packs) {
    names.add(p.slug)
    for (const v of p.versions) if (v.skillName) names.add(v.skillName)
  }
  return names
}

async function nextPackVersion(skillPackId: string): Promise<number> {
  const latest = await prisma.skillPackVersion.findFirst({
    where: { skillPackId },
    orderBy: { version: 'desc' },
    select: { version: true },
  })
  return (latest?.version ?? 0) + 1
}

export interface DraftMeta {
  skillName: string
  dependencies: string[]
  warnings: string[]
}

/**
 * Derive skillName + stored dependencies for an archive. `known` is the set of skill
 * names the import source provides (sibling skills); the org catalog is always added.
 */
export async function draftMetaFor(
  archive: PackArchive,
  pack: PackRef,
  fallbackName: string,
  known: Iterable<string> = [],
): Promise<DraftMeta & { meta: SkillMeta }> {
  const meta = parseSkillMeta(archive.skillMd, fallbackName)
  const catalog = await catalogSkillNames(pack.organizationId)
  for (const k of known) catalog.add(k)
  // A pack never depends on itself: drop mentions of its own slug (skillName is dropped upstream).
  const { dependencies, unresolved } = resolveDependencies(
    meta.mentions.filter((m) => m !== pack.slug),
    catalog,
  )
  const warnings = skillMetaWarnings(meta, pack.slug, unresolved)
  if (archive.hasScriptsExecutable) warnings.unshift('scripts/ contains executables')
  return { meta, skillName: meta.skillName, dependencies, warnings }
}

/** Write the archive to staging and create a draft SkillPackVersion row. */
export async function createDraftVersion(
  pack: PackRef,
  archive: PackArchive,
  data: {
    source: string
    sourceRef: object
    skillName: string
    dependencies: string[]
    createdByMemberId?: string
  },
) {
  // Id chosen here so the archive is written once, straight to its staging key.
  const id = randomUUID()
  const blobKey = stagingBlobKey(pack.organizationId, id, archive.contentHash)
  await writeBlob(blobKey, archive.bytes)
  const versionNum = await nextPackVersion(pack.id)
  return prisma.skillPackVersion.create({
    data: {
      id,
      skillPackId: pack.id,
      version: versionNum,
      source: data.source,
      sourceRef: data.sourceRef,
      contentHash: archive.contentHash,
      blobKey,
      byteSize: archive.byteSize,
      fileCount: archive.fileCount,
      entrypoint: SKILL_MD,
      skillName: data.skillName,
      dependencies: data.dependencies,
      status: 'draft',
      createdByMemberId: data.createdByMemberId ?? null,
      contributorMemberIds: data.createdByMemberId ? [data.createdByMemberId] : [],
    },
  })
}

/** Catalog entry for a skill name (slug = skill name), created on first import. */
export async function findOrCreatePackForSkill(
  organizationId: string,
  skillName: string,
  description?: string,
): Promise<PackRef & { created: boolean }> {
  const existing = await prisma.skillPack.findUnique({
    where: { organizationId_slug: { organizationId, slug: skillName } },
    select: { id: true, organizationId: true, slug: true, archivedAt: true },
  })
  if (existing) {
    if (existing.archivedAt) throw new Error(`skill pack "${skillName}" is archived — restore it first`)
    return { ...existing, created: false }
  }
  const pack = await prisma.skillPack.create({
    data: { organizationId, slug: skillName, displayName: skillName, description },
    select: { id: true, organizationId: true, slug: true },
  })
  return { ...pack, created: true }
}

/** Latest existing version of a pack with this exact content hash, if any (dedupe re-imports). */
export async function findVersionByHash(skillPackId: string, contentHash: string) {
  return prisma.skillPackVersion.findFirst({
    where: { skillPackId, contentHash },
    orderBy: { version: 'desc' },
    select: { id: true, version: true, status: true, skillName: true, dependencies: true },
  })
}

export { dependencyList }
