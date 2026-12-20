import { API_KEY_CLIENT_ID, API_KEY_CLIENT_NAME } from '@checkrail-ai/mcp-governance/api-key'
import { Prisma } from '../generated/client.js'
import { prisma } from '../db.js'
import { listApprovedMcpServers } from './catalog.js'
import { loadOrgRetentionDays } from './window.js'
import type {
  AnalyticsFilters,
  AnalyticsWindow,
  DailyTrendPoint,
  TeamSummaryRow,
  ToolRow,
  ToolUserRow,
  UnusedMcpRow,
  UserSummaryRow,
} from './types.js'

interface FilterClause {
  sql: Prisma.Sql
}

function buildFilters(filters: AnalyticsFilters): FilterClause {
  const parts: Prisma.Sql[] = []
  if (filters.mcpServerId) {
    parts.push(Prisma.sql`AND ie."mcpServerId" = ${filters.mcpServerId}`)
  }
  if (filters.toolName) {
    parts.push(Prisma.sql`AND ie."toolName" = ${filters.toolName}`)
  }
  if (filters.client) {
    parts.push(Prisma.sql`AND COALESCE(ie."oauthClientId", ie."clientTarget") = ${filters.client}`)
  }
  if (parts.length === 0) return { sql: Prisma.empty }
  return { sql: Prisma.join(parts, ' ') }
}

function errorRate(count: bigint | number, errors: bigint | number): number {
  const total = Number(count)
  if (total === 0) return 0
  return Number(errors) / total
}

