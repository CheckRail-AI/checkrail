import { API_KEY_CLIENT_ID, API_KEY_CLIENT_NAME } from '@checkrail-ai/mcp-governance/api-key'
import { prisma } from '../db.js'
import type { AnalyticsWindow } from './types.js'

/**
 * Activity's tabs: the tiles, By tool, By member and Unused, from the
 * same InvocationEvents as the Calls log. Metadata only.
 * ponytail: Prisma groupBy and in-memory joins; fine for thousands of rows a
 * window, a single SQL rollup is the upgrade path if orgs outgrow it.
 */
export async function getActivityViews(organizationId: string, window: AnalyticsWindow) {
  const range = { organizationId, startedAt: { gte: window.from, lte: window.to } }
  const [byStatus, byTool, toolMembers, byMember, memberClients, serverMembers, notApproved, activeMembers, connectors] = await Promise.all([
    prisma.invocationEvent.groupBy({ by: ['status'], where: range, _count: { _all: true } }),
    prisma.invocationEvent.groupBy({ by: ['mcpServerId', 'toolName', 'status'], where: range, _count: { _all: true } }),
    prisma.invocationEvent.groupBy({ by: ['mcpServerId', 'toolName', 'memberId'], where: range }),
    prisma.invocationEvent.groupBy({ by: ['memberId', 'status'], where: range, _count: { _all: true } }),
    prisma.invocationEvent.groupBy({ by: ['memberId', 'oauthClientId', 'clientTarget'], where: range }),
    prisma.invocationEvent.groupBy({ by: ['mcpServerId', 'memberId'], where: range }),
    prisma.auditLog.count({ where: { organizationId, action: 'agent_client.refused', createdAt: { gte: window.from, lte: window.to } } }),
    prisma.member.findMany({
      where: { organizationId, active: true },
      select: { id: true, userId: true, user: { select: { name: true, email: true, teammembers: { where: { team: { organizationId } }, select: { team: { select: { id: true, name: true } } } } } } },
    }),
    prisma.mcpServer.findMany({ where: { organizationId, status: 'enabled' }, select: { slug: true, name: true, access: true } }),
  ])
  const count = (rows: { status: string; _count: { _all: number } }[], status: string) =>
    rows.filter((r) => r.status === status).reduce((n, r) => n + r._count._all, 0)
  const clientIds = [...new Set(memberClients.flatMap((r) => (r.oauthClientId ? [r.oauthClientId] : [])))]
  const clientName = new Map<string, string | null>(
    (await prisma.mcpOAuthClient.findMany({ where: { clientId: { in: clientIds } }, select: { clientId: true, clientName: true } })).map((c) => [c.clientId, c.clientName]),
  )
  // Member API key calls (ADR-0025) have no registered client.
  clientName.set(API_KEY_CLIENT_ID, API_KEY_CLIENT_NAME)
  const memberBy = new Map(activeMembers.map((m) => [m.id, m]))

  const tools = new Map<string, { mcpServerId: string; toolName: string; calls: number; denied: number; members: number }>()
  for (const r of byTool) {
    const key = `${r.mcpServerId}/${r.toolName}`
    const row = tools.get(key) ?? { mcpServerId: r.mcpServerId, toolName: r.toolName, calls: 0, denied: 0, members: 0 }
    row.calls += r._count._all
    if (r.status === 'denied') row.denied += r._count._all
    tools.set(key, row)
  }
  for (const r of toolMembers) tools.get(`${r.mcpServerId}/${r.toolName}`)!.members += 1

  const members = new Map<string, { memberId: string; name: string | null; email: string | null; team: string | null; calls: number; denied: number; notLinked: number; aiTools: string[] }>()
  const memberRow = (id: string) => {
    if (!members.has(id)) {
      const m = memberBy.get(id)
      members.set(id, { memberId: id, name: m?.user.name ?? null, email: m?.user.email ?? null, team: m?.user.teammembers[0]?.team.name ?? null, calls: 0, denied: 0, notLinked: 0, aiTools: [] })
    }
    return members.get(id)!
  }
  for (const r of byMember) {
    const row = memberRow(r.memberId)
    row.calls += r._count._all
    if (r.status === 'denied') row.denied += r._count._all
    if (r.status === 'not_linked') row.notLinked += r._count._all
  }
  for (const r of memberClients) {
    const name = (r.oauthClientId && clientName.get(r.oauthClientId)) || r.clientTarget || r.oauthClientId
    const row = memberRow(r.memberId)
    if (name && !row.aiTools.includes(name)) row.aiTools.push(name)
  }

  // Unused: each enabled connector's access grant whose Members made no call to it in the window.
  const used = new Set(serverMembers.map((r) => `${r.mcpServerId}/${r.memberId}`))
  const unused: { slug: string; name: string; target: string; members: number }[] = []
  for (const c of connectors) {
    for (const a of c.access) {
      const reach =
        a.targetType === 'all_members'
          ? activeMembers
          : activeMembers.filter((m) => m.user.teammembers.some((t) => t.team.id === a.targetId))
      if (reach.length && !reach.some((m) => used.has(`${c.slug}/${m.id}`))) {
        const team = activeMembers.flatMap((m) => m.user.teammembers).find((t) => t.team.id === a.targetId)?.team.name
        unused.push({ slug: c.slug, name: c.name, target: a.targetType === 'all_members' ? 'All members' : `${team ?? 'A'} team`, members: reach.length })
      }
    }
  }

  return {
    tiles: {
      calls: byStatus.reduce((n, r) => n + r._count._all, 0),
      denied: count(byStatus, 'denied'),
      notLinked: count(byStatus, 'not_linked'),
      notApproved,
      activeMembers: new Set(byMember.map((r) => r.memberId)).size,
      members: activeMembers.length,
    },
    // The AI tool filter: the verified client, else the Client Target, as the activity query takes it.
    aiTools: [...new Map(memberClients.flatMap((r) => {
      const client = r.oauthClientId ?? r.clientTarget
      return client ? [[client, (r.oauthClientId && clientName.get(r.oauthClientId)) || client] as const] : []
    })).entries()].map(([client, name]) => ({ client, name })),
    byTool: [...tools.values()].sort((a, b) => b.calls - a.calls),
    byMember: [...members.values()].sort((a, b) => b.calls - a.calls),
    unused,
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
  }
}

