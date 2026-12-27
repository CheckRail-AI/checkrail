import { z } from 'zod'
import { prisma } from '../db.js'
import type { Prisma } from '../generated/client.js'
import { actorAudit, AuthoringError, publishBundleVersion, type Actor } from './authoring.js'

// Who gets a Bundle, and putting a version live for them (ADR-0033). REST only: an
// Agent Client never publishes or assigns, so nothing here may become an MCP tool (ADR-0014).

export const audienceInput = z
  .object({ allMembers: z.boolean(), teamIds: z.array(z.string().min(1)).max(500).default([]) })
  .transform((a) => ({ allMembers: a.allMembers, teamIds: a.allMembers ? [] : [...new Set(a.teamIds)] }))
export type Audience = z.output<typeof audienceInput>

export interface Rollout {
  audience: Audience
  teams: { id: string; name: string; memberCount: number }[]
  memberCount: number
  /** True once somebody is assigned a published version; until then `audience` is only the plan. */
  live: boolean
}

const NOBODY: Audience = { allMembers: false, teamIds: [] }
const ASSIGNABLE = { targetType: { in: ['team' as const, 'all_members' as const] } }

function storedAudience(value: unknown): Audience {
  const parsed = audienceInput.safeParse(value)
  return parsed.success ? parsed.data : NOBODY
}

function audienceOf(rows: { targetType: string; targetId: string | null }[]): Audience {
  if (rows.some((r) => r.targetType === 'all_members')) return { allMembers: true, teamIds: [] }
  return { allMembers: false, teamIds: [...new Set(rows.flatMap((r) => (r.targetType === 'team' && r.targetId ? [r.targetId] : [])))] }
}

/** Everyone an audience can be chosen from. */
export async function audienceOptions(organizationId: string) {
  const [teams, members] = await Promise.all([
    prisma.team.findMany({
      where: { organizationId },
      include: { _count: { select: { teammembers: true } } },
      orderBy: { name: 'asc' },
    }),
    prisma.member.count({ where: { organizationId, active: true } }),
  ])
  return { teams: teams.map((t) => ({ id: t.id, name: t.name, memberCount: t._count.teammembers })), members }
}

export async function requireTeams(organizationId: string, audience: Audience) {
  if (audience.teamIds.length === 0) return
  const found = await prisma.team.count({ where: { organizationId, id: { in: audience.teamIds } } })
  if (found !== audience.teamIds.length) throw new AuthoringError('team_not_found', 404, 'one of these teams no longer exists')
}

function assignmentsOf(db: Prisma.TransactionClient, organizationId: string, versionIds: string[]) {
  return db.syncAssignment.findMany({ where: { organizationId, bundleVersionId: { in: versionIds }, ...ASSIGNABLE } })
}

/** The live audience, or the planned one while nobody has the Bundle. Teams deleted since are left out. */
export async function bundleRollout(organizationId: string, bundle: { id: string; audience: unknown }): Promise<Rollout> {
  const [versions, options] = await Promise.all([
    prisma.bundleVersion.findMany({ where: { organizationId, bundleId: bundle.id, status: 'published' }, select: { id: true } }),
    audienceOptions(organizationId),
  ])
  const assigned = audienceOf(await assignmentsOf(prisma, organizationId, versions.map((v) => v.id)))
  const known = (a: Audience): Audience => ({ ...a, teamIds: a.teamIds.filter((id) => options.teams.some((t) => t.id === id)) })
  const current = known(assigned)
  const live = current.allMembers || current.teamIds.length > 0
  const audience = live ? current : known(storedAudience(bundle.audience))
  return {
    audience,
    teams: options.teams.filter((t) => audience.teamIds.includes(t.id)),
    memberCount: options.members,
    live,
  }
}

/** Set who a Bundle is for while nobody has it yet. Once it is live, only going live changes that. */
export async function planAudience(actor: Actor, bundleId: string, audience: Audience) {
  const bundle = await prisma.bundle.findFirst({ where: { id: bundleId, organizationId: actor.organizationId } })
  if (!bundle) throw new AuthoringError('not_found', 404, 'bundle not found')
  await requireTeams(actor.organizationId, audience)
  if ((await bundleRollout(actor.organizationId, bundle)).live) {
    throw new AuthoringError('already_live', 409, 'this bundle is live; an admin changes who has it from the bundle page')
  }
  await prisma.bundle.update({ where: { id: bundle.id }, data: { audience } })
  await actorAudit(actor, { action: 'bundle.audience.plan', targetType: 'bundle', targetId: bundle.id, metadata: audience })
}

