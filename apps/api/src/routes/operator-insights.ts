import { Hono } from 'hono'
import { prisma } from '../db.js'
import { getUsageByTeam, getUsageSummary, loadOrgRetentionDays, parseAnalyticsWindow } from '../analytics/index.js'
import { activationSteps, attentionFlags, STALE_DEVICE_DAYS, type OrgSignals } from '../lib/operator-signals.js'
import { requirePlatformOperator } from '../middleware/operator.js'
import { loadEffectiveBudgetUsd, sumAiSpendMicros, utcMonthBounds } from '../lib/ai/budget.js'
import { env } from '../env.js'

/**
 * Read-only views of one tenant for Platform Operators (trial follow-up and support).
 * Counts, names, timestamps and statuses only: no prompts, arguments, secrets or
 * header values (ADR-0015, ADR-0020), and nothing here writes.
 */
export const operatorInsights = new Hono()

operatorInsights.use('/v1/operator/organizations/:id/*', requirePlatformOperator())

const DAY_MS = 86_400_000
const daysAgo = (days: number, now = new Date()) => new Date(now.getTime() - days * DAY_MS)
const iso = (d: Date | null | undefined) => d?.toISOString() ?? null

/** The org, or a 404 for every tab so a mistyped id never renders an empty tenant. */
operatorInsights.use('/v1/operator/organizations/:id/*', async (c, next) => {
  const org = await prisma.organization.findUnique({ where: { id: c.req.param('id') }, select: { id: true } })
  if (!org) return c.json({ error: 'not_found' }, 404)
  await next()
})

async function window30d(orgId: string) {
  return parseAnalyticsWindow({ preset: '30d' }, await loadOrgRetentionDays(prisma, orgId))
}

async function memberEmails(orgId: string, ids: string[]) {
  const rows = ids.length
    ? await prisma.member.findMany({
        where: { organizationId: orgId, id: { in: ids } },
        include: { user: { select: { email: true } } },
      })
    : []
  return new Map(rows.map((m) => [m.id, m.user.email]))
}