export async function getUsageSummary(
  organizationId: string,
  window: AnalyticsWindow,
  filters: AnalyticsFilters = {},
) {
  const extra = buildFilters(filters)

  const [totals, trend, topTools, p95Row, clients] = await Promise.all([
    // `denied` (tool policy, ADR-0021) is its own outcome: neither a success nor an error.
    prisma.$queryRaw<{ total: bigint; errors: bigint; denied: bigint; notLinked: bigint }[]>`
      SELECT COUNT(*)::bigint AS total,
             COUNT(*) FILTER (WHERE ie.status = 'error')::bigint AS errors,
             COUNT(*) FILTER (WHERE ie.status = 'denied')::bigint AS denied,
             COUNT(*) FILTER (WHERE ie.status = 'not_linked')::bigint AS "notLinked"
      FROM "invocationEvent" ie
      WHERE ie."organizationId" = ${organizationId}
        AND ie."startedAt" >= ${window.from}
        AND ie."startedAt" <= ${window.to}
      ${extra.sql}
    `,
    prisma.$queryRaw<{ day: Date; count: bigint; errors: bigint; denied: bigint }[]>`
      SELECT date_trunc('day', ie."startedAt") AS day,
             COUNT(*)::bigint AS count,
             COUNT(*) FILTER (WHERE ie.status = 'error')::bigint AS errors,
             COUNT(*) FILTER (WHERE ie.status = 'denied')::bigint AS denied
      FROM "invocationEvent" ie
      WHERE ie."organizationId" = ${organizationId}
        AND ie."startedAt" >= ${window.from}
        AND ie."startedAt" <= ${window.to}
      ${extra.sql}
      GROUP BY 1
      ORDER BY 1
    `,
    prisma.$queryRaw<
      { mcpServerId: string; toolName: string; count: bigint; errors: bigint; denied: bigint }[]
    >`
      SELECT ie."mcpServerId", ie."toolName", COUNT(*)::bigint AS count,
             COUNT(*) FILTER (WHERE ie.status = 'error')::bigint AS errors,
             COUNT(*) FILTER (WHERE ie.status = 'denied')::bigint AS denied
      FROM "invocationEvent" ie
      WHERE ie."organizationId" = ${organizationId}
        AND ie."startedAt" >= ${window.from}
        AND ie."startedAt" <= ${window.to}
      ${extra.sql}
      GROUP BY ie."mcpServerId", ie."toolName"
      ORDER BY count DESC
      LIMIT 10
    `,
    prisma.$queryRaw<{ p95: number | null }[]>`
      SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY ie."durationMs")::float AS p95
      FROM "invocationEvent" ie
      WHERE ie."organizationId" = ${organizationId}
        AND ie."startedAt" >= ${window.from}
        AND ie."startedAt" <= ${window.to}
      ${extra.sql}
    `,
    // Which AI client made the calls: the verified OAuth client, else the Client Target.
    // Ignores the client filter itself: this list is what the client picker offers.
    prisma.$queryRaw<
      { client: string | null; verified: boolean; clientName: string | null; count: bigint; errors: bigint }[]
    >`
      SELECT COALESCE(ie."oauthClientId", ie."clientTarget") AS client,
             bool_or(ie."oauthClientId" IS NOT NULL) AS verified,
             max(c."clientName") AS "clientName",
             COUNT(*)::bigint AS count,
             COUNT(*) FILTER (WHERE ie.status = 'error')::bigint AS errors
      FROM "invocationEvent" ie
      LEFT JOIN "mcpOAuthClient" c ON c."clientId" = ie."oauthClientId"
      WHERE ie."organizationId" = ${organizationId}
        AND ie."startedAt" >= ${window.from}
        AND ie."startedAt" <= ${window.to}
      ${buildFilters({ ...filters, client: undefined }).sql}
      GROUP BY 1
      ORDER BY count DESC
      LIMIT 20
    `,
  ])

  const total = Number(totals[0]?.total ?? 0n)
  const errors = Number(totals[0]?.errors ?? 0n)

  const dailyTrend: DailyTrendPoint[] = trend.map((row) => ({
    date: row.day.toISOString().slice(0, 10),
    count: Number(row.count),
    errorRate: errorRate(row.count, row.errors),
    denied: Number(row.denied),
  }))

  const denied = Number(totals[0]?.denied ?? 0n)
  const notLinked = Number(totals[0]?.notLinked ?? 0n)
  // Refused at sign-in: no tool call exists, so the audit log is the record.
  const notApproved = await prisma.auditLog.count({
    where: { organizationId, action: 'agent_client.refused', createdAt: { gte: window.from, lte: window.to } },
  })
  return {
    totalInvocations: total,
    // Of the calls that reached an upstream: a policy refusal or a missing link is not a call that failed.
    errorRate: errorRate(total - denied - notLinked, errors),
    deniedCount: denied,
    notLinkedCount: notLinked,
    notApprovedCount: notApproved,
    p95LatencyMs: p95Row[0]?.p95 ?? null,
    dailyTrend,
    topTools: topTools.map((row) => ({
      mcpServerId: row.mcpServerId,
      toolName: row.toolName,
      count: Number(row.count),
      errorRate: errorRate(row.count - row.denied, row.errors),
      deniedCount: Number(row.denied),
    })),
    byClient: clients.map((row) => ({
      client: row.client,
      clientName: row.clientName ?? (row.client === API_KEY_CLIENT_ID ? API_KEY_CLIENT_NAME : null),
      verified: row.verified,
      count: Number(row.count),
      errorRate: errorRate(row.count, row.errors),
    })),
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
  }
}

export async function getUsageByUser(
  organizationId: string,
  window: AnalyticsWindow,
  filters: AnalyticsFilters = {},
  pagination: { limit: number; offset: number } = { limit: 50, offset: 0 },
) {
  const extra = buildFilters(filters)

  const [rows, countRow] = await Promise.all([
    prisma.$queryRaw<
      {
        memberId: string
        invocations: bigint
        uniqueTools: bigint
        lastActive: Date | null
        errors: bigint
      }[]
    >`
      SELECT ie."memberId",
             COUNT(*)::bigint AS invocations,
             COUNT(DISTINCT (ie."mcpServerId" || ':' || ie."toolName"))::bigint AS "uniqueTools",
             MAX(ie."startedAt") AS "lastActive",
             COUNT(*) FILTER (WHERE ie.status = 'error')::bigint AS errors
      FROM "invocationEvent" ie
      WHERE ie."organizationId" = ${organizationId}
        AND ie."startedAt" >= ${window.from}
        AND ie."startedAt" <= ${window.to}
      ${extra.sql}
      GROUP BY ie."memberId"
      ORDER BY invocations DESC
      LIMIT ${pagination.limit} OFFSET ${pagination.offset}
    `,
    prisma.$queryRaw<{ total: bigint }[]>`
      SELECT COUNT(DISTINCT ie."memberId")::bigint AS total
      FROM "invocationEvent" ie
      WHERE ie."organizationId" = ${organizationId}
        AND ie."startedAt" >= ${window.from}
        AND ie."startedAt" <= ${window.to}
      ${extra.sql}
    `,
  ])

  const members = await loadMemberDisplay(organizationId, rows.map((r) => r.memberId))
  const users: UserSummaryRow[] = rows.map((row) => {
    const m = members.get(row.memberId)
    return {
      memberId: row.memberId,
      email: m?.email ?? 'unknown',
      name: m?.name ?? 'Unknown',
      invocations: Number(row.invocations),
      uniqueTools: Number(row.uniqueTools),
      lastActive: row.lastActive?.toISOString() ?? null,
      errorRate: errorRate(row.invocations, row.errors),
    }
  })

  return {
    users,
    total: Number(countRow[0]?.total ?? 0n),
    limit: pagination.limit,
    offset: pagination.offset,
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
  }
}