/**
 * Publish and assign in one step: after this, exactly `audience` has exactly this version.
 * An approved version is published first; a published one is only (re)assigned, which is how a
 * rollback and a change of audience work. Safe to retry: if assigning fails after publishing,
 * the same call finishes the job.
 */
export async function goLive(actor: Actor, versionId: string, audience: Audience) {
  const { organizationId } = actor
  const version = await prisma.bundleVersion.findFirst({ where: { id: versionId, organizationId }, include: { bundle: true } })
  if (!version) throw new AuthoringError('not_found', 404, 'bundle version not found')
  if (version.bundle.archivedAt) throw new AuthoringError('bundle_archived', 409, 'restore the bundle first')
  if (version.status !== 'approved' && version.status !== 'published') {
    throw new AuthoringError('invalid_state', 409, `version is ${version.status}; only an approved version can go live`)
  }
  // Everything about the audience is checked before publishing, so a bad one changes nothing.
  if (!audience.allMembers && audience.teamIds.length === 0) {
    throw new AuthoringError('audience_required', 400, 'choose who gets this bundle')
  }
  await requireTeams(organizationId, audience)
  if (version.status === 'approved') await publishBundleVersion(actor, version.id)

  const replaced = await replaceAssignments(organizationId, version.bundleId, audience, version.id)
  await actorAudit(actor, {
    action: 'bundle.go_live',
    targetType: 'bundle_version',
    targetId: version.id,
    metadata: { bundleId: version.bundleId, bundle: version.bundle.slug, version: version.version, ...audience, replaced },
  })
  return { bundleId: version.bundleId, bundleVersionId: version.id, version: version.version, audience }
}

/** Nobody has the Bundle any more. Who had it is kept as the plan, so putting it back is one click. */
export async function takeOffline(actor: Actor, bundleId: string) {
  const bundle = await prisma.bundle.findFirst({ where: { id: bundleId, organizationId: actor.organizationId } })
  if (!bundle) throw new AuthoringError('not_found', 404, 'bundle not found')
  const { live, audience } = await bundleRollout(actor.organizationId, bundle)
  await replaceAssignments(actor.organizationId, bundle.id, live ? audience : storedAudience(bundle.audience), null)
  await actorAudit(actor, {
    action: 'bundle.take_offline',
    targetType: 'bundle',
    targetId: bundle.id,
    metadata: { bundle: bundle.slug, ...audience },
  })
}

/** Swap every assignment of the Bundle's versions for one per target, keeping each target's priority. */
async function replaceAssignments(organizationId: string, bundleId: string, audience: Audience, versionId: string | null) {
  return prisma.$transaction(async (tx) => {
    // Two admins going live at once would each miss the other's rows and leave both versions assigned.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bundle-rollout:${bundleId}`}))`
    const versions = await tx.bundleVersion.findMany({ where: { organizationId, bundleId }, select: { id: true, version: true } })
    const old = await assignmentsOf(tx, organizationId, versions.map((v) => v.id))
    const fallback = Math.max(0, ...old.map((r) => r.priority))
    const priorityOf = (targetId: string | null) => {
      const same = old.filter((r) => (r.targetType === 'all_members' ? targetId === null : r.targetId === targetId))
      return same.length ? Math.max(...same.map((r) => r.priority)) : fallback
    }
    await tx.syncAssignment.deleteMany({ where: { id: { in: old.map((r) => r.id) } } })
    if (versionId) {
      const targets = audience.allMembers ? [null] : audience.teamIds
      await tx.syncAssignment.createMany({
        data: targets.map((targetId) => ({
          organizationId,
          bundleVersionId: versionId,
          targetType: targetId === null ? ('all_members' as const) : ('team' as const),
          targetId,
          priority: priorityOf(targetId),
        })),
      })
    }
    await tx.bundle.update({ where: { id: bundleId }, data: { audience } })
    const numberOf = new Map(versions.map((v) => [v.id, v.version]))
    return [...new Set(old.map((r) => numberOf.get(r.bundleVersionId)!))]
  })
}
