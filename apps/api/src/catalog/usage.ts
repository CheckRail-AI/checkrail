import { prisma } from '../db.js'

export interface BundleAssignmentItem {
  assignmentId: string
  bundleVersionId: string
  bundleVersion: number
  targetType: 'team' | 'all_members' | 'manual_cohort'
  targetId: string | null
  teamName: string | null
  label: string
  href: string
}

export interface SkillPackReferenceItem {
  bundleId: string
  bundleSlug: string
  bundleDisplayName: string
  bundleVersionId: string
  bundleVersion: number
  label: string
  href: string
}

export interface SyncAssignmentBlocker {
  type: 'sync_assignment'
  assignmentId: string
  bundleVersionId: string
  bundleVersion: number
  targetType: 'team' | 'all_members' | 'manual_cohort'
  targetId: string | null
  teamName: string | null
}

export interface BundleReferenceBlocker {
  type: 'bundle_reference'
  bundleId: string
  bundleSlug: string
  bundleDisplayName: string
  bundleVersionId: string
  bundleVersion: number
}

export type ArchiveBlocker = SyncAssignmentBlocker | BundleReferenceBlocker

export interface BundleAssignmentMap {
  byBundleId: Map<string, BundleAssignmentItem[]>
}

export interface SkillPackReferenceMap {
  byPackId: Map<string, SkillPackReferenceItem[]>
}

function assignmentLabel(
  targetType: string,
  teamName: string | null,
  bundleVersion: number,
): string {
  if (targetType === 'all_members') return `All members · v${bundleVersion}`
  if (targetType === 'team' && teamName) return `${teamName} · v${bundleVersion}`
  if (targetType === 'team') return `Team · v${bundleVersion}`
  return `Cohort · v${bundleVersion}`
}

function assignmentHref(targetType: string, targetId: string | null): string {
  if (targetType === 'team' && targetId) return `/people/teams/${targetId}`
  return '/assignments'
}

type ManifestRef = { skillPackId: string; version: number }

function manifestRefs(manifest: unknown): ManifestRef[] {
  const spec = (manifest as { spec?: { skillPackRefs?: ManifestRef[] } })?.spec
  return spec?.skillPackRefs ?? []
}

export async function loadBundleAssignmentMap(
  organizationId: string,
): Promise<BundleAssignmentMap> {
  const rows = await prisma.syncAssignment.findMany({
    where: { organizationId },
    orderBy: { priority: 'desc' },
  })
  if (rows.length === 0) return { byBundleId: new Map() }

  const versionIds = [...new Set(rows.map((r) => r.bundleVersionId))]
  const versions = await prisma.bundleVersion.findMany({
    where: { id: { in: versionIds }, organizationId, status: 'published' },
    include: { bundle: { select: { id: true, slug: true, displayName: true } } },
  })
  const versionById = new Map(versions.map((v) => [v.id, v]))

  const teamIds = [
    ...new Set(rows.map((r) => r.targetId).filter((id): id is string => Boolean(id))),
  ]
  const teams =
    teamIds.length > 0
      ? await prisma.team.findMany({
          where: { id: { in: teamIds }, organizationId },
          select: { id: true, name: true },
        })
      : []
  const teamById = new Map(teams.map((t) => [t.id, t.name]))

  const byBundleId = new Map<string, BundleAssignmentItem[]>()
  for (const row of rows) {
    const version = versionById.get(row.bundleVersionId)
    if (!version) continue
    const teamName =
      row.targetType === 'team' && row.targetId
        ? (teamById.get(row.targetId) ?? null)
        : null
    const item: BundleAssignmentItem = {
      assignmentId: row.id,
      bundleVersionId: version.id,
      bundleVersion: version.version,
      targetType: row.targetType,
      targetId: row.targetId,
      teamName,
      label: assignmentLabel(row.targetType, teamName, version.version),
      href: assignmentHref(row.targetType, row.targetId),
    }
    const list = byBundleId.get(version.bundleId) ?? []
    list.push(item)
    byBundleId.set(version.bundleId, list)
  }
  return { byBundleId }
}