operatorInsights.get('/v1/operator/organizations/:id/overview', async (c) => {
  const orgId = c.req.param('id')
  const now = new Date()
  const window = await window30d(orgId)

  const [
    commercial, members, invites, devices, teams, connectorStatus, grants, linkedAccounts, bundles, assignments,
    reviews, oldestReview, settings, openRequests, rules, unacked, calls7d, activeCallers, lastCall, summary, lastSignIn,
  ] = await Promise.all([
    prisma.organizationCommercial.findUnique({ where: { organizationId: orgId } }),
    prisma.member.findMany({ where: { organizationId: orgId }, select: { role: true, active: true } }),
    prisma.invitation.findMany({ where: { organizationId: orgId, status: 'pending' }, select: { expiresAt: true } }),
    prisma.device.findMany({
      where: { organizationId: orgId },
      select: { lastSeenAt: true, revokedAt: true, createdAt: true },
    }),
    prisma.team.count({ where: { organizationId: orgId } }),
    prisma.mcpServer.groupBy({ by: ['status'], where: { organizationId: orgId }, _count: true }),
    prisma.mcpClientGrant.findMany({
      where: { organizationId: orgId, revokedAt: null, expiresAt: { gt: now } },
      select: { oauthClientId: true, memberId: true },
    }),
    prisma.linkedAccount.count({ where: { organizationId: orgId } }),
    prisma.bundle.count({ where: { organizationId: orgId, archivedAt: null } }),
    prisma.syncAssignment.count({ where: { organizationId: orgId } }),
    prisma.reviewRequest.count({ where: { organizationId: orgId, status: 'pending', parentReviewRequestId: null } }),
    prisma.reviewRequest.aggregate({
      where: { organizationId: orgId, status: 'pending', parentReviewRequestId: null },
      _min: { createdAt: true },
    }),
    prisma.organizationSettings.findUnique({ where: { organizationId: orgId } }),
    prisma.agentClientAccessRequest.count({ where: { organizationId: orgId, decidedAt: null } }),
    prisma.toolPolicyRule.groupBy({ by: ['effect'], where: { organizationId: orgId }, _count: true }),
    prisma.mcpToolCatalogChange.count({ where: { organizationId: orgId, acknowledgedAt: null } }),
    prisma.invocationEvent.count({ where: { organizationId: orgId, startedAt: { gte: daysAgo(7, now) } } }),
    prisma.invocationEvent.groupBy({ by: ['memberId'], where: { organizationId: orgId, startedAt: { gte: daysAgo(7, now) } } }),
    prisma.invocationEvent.aggregate({ where: { organizationId: orgId }, _max: { startedAt: true } }),
    getUsageSummary(orgId, window),
    prisma.session.aggregate({ where: { user: { members: { some: { organizationId: orgId, active: true } } } }, _max: { createdAt: true } }),
  ])

  const activeMembers = members.filter((m) => m.active).length
  const liveDevices = devices.filter((d) => !d.revokedAt)
  const staleBefore = daysAgo(STALE_DEVICE_DAYS, now)
  const statusCount = (s: string) => connectorStatus.find((r) => r.status === s)?._count ?? 0

  const signals: OrgSignals = {
    now,
    status: commercial?.status ?? 'trial',
    trialEndsAt: commercial?.trialEndsAt ?? null,
    seatLimit: commercial?.seatLimit ?? 0,
    checkrailAgent: commercial?.checkrailAgent ?? true,
    activeMembers,
    pendingInvites: invites.filter((i) => i.expiresAt > now).length,
    expiredInvites: invites.filter((i) => i.expiresAt <= now).length,
    activeDevices: liveDevices.length,
    staleDevices: liveDevices.filter((d) => (d.lastSeenAt ?? d.createdAt) < staleBefore).length,
    enabledConnectors: statusCount('enabled'),
    connectorsNeedingSetup: statusCount('draft') + statusCount('in_review'),
    connectedAiTools: new Set(grants.map((g) => g.oauthClientId)).size,
    calls7d,
    calls30d: summary.totalInvocations,
    errorRate30d: summary.errorRate,
    pendingReviews: reviews,
    oldestPendingReviewAt: oldestReview._min.createdAt,
    openAccessRequests: openRequests,
    unackedCatalogChanges: unacked,
  }

  return c.json({
    attention: attentionFlags(signals),
    activation: activationSteps(signals),
    stats: {
      members: { active: activeMembers, deactivated: members.length - activeMembers, admins: members.filter((m) => m.active && m.role !== 'member').length, pendingInvites: signals.pendingInvites, seatLimit: signals.seatLimit },
      lastSignInAt: iso(lastSignIn._max.createdAt),
      teams,
      devices: { active: liveDevices.length, seenLast7d: liveDevices.filter((d) => d.lastSeenAt && d.lastSeenAt >= daysAgo(7, now)).length, stale: signals.staleDevices },
      connectors: { enabled: signals.enabledConnectors, needingSetup: signals.connectorsNeedingSetup, linkedAccounts },
      aiTools: { connected: signals.connectedAiTools, allowlistEnabled: settings?.agentClientAllowlistEnabled ?? false, openRequests: openRequests, membersConnected: new Set(grants.map((g) => g.memberId)).size },
      catalog: { bundles, assignments, pendingReviews: reviews },
      policies: { allow: rules.find((r) => r.effect === 'allow')?._count ?? 0, deny: rules.find((r) => r.effect === 'deny')?._count ?? 0, unackedCatalogChanges: unacked },
      usage: {
        calls7d,
        calls30d: summary.totalInvocations,
        activeMembers7d: activeCallers.length,
        errorRate30d: summary.errorRate,
        denied30d: summary.deniedCount,
        notLinked30d: summary.notLinkedCount,
        lastCallAt: iso(lastCall._max.startedAt),
        dailyTrend: summary.dailyTrend,
      },
    },
  })
})