export async function getUserDetail(
  organizationId: string,
  memberId: string,
  window: AnalyticsWindow,
  filters: AnalyticsFilters = {},
) {
  const member = await prisma.member.findFirst({
    where: { id: memberId, organizationId },
    include: { user: { select: { email: true, name: true } } },
  })
  if (!member) return null

  const extra = buildFilters(filters)

  const [totals, trend, tools] = await Promise.all([
    prisma.$queryRaw<{ total: bigint; errors: bigint }[]>`
      SELECT COUNT(*)::bigint AS total,
             COUNT(*) FILTER (WHERE ie.status = 'error')::bigint AS errors
      FROM "invocationEvent" ie
      WHERE ie."organizationId" = ${organizationId}
        AND ie."memberId" = ${memberId}
        AND ie."startedAt" >= ${window.from}
        AND ie."startedAt" <= ${window.to}
      ${extra.sql}
    `,
    prisma.$queryRaw<{ day: Date; count: bigint; errors: bigint }[]>`
      SELECT date_trunc('day', ie."startedAt") AS day,
             COUNT(*)::bigint AS count,
             COUNT(*) FILTER (WHERE ie.status = 'error')::bigint AS errors
      FROM "invocationEvent" ie
      WHERE ie."organizationId" = ${organizationId}
        AND ie."memberId" = ${memberId}
        AND ie."startedAt" >= ${window.from}
        AND ie."startedAt" <= ${window.to}
      ${extra.sql}
      GROUP BY 1
      ORDER BY 1
    `,
    prisma.$queryRaw<
      {
        mcpServerId: string
        toolName: string
        count: bigint
        lastUsed: Date | null
        avgLatency: number
        errors: bigint
      }[]
    >`
      SELECT ie."mcpServerId", ie."toolName",
             COUNT(*)::bigint AS count,
             MAX(ie."startedAt") AS "lastUsed",
             AVG(ie."durationMs")::float AS "avgLatency",
             COUNT(*) FILTER (WHERE ie.status = 'error')::bigint AS errors
      FROM "invocationEvent" ie
      WHERE ie."organizationId" = ${organizationId}
        AND ie."memberId" = ${memberId}
        AND ie."startedAt" >= ${window.from}
        AND ie."startedAt" <= ${window.to}
      ${extra.sql}
      GROUP BY ie."mcpServerId", ie."toolName"
      ORDER BY count DESC
    `,
  ])

  const total = Number(totals[0]?.total ?? 0n)
  const errors = Number(totals[0]?.errors ?? 0n)

  const dailyTrend: DailyTrendPoint[] = trend.map((row) => ({
    date: row.day.toISOString().slice(0, 10),
    count: Number(row.count),
    errorRate: errorRate(row.count, row.errors),
  }))

  const toolRows: ToolRow[] = tools.map((row) => ({
    mcpServerId: row.mcpServerId,
    toolName: row.toolName,
    count: Number(row.count),
    lastUsed: row.lastUsed?.toISOString() ?? null,
    avgLatencyMs: row.avgLatency ?? 0,
    errorRate: errorRate(row.count, row.errors),
  }))

  return {
    member: {
      id: member.id,
      email: member.user.email,
      name: member.user.name,
    },
    totalInvocations: total,
    errorRate: errorRate(total, errors),
    dailyTrend,
    tools: toolRows,
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
  }
}

