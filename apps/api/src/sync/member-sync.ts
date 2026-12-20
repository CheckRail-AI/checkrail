import type { BundleManifest, McpServer } from '@checkrail-ai/manifest-schema'
import { prisma } from '../db.js'
import { connectorsForSync, grantedConnectors, unionServers } from '../lib/connectors.js'
import {
  mergeAssignedBundles,
  resolveAssignedBundles,
  type ResolvedBundle,
} from './resolve.js'

export interface MemberSyncState {
  mergedManifest: BundleManifest
  bundles: ResolvedBundle[]
  teamIds: string[]
}

/** Assignments + merged manifest for an active org member. */
export async function loadMemberSyncState(
  organizationId: string,
  memberId: string,
): Promise<MemberSyncState | null> {
  const member = await prisma.member.findUnique({ where: { id: memberId } })
  if (!member || !member.active) return null

  const teamMemberships = await prisma.teamMember.findMany({
    where: { userId: member.userId, team: { organizationId } },
    select: { teamId: true },
  })
  const teamIds = teamMemberships.map((t) => t.teamId)

  const assignments = await prisma.syncAssignment.findMany({
    where: {
      organizationId,
      OR: [
        { targetType: 'all_members' },
        ...(teamIds.length > 0 ? [{ targetType: 'team' as const, targetId: { in: teamIds } }] : []),
      ],
    },
    orderBy: { priority: 'desc' },
  })

  const versionIds = [...new Set(assignments.map((a) => a.bundleVersionId))]
  const versions = await prisma.bundleVersion.findMany({
    where: { id: { in: versionIds }, organizationId, status: 'published' },
    include: { bundle: { select: { slug: true } } },
  })

  const bundles = resolveAssignedBundles(assignments, versions, await connectorsForSync(organizationId))
  const { manifest: mergedManifest } = mergeAssignedBundles(bundles)
  return { mergedManifest, bundles, teamIds }
}

/**
 * Every MCP server the Member can reach: their Bundles' servers (what Devices
 * sync) plus connectors granted to them directly (what the Org endpoint also
 * serves, ADR-0022 §2). Null when the Member is gone or inactive.
 */
export async function loadMemberServers(organizationId: string, memberId: string): Promise<McpServer[] | null> {
  const sync = await loadMemberSyncState(organizationId, memberId)
  if (!sync) return null
  return unionServers(sync.mergedManifest.spec.mcpServers ?? [], await grantedConnectors(organizationId, sync.teamIds))
}

/** True when the merged assignment manifest references this published version. */
export function memberEntitledToSkillPackVersion(
  mergedManifest: BundleManifest,
  pack: { id: string; slug: string },
  version: number,
): boolean {
  return (mergedManifest.spec.skillPackRefs ?? []).some(
    (ref) =>
      ref.version === version &&
      (ref.skillPackId === pack.slug || ref.skillPackId === pack.id),
  )
}