/** Members with when they last signed in and last made an MCP call. */
operatorInsights.get('/v1/operator/organizations/:id/members-activity', async (c) => {
  const orgId = c.req.param('id')
  const window = await window30d(orgId)
  const members = await prisma.member.findMany({ where: { organizationId: orgId }, select: { id: true, userId: true } })
  const [signIns, calls, devices] = await Promise.all([
    prisma.session.groupBy({ by: ['userId'], where: { userId: { in: members.map((m) => m.userId) } }, _max: { createdAt: true } }),
    prisma.invocationEvent.groupBy({
      by: ['memberId'],
      where: { organizationId: orgId, startedAt: { gte: window.from } },
      _count: true,
      _max: { startedAt: true },
    }),
    prisma.device.groupBy({ by: ['memberId'], where: { organizationId: orgId, revokedAt: null }, _count: true }),
  ])
  const signIn = new Map(signIns.map((r) => [r.userId, r._max.createdAt]))
  const call = new Map(calls.map((r) => [r.memberId, r]))
  const device = new Map(devices.map((r) => [r.memberId, r._count]))
  return c.json({
    members: members.map((m) => ({
      memberId: m.id,
      lastSignInAt: iso(signIn.get(m.userId)),
      calls30d: call.get(m.id)?._count ?? 0,
      lastCallAt: iso(call.get(m.id)?._max.startedAt),
      devices: device.get(m.id) ?? 0,
    })),
  })
})

operatorInsights.get('/v1/operator/organizations/:id/teams', async (c) => {
  const orgId = c.req.param('id')
  const window = await window30d(orgId)
  const [teams, access, assignments, rules, usage] = await Promise.all([
    prisma.team.findMany({
      where: { organizationId: orgId },
      select: { id: true, name: true, createdAt: true, _count: { select: { teammembers: true } } },
      orderBy: { name: 'asc' },
    }),
    prisma.mcpServerAccess.groupBy({ by: ['targetId'], where: { organizationId: orgId, targetType: 'team' }, _count: true }),
    prisma.syncAssignment.groupBy({ by: ['targetId'], where: { organizationId: orgId, targetType: 'team' }, _count: true }),
    prisma.toolPolicyRule.groupBy({ by: ['subjectId'], where: { organizationId: orgId, subjectKind: 'team' }, _count: true }),
    getUsageByTeam(orgId, window),
  ])
  const accessBy = new Map(access.map((r) => [r.targetId, r._count]))
  const assignmentsBy = new Map(assignments.map((r) => [r.targetId, r._count]))
  const rulesBy = new Map(rules.map((r) => [r.subjectId, r._count]))
  return c.json({
    teams: teams.map((t) => ({
      id: t.id,
      name: t.name,
      createdAt: t.createdAt.toISOString(),
      members: t._count.teammembers,
      connectors: accessBy.get(t.id) ?? 0,
      assignments: assignmentsBy.get(t.id) ?? 0,
      policyRules: rulesBy.get(t.id) ?? 0,
      calls30d: usage.teams.find((u) => u.teamId === t.id)?.invocations ?? 0,
    })),
  })
})