export async function getUsageByTool(
  organizationId: string,
  window: AnalyticsWindow,
  filters: AnalyticsFilters = {},
  expandUsers = false,
) {
  const extra = buildFilters(filters)

  const rows = await prisma.$queryRaw<
    {
      mcpServerId: string
      toolName: string
      count: bigint
      lastUsed: Date | null
      avgLatency: number
      errors: bigint
      uniqueUsers: bigint
    }[]
  >`
    SELECT ie."mcpServerId", ie."toolName",
           COUNT(*)::bigint AS count,
           MAX(ie."startedAt") AS "lastUsed",
           AVG(ie."durationMs")::float AS "avgLatency",
           COUNT(*) FILTER (WHERE ie.status = 'error')::bigint AS errors,
           COUNT(DISTINCT ie."memberId")::bigint AS "uniqueUsers"
    FROM "invocationEvent" ie
    WHERE ie."organizationId" = ${organizationId}
      AND ie."startedAt" >= ${window.from}
      AND ie."startedAt" <= ${window.to}
    ${extra.sql}
    GROUP BY ie."mcpServerId", ie."toolName"
    ORDER BY count DESC
  `

  const tools: (ToolRow & { uniqueUsers: number })[] = rows.map((row) => ({
    mcpServerId: row.mcpServerId,
    toolName: row.toolName,
    count: Number(row.count),
    lastUsed: row.lastUsed?.toISOString() ?? null,
    avgLatencyMs: row.avgLatency ?? 0,
    errorRate: errorRate(row.count, row.errors),
    uniqueUsers: Number(row.uniqueUsers),
  }))

  let users: ToolUserRow[] | undefined
  if (expandUsers && filters.toolName && filters.mcpServerId) {
    users = await getToolUsers(organizationId, window, filters)
  }

  return {
    tools,
    users,
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
  }
}

async function getToolUsers(
  organizationId: string,
  window: AnalyticsWindow,
  filters: AnalyticsFilters,
): Promise<ToolUserRow[]> {
  const rows = await prisma.$queryRaw<
    { memberId: string; invocations: bigint; lastUsed: Date | null }[]
  >`
    SELECT ie."memberId",
           COUNT(*)::bigint AS invocations,
           MAX(ie."startedAt") AS "lastUsed"
    FROM "invocationEvent" ie
    WHERE ie."organizationId" = ${organizationId}
      AND ie."startedAt" >= ${window.from}
      AND ie."startedAt" <= ${window.to}
      AND ie."mcpServerId" = ${filters.mcpServerId!}
      AND ie."toolName" = ${filters.toolName!}
    GROUP BY ie."memberId"
    ORDER BY invocations DESC
  `

  const members = await loadMemberDisplay(organizationId, rows.map((r) => r.memberId))
  return rows.map((row) => {
    const m = members.get(row.memberId)
    return {
      memberId: row.memberId,
      email: m?.email ?? 'unknown',
      name: m?.name ?? 'Unknown',
      invocations: Number(row.invocations),
      lastUsed: row.lastUsed?.toISOString() ?? null,
    }
  })
}

export async function getUnusedMcp(
  organizationId: string,
  window: AnalyticsWindow,
): Promise<{ unused: UnusedMcpRow[]; window: { from: string; to: string } }> {
  const catalog = await listApprovedMcpServers(organizationId)
  if (catalog.length === 0) {
    return {
      unused: [],
      window: { from: window.from.toISOString(), to: window.to.toISOString() },
    }
  }

  const counts = await prisma.$queryRaw<{ mcpServerId: string; count: bigint }[]>`
    SELECT ie."mcpServerId", COUNT(*)::bigint AS count
    FROM "invocationEvent" ie
    WHERE ie."organizationId" = ${organizationId}
      AND ie."startedAt" >= ${window.from}
      AND ie."startedAt" <= ${window.to}
    GROUP BY ie."mcpServerId"
  `

  const countById = new Map(counts.map((c) => [c.mcpServerId, Number(c.count)]))
  const unused: UnusedMcpRow[] = catalog
    .filter((entry) => (countById.get(entry.mcpServerId) ?? 0) === 0)
    .map((entry) => ({ mcpServerId: entry.mcpServerId, bundles: entry.bundles }))

  return {
    unused,
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
  }
}