/** Identity changes worth reading in Activity's Audit log tab. Metadata holds no secrets (repo invariant). */
export const AUDIT_ACTIONS = [
  'bundle.go_live',
  'bundle.take_offline',
  'organization.',
  'connector.',
  'tool_policy.',
  'agent_client_allowlist.',
  'agent_client.refused',
  'agent_client.request',
  'upstream_oauth_app.',
  'linked_account.',
  'member.',
  'mcp_client_grant.',
]

export async function getAuditTrail(organizationId: string, window: AnalyticsWindow, limit = 100) {
  const rows = await prisma.auditLog.findMany({
    where: {
      organizationId,
      createdAt: { gte: window.from, lte: window.to },
      OR: AUDIT_ACTIONS.map((a) => (a.endsWith('.') ? { action: { startsWith: a } } : { action: a })),
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
  })
  const ids = [...new Set(rows.flatMap((r) => (r.actorMemberId ? [r.actorMemberId] : [])))]
  const people = new Map(
    (await prisma.member.findMany({ where: { organizationId, id: { in: ids } }, select: { id: true, user: { select: { name: true, email: true } } } })).map((m) => [
      m.id,
      m.user.name || m.user.email,
    ]),
  )
  return rows.map((r) => ({
    at: r.createdAt.toISOString(),
    actor: r.actorType === 'system' ? 'CheckRail' : r.actorType === 'agent' ? 'An AI tool' : (people.get(r.actorMemberId ?? '') ?? 'Someone'),
    action: r.action,
    targetType: r.targetType,
    targetId: r.targetId,
    metadata: r.metadata,
  }))
}