export async function loadSkillPackReferenceMap(
  organizationId: string,
): Promise<{ map: SkillPackReferenceMap; packIdBySlug: Map<string, string> }> {
  const [publishedVersions, packs] = await Promise.all([
    prisma.bundleVersion.findMany({
      where: { organizationId, status: 'published' },
      include: { bundle: { select: { id: true, slug: true, displayName: true } } },
    }),
    prisma.skillPack.findMany({
      where: { organizationId },
      select: { id: true, slug: true },
    }),
  ])

  const packIdBySlug = new Map(packs.map((p) => [p.slug, p.id]))
  const packIds = new Set(packs.map((p) => p.id))
  const byPackId = new Map<string, SkillPackReferenceItem[]>()

  for (const version of publishedVersions) {
    for (const ref of manifestRefs(version.manifest)) {
      const packId = packIds.has(ref.skillPackId)
        ? ref.skillPackId
        : packIdBySlug.get(ref.skillPackId)
      if (!packId) continue
      const item: SkillPackReferenceItem = {
        bundleId: version.bundle.id,
        bundleSlug: version.bundle.slug,
        bundleDisplayName: version.bundle.displayName,
        bundleVersionId: version.id,
        bundleVersion: version.version,
        label: `${version.bundle.displayName} · v${version.version}`,
        href: `/bundles/${version.bundle.id}`,
      }
      const list = byPackId.get(packId) ?? []
      if (!list.some((x) => x.bundleVersionId === version.id)) {
        list.push(item)
        byPackId.set(packId, list)
      }
    }
  }
  return { map: { byPackId }, packIdBySlug }
}

export function getBundleAssignments(
  bundleId: string,
  assignmentMap: BundleAssignmentMap,
): { count: number; items: BundleAssignmentItem[] } {
  const items = assignmentMap.byBundleId.get(bundleId) ?? []
  return { count: items.length, items }
}

export function getSkillPackReferences(
  packId: string,
  referenceMap: SkillPackReferenceMap,
): { count: number; items: SkillPackReferenceItem[] } {
  const items = referenceMap.byPackId.get(packId) ?? []
  return { count: items.length, items }
}

export function getBundleArchiveBlockers(
  bundleId: string,
  assignmentMap: BundleAssignmentMap,
): SyncAssignmentBlocker[] {
  const { items } = getBundleAssignments(bundleId, assignmentMap)
  return items.map((item) => ({
    type: 'sync_assignment',
    assignmentId: item.assignmentId,
    bundleVersionId: item.bundleVersionId,
    bundleVersion: item.bundleVersion,
    targetType: item.targetType,
    targetId: item.targetId,
    teamName: item.teamName,
  }))
}

export function getSkillPackArchiveBlockers(
  packId: string,
  referenceMap: SkillPackReferenceMap,
): BundleReferenceBlocker[] {
  const { items } = getSkillPackReferences(packId, referenceMap)
  return items.map((item) => ({
    type: 'bundle_reference',
    bundleId: item.bundleId,
    bundleSlug: item.bundleSlug,
    bundleDisplayName: item.bundleDisplayName,
    bundleVersionId: item.bundleVersionId,
    bundleVersion: item.bundleVersion,
  }))
}

export function formatAssignmentCount(count: number, items: BundleAssignmentItem[]): string {
  if (count === 0) return ''
  const teams = items.filter((i) => i.targetType === 'team').length
  const allMembers = items.some((i) => i.targetType === 'all_members')
  if (allMembers && teams === 0) return count === 1 ? 'All members' : `${count} assignments`
  if (teams > 0 && !allMembers) return teams === 1 ? '1 team' : `${teams} teams`
  return count === 1 ? '1 assignment' : `${count} assignments`
}

export function formatReferenceCount(count: number): string {
  if (count === 0) return ''
  return count === 1 ? '1 bundle' : `${count} bundles`
}