export async function getUsageByTeam(
  organizationId: string,
  window: AnalyticsWindow,
  filters: AnalyticsFilters = {},
): Promise<{ teams: TeamSummaryRow[]; window: { from: string; to: string } }> {
  const extra = buildFilters(filters)

  // ponytail: one team per member (alphabetically first) so team totals don't exceed org totals
  const rows = await prisma.$queryRaw<
    {
      teamId: string | null
      teamName: string
      invocations: bigint
      uniqueUsers: bigint
      errors: bigint
    }[]
  >`
    WITH member_team AS (
      SELECT DISTINCT ON (m.id)
        m.id AS "memberId",
        t.id AS "teamId",
        COALESCE(t.name, 'Unassigned') AS "teamName"
      FROM member m
      LEFT JOIN "teamMember" tm ON tm."userId" = m."userId"
      LEFT JOIN team t ON t.id = tm."teamId" AND t."organizationId" = m."organizationId"
      WHERE m."organizationId" = ${organizationId}
      ORDER BY m.id, t.name ASC NULLS LAST
    )
    SELECT mt."teamId", mt."teamName",
           COUNT(ie.id)::bigint AS invocations,
           COUNT(DISTINCT ie."memberId")::bigint AS "uniqueUsers",
           COUNT(*) FILTER (WHERE ie.status = 'error')::bigint AS errors
    FROM "invocationEvent" ie
    JOIN member_team mt ON mt."memberId" = ie."memberId"
    WHERE ie."organizationId" = ${organizationId}
      AND ie."startedAt" >= ${window.from}
      AND ie."startedAt" <= ${window.to}
    ${extra.sql}
    GROUP BY mt."teamId", mt."teamName"
    ORDER BY invocations DESC
  `

  const teams: TeamSummaryRow[] = rows.map((row) => ({
    teamId: row.teamId ?? 'unassigned',
    teamName: row.teamName,
    invocations: Number(row.invocations),
    uniqueUsers: Number(row.uniqueUsers),
    errorRate: errorRate(row.invocations, row.errors),
  }))

  return {
    teams,
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
  }
}

async function loadMemberDisplay(
  organizationId: string,
  memberIds: string[],
): Promise<Map<string, { email: string; name: string }>> {
  if (memberIds.length === 0) return new Map()
  const members = await prisma.member.findMany({
    where: { organizationId, id: { in: memberIds } },
    include: { user: { select: { email: true, name: true } } },
  })
  return new Map(
    members.map((m) => [m.id, { email: m.user.email, name: m.user.name }]),
  )
}

/** Purge invocation events older than each org's retention setting. */
export async function purgeExpiredInvocationEvents(): Promise<
  { organizationId: string; deletedCount: number }[]
> {
  const settings = await prisma.organizationSettings.findMany()
  const orgIds = new Set(settings.map((s) => s.organizationId))

  // Orgs without explicit settings still use default 90 days.
  const allOrgs = await prisma.organization.findMany({ select: { id: true } })
  for (const org of allOrgs) orgIds.add(org.id)

  const results: { organizationId: string; deletedCount: number }[] = []
  const now = new Date()

  for (const organizationId of orgIds) {
    const retentionDays = await loadOrgRetentionDays(prisma, organizationId)
    const cutoff = new Date(now.getTime() - retentionDays * 86_400_000)

    const deleted = await prisma.invocationEvent.deleteMany({
      where: { organizationId, startedAt: { lt: cutoff } },
    })
    results.push({ organizationId, deletedCount: deleted.count })
  }

  return results
}

/** Purge AiUsageEvent rows on the same retention schedule as InvocationEvent. */
export async function purgeExpiredAiUsageEvents(): Promise<
  { organizationId: string; deletedCount: number }[]
