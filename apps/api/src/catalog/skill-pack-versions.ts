import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prisma } from '../db.js'
import { readBlob } from '../lib/blob-store.js'
import {
  diffTrees,
  listZipEntries,
  parseSkillMeta,
  PREVIEW_MAX_BYTES,
  readZipTextEntries,
  resolveDependencies,
  safeUnzipToDirectory,
  SKILL_MD,
} from '../skill-pack-ingest/index.js'
import { skillUnavailableReason } from './skill-manifest.js'
import { catalogSkillNames, dependencyList } from './skill-pack-store.js'

// SkillPack version reads shared by the admin REST routes and the CheckRail MCP Server.

export async function loadPackVersionForOrg(versionId: string, organizationId: string) {
  const version = await prisma.skillPackVersion.findUnique({
    where: { id: versionId },
    include: { skillPack: true },
  })
  if (!version || version.skillPack.organizationId !== organizationId) return null
  return version
}

export type PackVersionRow = NonNullable<Awaited<ReturnType<typeof loadPackVersionForOrg>>>

/** Root SKILL.md text from the stored archive (pure-JS zip read, capped). */
async function loadSkillMd(version: PackVersionRow): Promise<string> {
  const bytes = await readBlob(version.blobKey)
  const texts = await readZipTextEntries(bytes, [SKILL_MD], 256 * 1024)
  return texts.get(SKILL_MD) ?? ''
}

/**
 * Legacy rows (pre task 19) have skillName = null: derive skillName + dependencies from
 * the archive once and persist. Returns the SKILL.md mentions either way.
 */
export async function ensureSkillMeta(version: PackVersionRow): Promise<{ mentions: string[] }> {
  const skillMd = await loadSkillMd(version)
  const fallback =
    (version.sourceRef as { skill?: string } | null)?.skill ?? version.skillPack.slug
  const meta = parseSkillMeta(skillMd, fallback)
  if (version.skillName === null) {
    const { dependencies } = resolveDependencies(
      meta.mentions,
      await catalogSkillNames(version.skillPack.organizationId),
    )
    await prisma.skillPackVersion.update({
      where: { id: version.id },
      data: { skillName: meta.skillName, dependencies },
    })
    version.skillName = meta.skillName
    version.dependencies = dependencies
  }
  return { mentions: meta.mentions }
}

export interface DependencyStatus {
  name: string
  status: 'published' | 'unpublished' | 'missing'
  skillPackId: string | null
  slug: string | null
  latestPublishedVersion: number | null
}

/** Where each dependency name lives in the org catalog (by slug or any version's skillName). */
export async function resolveDependencyStatus(
  organizationId: string,
  names: string[],
): Promise<DependencyStatus[]> {
  if (names.length === 0) return []
  const packs = await prisma.skillPack.findMany({
    where: {
      organizationId,
      archivedAt: null,
      OR: [{ slug: { in: names } }, { versions: { some: { skillName: { in: names } } } }],
    },
    select: {
      id: true,
      slug: true,
      versions: { select: { skillName: true, status: true, version: true } },
    },
    orderBy: { slug: 'asc' },
  })
  return names.map((name) => {
    // Slug match wins (it is the install directory); skillName aliases are the fallback.
    const pack =
      packs.find((p) => p.slug === name) ??
      packs.find((p) => p.versions.some((v) => v.skillName === name))
    if (!pack) {
      return { name, status: 'missing', skillPackId: null, slug: null, latestPublishedVersion: null }
    }
    // Only versions that actually provide the name count as satisfying it.
    const published = pack.versions
      .filter((v) => v.status === 'published' && (pack.slug === name || v.skillName === name))
      .map((v) => v.version)
    const latest = published.length > 0 ? Math.max(...published) : null
    return {
      name,
      status: latest === null ? 'unpublished' : 'published',
      skillPackId: pack.id,
      slug: pack.slug,
      latestPublishedVersion: latest,
    }
  })
}

/** A SkillPack version with review state and dependency status; null if not in this org. */
export async function getSkillPackVersionDetail(organizationId: string, id: string) {
  const version = await loadPackVersionForOrg(id, organizationId)
  if (!version) return null

  const [previous, reviewRequests] = await Promise.all([
    prisma.skillPackVersion.findFirst({
      where: {
        skillPackId: version.skillPackId,
        version: { lt: version.version },
        status: 'published',
      },
      orderBy: { version: 'desc' },
    }),
    prisma.reviewRequest.findMany({
      where: { skillPackVersionId: version.id, organizationId: organizationId },
      orderBy: { createdAt: 'desc' },
    }),
  ])

  const { mentions } = await ensureSkillMeta(version)
  const dependencies = dependencyList(version.dependencies)
  const sourceRef = version.sourceRef as { gitUrl?: string; sha?: string } | null

  return {
    skillPackVersion: version,
    skillPack: version.skillPack,
    previousPublishedVersion: previous,
    reviewRequests,
    skillName: version.skillName,
    slugMismatch: version.skillName !== null && version.skillName !== version.skillPack.slug,
    dependencies: await resolveDependencyStatus(organizationId, dependencies),
    /** SKILL.md mentions not stored as dependencies (unresolved, or removed by an editor). */
    unresolvedMentions: mentions.filter((m) => !dependencies.includes(m)),
    canImportDependencies: Boolean(sourceRef?.gitUrl),
    /** Why Skills over MCP cannot serve this published version (ADR-0032), or null. */
    notAvailableOverMcp: await skillUnavailableReason(version),
  }
}

export async function skillPackVersionTree(version: PackVersionRow) {
  const entries = await listZipEntries(await readBlob(version.blobKey))
  return { entries, source: version.source, sourceRef: version.sourceRef }
}

/** Root SKILL.md preview, capped at PREVIEW_MAX_BYTES; null when the archive has none. */
export async function skillPackVersionPreview(version: PackVersionRow) {
  const bytes = await readBlob(version.blobKey)
  const entries = await listZipEntries(bytes)
  const skillEntry = entries.find((e) => e.path === SKILL_MD || e.path.endsWith(`/${SKILL_MD}`))
  if (!skillEntry) return null

  const tmp = await mkdtemp(join(tmpdir(), 'skill-preview-'))
  try {
    await safeUnzipToDirectory(bytes, tmp)
    const content = await readFile(join(tmp, skillEntry.path))
    return {
      path: skillEntry.path,
      preview: content.subarray(0, PREVIEW_MAX_BYTES).toString('utf8'),
      truncated: content.length > PREVIEW_MAX_BYTES,
    }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

/** File-tree diff against the previous published version. */
export async function skillPackVersionDiff(version: PackVersionRow) {
  const previous = await prisma.skillPackVersion.findFirst({
    where: {
      skillPackId: version.skillPackId,
      version: { lt: version.version },
      status: 'published',
    },
    orderBy: { version: 'desc' },
  })
  if (!previous) {
    return { diff: { added: [], removed: [], changed: [] }, previousVersion: null }
  }
  const [curTree, prevTree] = await Promise.all([
    readBlob(version.blobKey).then(listZipEntries),
    readBlob(previous.blobKey).then(listZipEntries),
  ])
  return {
    previousVersion: { id: previous.id, version: previous.version },
    diff: diffTrees(prevTree, curTree),
  }
}