operatorInsights.get('/v1/operator/organizations/:id/devices', async (c) => {
  const orgId = c.req.param('id')
  const devices = await prisma.device.findMany({
    where: { organizationId: orgId },
    orderBy: [{ lastSeenAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
    take: 200,
  })
  const emails = await memberEmails(orgId, [...new Set(devices.map((d) => d.memberId))])
  return c.json({
    staleAfterDays: STALE_DEVICE_DAYS,
    devices: devices.map((d) => ({
      id: d.id,
      hostname: d.hostname,
      os: d.os,
      agentVersion: d.agentVersion,
      memberEmail: emails.get(d.memberId) ?? null,
      lastSeenAt: iso(d.lastSeenAt),
      enrolledAt: d.createdAt.toISOString(),
      consentedAt: iso(d.consentAt),
      revokedAt: iso(d.revokedAt),
    })),
  })
})

operatorInsights.get('/v1/operator/organizations/:id/connectors', async (c) => {
  const orgId = c.req.param('id')
  const window = await window30d(orgId)
  const [servers, apps, calls, tools, changes] = await Promise.all([
    prisma.mcpServer.findMany({ where: { organizationId: orgId }, include: { access: true }, orderBy: { createdAt: 'asc' } }),
    prisma.upstreamOAuthApp.findMany({ where: { organizationId: orgId }, select: { mcpServerId: true, _count: { select: { linkedAccounts: true } } } }),
    prisma.invocationEvent.groupBy({
      by: ['mcpServerId', 'status'],
      where: { organizationId: orgId, startedAt: { gte: window.from } },
      _count: true,
      _max: { startedAt: true },
    }),
    prisma.mcpToolCatalogEntry.groupBy({ by: ['mcpServerId'], where: { organizationId: orgId, retiredAt: null }, _count: true }),
    prisma.mcpToolCatalogChange.groupBy({ by: ['mcpServerId'], where: { organizationId: orgId, acknowledgedAt: null }, _count: true }),
  ])
  return c.json({
    connectors: servers.map((s) => {
      const rows = calls.filter((r) => r.mcpServerId === s.slug)
      const last = rows.map((r) => r._max.startedAt).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0]
      let host: string | null = null
      try {
        host = new URL(s.url).host // host only: a path or query can carry a token
      } catch {}
      return {
        id: s.id,
        slug: s.slug,
        name: s.name,
        host,
        status: s.status,
        transport: s.transport,
        authType: s.authType,
        createdBy: s.createdByActorType,
        access: s.access.some((a) => a.targetType === 'all_members') ? 'all members' : s.access.length === 0 ? 'no one yet' : `${s.access.length} team${s.access.length === 1 ? '' : 's'}`,
        linkedAccounts: apps.find((a) => a.mcpServerId === s.slug)?._count.linkedAccounts ?? 0,
        tools: tools.find((t) => t.mcpServerId === s.slug)?._count ?? 0,
        unackedChanges: changes.find((t) => t.mcpServerId === s.slug)?._count ?? 0,
        calls30d: rows.reduce((n, r) => n + r._count, 0),
        errors30d: rows.filter((r) => r.status === 'error').reduce((n, r) => n + r._count, 0),
        lastCallAt: iso(last),
        enabledAt: iso(s.enabledAt),
      }
    }),
  })
})

operatorInsights.get('/v1/operator/organizations/:id/ai-tools', async (c) => {
  const orgId = c.req.param('id')
  const window = await window30d(orgId)
  const now = new Date()
  const [settings, entries, requests, grants, summary] = await Promise.all([
    prisma.organizationSettings.findUnique({ where: { organizationId: orgId } }),
    prisma.agentClientAllowlistEntry.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: 'asc' } }),
    prisma.agentClientAccessRequest.findMany({
      where: { organizationId: orgId, decidedAt: null },
      include: { entry: { select: { label: true, value: true } } },
      orderBy: { createdAt: 'asc' },
      take: 50,
    }),
    prisma.mcpClientGrant.findMany({
      where: { organizationId: orgId, revokedAt: null, expiresAt: { gt: now } },
      select: { oauthClientId: true, memberId: true, oauthClient: { select: { clientName: true } } },
    }),
    getUsageSummary(orgId, window),
  ])

  // One row per AI tool: who connected it, and what it did in the window.
  const tools = new Map<string, { client: string; name: string | null; verified: boolean; members: Set<string>; calls: number; errorRate: number }>()
  const row = (client: string) => {
    let r = tools.get(client)
    if (!r) tools.set(client, (r = { client, name: null, verified: false, members: new Set(), calls: 0, errorRate: 0 }))
    return r
  }
  for (const g of grants) {
    const r = row(g.oauthClientId)
    r.name = g.oauthClient.clientName
    r.verified = true
    r.members.add(g.memberId)
  }
  for (const u of summary.byClient) {
    if (!u.client) continue
    const r = row(u.client)
    r.name ??= u.clientName
    r.verified ||= u.verified
    r.calls = u.count
    r.errorRate = u.errorRate
  }

  const emails = await memberEmails(orgId, [...new Set(requests.map((r) => r.memberId))])
  return c.json({
    allowlistEnabled: settings?.agentClientAllowlistEnabled ?? false,
    tools: [...tools.values()]
      .map((t) => ({ client: t.client, name: t.name, verified: t.verified, members: t.members.size, calls30d: t.calls, errorRate: t.errorRate }))
      .sort((a, b) => b.calls30d - a.calls30d || b.members - a.members),
    allowlist: entries.map((e) => ({ id: e.id, kind: e.kind, value: e.value, label: e.label, status: e.status, teams: e.teamIds.length })),
    openRequests: requests.map((r) => ({
      id: r.id,
      tool: r.entry.label ?? r.entry.value,
      memberEmail: emails.get(r.memberId) ?? null,
      requestedAt: r.createdAt.toISOString(),
    })),
  })
})