> {
  const settings = await prisma.organizationSettings.findMany()
  const orgIds = new Set(settings.map((s) => s.organizationId))
  const allOrgs = await prisma.organization.findMany({ select: { id: true } })
  for (const org of allOrgs) orgIds.add(org.id)

  const results: { organizationId: string; deletedCount: number }[] = []
  const now = new Date()

  for (const organizationId of orgIds) {
    const retentionDays = await loadOrgRetentionDays(prisma, organizationId)
    const cutoff = new Date(now.getTime() - retentionDays * 86_400_000)

    const deleted = await prisma.aiUsageEvent.deleteMany({
      where: { organizationId, createdAt: { lt: cutoff } },
    })
    results.push({ organizationId, deletedCount: deleted.count })
  }

  return results
}

export type ActivityOutcome = 'allowed' | 'error' | 'denied' | 'not_linked' | 'not_approved'

export interface ActivityRow {
  at: string
  outcome: ActivityOutcome
  member: { id: string; name: string | null; email: string | null; team: string | null }
  aiTool: string | null
  mcpServerId: string | null
  toolName: string | null
  /** How long CheckRail took to answer; null for a refusal at sign-in. */
  durationMs: number | null
}

const OUTCOME_STATUS: Record<Exclude<ActivityOutcome, 'not_approved'>, string> = {
  allowed: 'ok',
  error: 'error',
  denied: 'denied',
  not_linked: 'not_linked',
}

/**
 * Activity: one row per call, member · AI tool · connector · tool · outcome.
 * Metadata only. "AI tool not approved" comes from authorize refusals in the audit log.
 * ponytail: newest `limit` of each source merged in memory; paging needs a union query.
 */
export async function getActivity(
  organizationId: string,
  window: AnalyticsWindow,
  filters: AnalyticsFilters & { memberId?: string; outcome?: ActivityOutcome },
  limit = 50,
): Promise<ActivityRow[]> {
  const wantCalls = filters.outcome !== 'not_approved'
  const wantRefusals = (!filters.outcome || filters.outcome === 'not_approved') && !filters.mcpServerId && !filters.toolName
  const [events, refusals] = await Promise.all([
    wantCalls
      ? prisma.invocationEvent.findMany({
          where: {
            organizationId,
            startedAt: { gte: window.from, lte: window.to },
            ...(filters.mcpServerId ? { mcpServerId: filters.mcpServerId } : {}),
            ...(filters.toolName ? { toolName: filters.toolName } : {}),
            ...(filters.memberId ? { memberId: filters.memberId } : {}),
            ...(filters.client ? { OR: [{ oauthClientId: filters.client }, { oauthClientId: null, clientTarget: filters.client }] } : {}),
            ...(filters.outcome && filters.outcome !== 'not_approved' ? { status: OUTCOME_STATUS[filters.outcome] } : {}),
          },
          orderBy: { startedAt: 'desc' },
          take: limit,
        })
      : Promise.resolve([]),
    wantRefusals
      ? prisma.auditLog.findMany({
          where: {
            organizationId,
            action: 'agent_client.refused',
            createdAt: { gte: window.from, lte: window.to },
            ...(filters.memberId ? { actorMemberId: filters.memberId } : {}),
          },
          orderBy: { createdAt: 'desc' },
          take: limit,
        })
      : Promise.resolve([]),
  ])
  const memberIds = [...new Set([...events.map((e) => e.memberId), ...refusals.flatMap((r) => (r.actorMemberId ? [r.actorMemberId] : []))])]
  const clientIds = [...new Set(events.flatMap((e) => (e.oauthClientId ? [e.oauthClientId] : [])))]
  const entryIds = [...new Set(refusals.map((r) => r.targetId))]
  const [members, clients, entries] = await Promise.all([
    prisma.member.findMany({
      where: { organizationId, id: { in: memberIds } },
      select: { id: true, user: { select: { name: true, email: true, teammembers: { where: { team: { organizationId } }, select: { team: { select: { name: true } } }, take: 1 } } } },
    }),
    prisma.mcpOAuthClient.findMany({ where: { clientId: { in: clientIds } }, select: { clientId: true, clientName: true } }),
    prisma.agentClientAllowlistEntry.findMany({ where: { organizationId, id: { in: entryIds } }, select: { id: true, label: true, value: true } }),
  ])
  const memberOf = (id: string | null) => {
    const m = members.find((x) => x.id === id)
    return { id: id ?? '', name: m?.user.name ?? null, email: m?.user.email ?? null, team: m?.user.teammembers[0]?.team.name ?? null }
  }
  const rows: ActivityRow[] = [
    ...events.map((e) => ({
      at: e.startedAt.toISOString(),
      outcome: (e.status === 'ok' ? 'allowed' : e.status) as ActivityOutcome,
      member: memberOf(e.memberId),
      aiTool:
        clients.find((c) => c.clientId === e.oauthClientId)?.clientName ??
        (e.oauthClientId === API_KEY_CLIENT_ID ? API_KEY_CLIENT_NAME : (e.oauthClientId ?? e.clientTarget)),
      mcpServerId: e.mcpServerId,
      toolName: e.toolName,
      durationMs: e.durationMs,
    })),
    ...refusals.map((r) => {
      const entry = entries.find((x) => x.id === r.targetId)
      return {
        at: r.createdAt.toISOString(),
        outcome: 'not_approved' as const,
        member: memberOf(r.actorMemberId),
        aiTool: entry?.label ?? entry?.value ?? null,
        mcpServerId: null,
        toolName: null,
        durationMs: null,
      }
    }),
  ]
  return rows.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit)
}

