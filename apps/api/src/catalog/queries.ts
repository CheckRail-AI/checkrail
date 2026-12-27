import { prisma } from '../db.js'
import {
  formatAssignmentCount,
  formatReferenceCount,
  getBundleAssignments,
  getSkillPackReferences,
  loadBundleAssignmentMap,
  loadSkillPackReferenceMap,
} from './usage.js'

// Read queries shared by the admin REST routes and the CheckRail MCP Server
// (ADR-0014): one code path, so an agent sees exactly what the UI sees.

export async function listBundles(organizationId: string, includeArchived = false) {
  const assignmentMap = await loadBundleAssignmentMap(organizationId)
  const rows = await prisma.bundle.findMany({
    where: {
      organizationId: organizationId,
      ...(includeArchived ? {} : { archivedAt: null }),
    },
    include: {
      versions: {
        orderBy: { version: 'desc' },
        select: {
          id: true,
          version: true,
          status: true,
          publishedAt: true,
          createdAt: true,
          manifest: true,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  })
  const teamNames = new Map(
    (await prisma.team.findMany({ where: { organizationId }, select: { id: true, name: true } })).map((t) => [t.id, t.name]),
  )
  return {
    bundles: rows.map((b) => {
      const plan = b.audience as { allMembers?: boolean; teamIds?: string[] } | null
      const latest = b.versions[0] ?? null
      const latestPublished = b.versions.find((v) => v.status === 'published') ?? null
      const spec = (latest?.manifest as { spec?: { mcpServers?: unknown[]; skillPackRefs?: unknown[] } })
        ?.spec
      const { count, items } = getBundleAssignments(b.id, assignmentMap)
      return {
        id: b.id,
        slug: b.slug,
        displayName: b.displayName,
        description: b.description,
        archivedAt: b.archivedAt,
        versionCount: b.versions.length,
        assignmentCount: count,
        assignmentLabel: formatAssignmentCount(count, items),
        assignments: items,
        /** Who it is meant for (ADR-0033); `assignments` says who has it. */
        plannedFor: plan?.allMembers
          ? ['All members']
          : (plan?.teamIds ?? []).flatMap((id) => teamNames.get(id) ?? []),
        latestVersion: latest
          ? {
              id: latest.id,
              version: latest.version,
              status: latest.status,
              publishedAt: latest.publishedAt,
              mcpCount: spec?.mcpServers?.length ?? 0,
              skillPackRefCount: spec?.skillPackRefs?.length ?? 0,
            }
          : null,
        latestPublishedVersion: latestPublished
          ? {
              id: latestPublished.id,
              version: latestPublished.version,
              publishedAt: latestPublished.publishedAt,
            }
          : null,
      }
    }),
  }
}

/** A bundle version with the previous version and its review requests; null if not in this org. */
export async function getBundleVersionDetail(organizationId: string, id: string) {
  const version = await prisma.bundleVersion.findFirst({
    where: { id, organizationId },
    include: {
      bundle: { select: { id: true, slug: true, displayName: true, archivedAt: true } },
    },
  })
  if (!version) return null

  const [previous, reviewRequests] = await Promise.all([
    prisma.bundleVersion.findFirst({
      where: { bundleId: version.bundleId, version: { lt: version.version } },
      orderBy: { version: 'desc' },
      select: { id: true, version: true, manifest: true, status: true },
    }),
    prisma.reviewRequest.findMany({
      where: { bundleVersionId: version.id, organizationId: organizationId },
      orderBy: { createdAt: 'desc' },
    }),
  ])

  return { bundleVersion: version, previousVersion: previous, reviewRequests }
}

export async function listSkillPacks(organizationId: string, includeArchived = false) {
  const { map: referenceMap } = await loadSkillPackReferenceMap(organizationId)
  const rows = await prisma.skillPack.findMany({
    where: {
      organizationId: organizationId,
      ...(includeArchived ? {} : { archivedAt: null }),
    },
    include: {
      versions: {
        orderBy: { version: 'desc' },
        take: 1,
        select: { id: true, version: true, status: true, source: true, publishedAt: true },
      },
    },
    orderBy: { createdAt: 'desc' },
  })
  const packIds = rows.map((p) => p.id)
  const publishedMax =
    packIds.length > 0
      ? await prisma.skillPackVersion.groupBy({
          by: ['skillPackId'],
          where: { skillPackId: { in: packIds }, status: 'published' },
          _max: { version: true },
        })
      : []
  const latestPublishedByPackId = new Map(
    publishedMax.map((row) => [row.skillPackId, row._max.version]),
  )
  return {
    skillPacks: rows.map((p) => {
      const { count, items } = getSkillPackReferences(p.id, referenceMap)
      return {
        id: p.id,
        slug: p.slug,
        displayName: p.displayName,
        description: p.description,
        archivedAt: p.archivedAt,
        referenceCount: count,
        referenceLabel: formatReferenceCount(count),
        references: items,
        latestVersion: p.versions[0] ?? null,
        latestPublishedVersion: latestPublishedByPackId.get(p.id) ?? null,
      }
    }),
  }
}

export async function listTeams(organizationId: string) {
  const rows = await prisma.team.findMany({
    where: { organizationId },
    include: { _count: { select: { teammembers: true } } },
    orderBy: { name: 'asc' },
  })
  return {
    teams: rows.map((t) => ({ id: t.id, name: t.name, memberCount: t._count.teammembers })),
  }
}

export async function listSyncAssignments(organizationId: string) {
  const rows = await prisma.syncAssignment.findMany({
    where: { organizationId: organizationId },
    orderBy: { priority: 'desc' },
  })
  const versionIds = [...new Set(rows.map((r) => r.bundleVersionId))]
  const versions = await prisma.bundleVersion.findMany({
    where: { id: { in: versionIds }, organizationId: organizationId },
    include: { bundle: { select: { id: true, slug: true, displayName: true } } },
  })
  const versionById = new Map(versions.map((v) => [v.id, v]))
  const teamIds = [...new Set(rows.map((r) => r.targetId).filter(Boolean) as string[])]
  const teams =
    teamIds.length > 0
      ? await prisma.team.findMany({
          where: { id: { in: teamIds }, organizationId: organizationId },
          select: { id: true, name: true },
        })
      : []
  const teamById = new Map(teams.map((t) => [t.id, t]))

  return {
    syncAssignments: rows.map((row) => {
      const version = versionById.get(row.bundleVersionId)
      return {
        ...row,
        bundle: version
          ? {
              id: version.bundle.id,
              slug: version.bundle.slug,
              displayName: version.bundle.displayName,
              version: version.version,
              status: version.status,
            }
          : null,
        team:
          row.targetType === 'team' && row.targetId
            ? (teamById.get(row.targetId) ?? null)
            : null,
      }
    }),
  }
}