operatorInsights.get('/v1/operator/organizations/:id/policies', async (c) => {
  const orgId = c.req.param('id')
  const [rules, teams, changes] = await Promise.all([
    prisma.toolPolicyRule.findMany({ where: { organizationId: orgId }, orderBy: [{ mcpServerId: 'asc' }, { createdAt: 'asc' }] }),
    prisma.team.findMany({ where: { organizationId: orgId }, select: { id: true, name: true } }),
    prisma.mcpToolCatalogChange.findMany({
      where: { organizationId: orgId, acknowledgedAt: null },
      orderBy: { detectedAt: 'desc' },
      take: 50,
    }),
  ])
  const teamName = new Map(teams.map((t) => [t.id, t.name]))
  return c.json({
    rules: rules.map((r) => ({
      id: r.id,
      server: r.mcpServerId,
      selector: r.selectorKind === 'name' ? r.toolName : r.selectorKind,
      subject: r.subjectKind === 'team' ? `team: ${teamName.get(r.subjectId) ?? 'deleted team'}` : r.subjectKind === 'agent_client' ? 'one AI tool' : 'all members',
      effect: r.effect,
      reason: r.reason,
      createdAt: r.createdAt.toISOString(),
    })),
    unacknowledgedChanges: changes.map((ch) => ({
      id: ch.id,
      server: ch.mcpServerId,
      tool: ch.toolName,
      change: ch.changeType,
      detectedAt: ch.detectedAt.toISOString(),
    })),
  })
})

/** What the org did lately, and what has been done to it (operator actions included). */
operatorInsights.get('/v1/operator/organizations/:id/activity', async (c) => {
  const orgId = c.req.param('id')
  const window = await window30d(orgId)
  const [summary, audit] = await Promise.all([
    getUsageSummary(orgId, window),
    prisma.auditLog.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: 'desc' }, take: 50 }),
  ])
  return c.json({
    window: summary.window,
    totals: {
      calls: summary.totalInvocations,
      errorRate: summary.errorRate,
      denied: summary.deniedCount,
      notLinked: summary.notLinkedCount,
      notApproved: summary.notApprovedCount,
      p95LatencyMs: summary.p95LatencyMs,
    },
    dailyTrend: summary.dailyTrend,
    topTools: summary.topTools,
    // Metadata is left out: it is free-form and not needed to see what happened.
    audit: audit.map((a) => ({
      id: a.id,
      action: a.action,
      actorType: a.actorType,
      targetType: a.targetType,
      createdAt: a.createdAt.toISOString(),
    })),
  })
})

/** AI Assist (TypeSafe Jev, ADR-0030) for one org: settings, this month against its budget, and recent months. */
operatorInsights.get('/v1/operator/organizations/:id/ai', async (c) => {
  const orgId = c.req.param('id')
  const now = new Date()
  const { from, to } = utcMonthBounds(now)
  const months = Array.from({ length: 6 }, (_, i) => utcMonthBounds(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))))
  const [settings, budget, rows, history] = await Promise.all([
    prisma.organizationSettings.findUnique({ where: { organizationId: orgId } }),
    loadEffectiveBudgetUsd(orgId),
    prisma.aiUsageEvent.groupBy({
      by: ['feature', 'status'],
      where: { organizationId: orgId, createdAt: { gte: from, lt: to } },
      _count: { _all: true },
      _sum: { costMicros: true, inputTokens: true },
    }),
    Promise.all(months.map(async (m) => ({ month: m.from.toISOString().slice(0, 7), spentUsd: (await sumAiSpendMicros(orgId, m.from, m.to)) / 1_000_000 }))),
  ])
  return c.json({
    aiEnabled: settings?.aiEnabled ?? false,
    aiFeatureFlags: settings?.aiFeatureFlags ?? {},
    typesafeConfigured: Boolean(env.typesafeApiKey),
    budget: {
      enforced: budget.enforced,
      /** null = the default (DEFAULT_AI_BUDGET_USD). */
      overrideUsd: settings?.aiMonthlyBudgetUsd != null ? Number(settings.aiMonthlyBudgetUsd) : null,
      effectiveUsd: budget.budgetUsd,
      spentUsd: budget.spentMicros / 1_000_000,
      overBudget: budget.overBudget,
    },
    thisMonth: rows.map((r) => ({
      feature: r.feature,
      status: r.status,
      calls: r._count._all,
      inputTokens: r._sum.inputTokens ?? 0,
      costUsd: (r._sum.costMicros ?? 0) / 1_000_000,
    })),
    history,
  })
})