export interface MemberActivityRow {
  at: string
  outcome: ActivityOutcome
  aiTool: string | null
  mcpServerId: string | null
  connectorName: string | null
  toolName: string | null
  durationMs: number | null
}

export interface MemberActivityFilters {
  outcome?: ActivityOutcome
  mcpServerId?: string
  client?: string
  q?: string
}

export interface MemberActivityPage {
  rows: MemberActivityRow[]
  total: number
  limit: number
  offset: number
  facets: {
    connectors: { slug: string; name: string }[]
    aiTools: { client: string; name: string }[]
  }
  window: { from: string; to: string; retentionDays: number }
}

/** Escape SQL LIKE/ILIKE wildcards (`%`, `_`, `\`) so user search input matches literally. */
export function escapeLikePattern(q: string): string {
  return q.replace(/[\\%_]/g, '\\$&')
}

/**
 * Paginated, searchable, and filterable MCP call history for a single Member
 * (`GET /v1/me/activity`). Unions InvocationEvents and `agent_client.refused`
 * audit rows in SQL so LIMIT/OFFSET and total counts stay exact across sources.
 */
export async function getMemberActivityPage(
  organizationId: string,
  memberId: string,
  window: AnalyticsWindow,
  filters: MemberActivityFilters = {},
  pagination: { limit: number; offset: number } = { limit: 20, offset: 0 },
): Promise<MemberActivityPage> {
  const baseCte = Prisma.sql`
    WITH base_calls AS (
      SELECT ie."startedAt" AS at,
             CASE WHEN ie.status = 'ok' THEN 'allowed' ELSE ie.status END AS outcome,
             COALESCE(ie."oauthClientId", ie."clientTarget") AS "clientKey",
             COALESCE(c."clientName", ie."oauthClientId", ie."clientTarget") AS "aiTool",
             ie."mcpServerId" AS "mcpServerId",
             COALESCE(ms.name, ie."mcpServerId") AS "connectorName",
             ie."toolName" AS "toolName",
             ie."durationMs" AS "durationMs"
      FROM "invocationEvent" ie
      LEFT JOIN "mcpOAuthClient" c ON c."clientId" = ie."oauthClientId"
      LEFT JOIN "mcpServer" ms ON ms."organizationId" = ie."organizationId" AND ms.slug = ie."mcpServerId"
      WHERE ie."organizationId" = ${organizationId}
        AND ie."memberId" = ${memberId}
        AND ie."startedAt" >= ${window.from}
        AND ie."startedAt" <= ${window.to}
      UNION ALL
      SELECT al."createdAt" AS at,
             'not_approved' AS outcome,
             ae.value AS "clientKey",
             COALESCE(ae.label, ae.value) AS "aiTool",
             NULL::text AS "mcpServerId",
             NULL::text AS "connectorName",
             NULL::text AS "toolName",
             NULL::int AS "durationMs"
      FROM "auditLog" al
      LEFT JOIN "agentClientAllowlistEntry" ae ON ae.id = al."targetId" AND ae."organizationId" = al."organizationId"
      WHERE al."organizationId" = ${organizationId}
        AND al.action = 'agent_client.refused'
        AND al."actorMemberId" = ${memberId}
        AND al."createdAt" >= ${window.from}
        AND al."createdAt" <= ${window.to}
    )
  `

  const whereParts: Prisma.Sql[] = []
  if (filters.outcome) {
    whereParts.push(Prisma.sql`AND outcome = ${filters.outcome}`)
  }
  if (filters.mcpServerId) {
    whereParts.push(Prisma.sql`AND "mcpServerId" = ${filters.mcpServerId}`)
  }
  if (filters.client) {
    whereParts.push(Prisma.sql`AND "clientKey" = ${filters.client}`)
  }
  const needle = filters.q?.trim()
  if (needle) {
    const pattern = `%${escapeLikePattern(needle)}%`
    whereParts.push(
      Prisma.sql`AND (
        COALESCE("toolName", '') ILIKE ${pattern} ESCAPE '\\'
        OR COALESCE("mcpServerId", '') ILIKE ${pattern} ESCAPE '\\'
        OR COALESCE("connectorName", '') ILIKE ${pattern} ESCAPE '\\'
        OR COALESCE("aiTool", '') ILIKE ${pattern} ESCAPE '\\'
      )`,
    )
  }
  const whereClause = whereParts.length ? Prisma.join(whereParts, ' ') : Prisma.empty

  const [rows, countRows, connectorFacets, aiToolFacets] = await Promise.all([
    prisma.$queryRaw<
      {
        at: Date
        outcome: ActivityOutcome
        aiTool: string | null
        mcpServerId: string | null
        connectorName: string | null
        toolName: string | null
        durationMs: number | null
      }[]
    >`
      ${baseCte}
      SELECT at, outcome, "aiTool", "mcpServerId", "connectorName", "toolName", "durationMs"
      FROM base_calls
      WHERE 1 = 1 ${whereClause}
      ORDER BY at DESC
      LIMIT ${pagination.limit} OFFSET ${pagination.offset}
    `,
    prisma.$queryRaw<{ total: bigint }[]>`
      ${baseCte}
      SELECT COUNT(*)::bigint AS total
      FROM base_calls
      WHERE 1 = 1 ${whereClause}
    `,
    prisma.$queryRaw<{ slug: string; name: string }[]>`
      ${baseCte}
      SELECT "mcpServerId" AS slug, MAX("connectorName") AS name
      FROM base_calls
      WHERE "mcpServerId" IS NOT NULL
      GROUP BY "mcpServerId"
      ORDER BY MAX("connectorName") ASC
    `,
    prisma.$queryRaw<{ client: string; name: string }[]>`
      ${baseCte}
      SELECT "clientKey" AS client, COALESCE(MAX("aiTool"), "clientKey") AS name
      FROM base_calls
      WHERE "clientKey" IS NOT NULL
      GROUP BY "clientKey"
      ORDER BY COALESCE(MAX("aiTool"), "clientKey") ASC
    `,
  ])

  return {
    rows: rows.map((r) => ({
      at: r.at.toISOString(),
      outcome: r.outcome,
      aiTool: r.aiTool,
      mcpServerId: r.mcpServerId,
      connectorName: r.connectorName,
      toolName: r.toolName,
      durationMs: r.durationMs,
    })),
    total: Number(countRows[0]?.total ?? 0n),
    limit: pagination.limit,
    offset: pagination.offset,
    facets: {
      connectors: connectorFacets,
      aiTools: aiToolFacets,
    },
    window: {
      from: window.from.toISOString(),
      to: window.to.toISOString(),
      retentionDays: window.retentionDays,
    },
  }
}
