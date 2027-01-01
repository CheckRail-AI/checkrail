import { Hono } from 'hono'
import { z } from 'zod'
import { SKILL_PACKS_SERVER_ID } from '@checkrail-ai/manifest-schema'
import { policyStore } from '@checkrail-ai/database/governance'
import { offByDefault, policyLabel, policySummary } from '@checkrail-ai/mcp-governance'
import { loadToolPolicy, toPolicyRule } from '@checkrail-ai/mcp-governance/policy-store'
import { API_KEY_CLIENT_ID, API_KEY_CLIENT_NAME } from '@checkrail-ai/mcp-governance/api-key'
import { getActivity, getMemberActivityPage, loadOrgRetentionDays, parseAnalyticsWindow } from '../analytics/index.js'
import { prisma } from '../db.js'
import { env } from '../env.js'
import { decisionCount, loadToolChanges } from '../lib/tool-changes.js'
import { googleWorkspaceDomain } from '../lib/auto-join.js'
import { listOrgDomains } from '../lib/org-domain.js'
import { CONTROL_PLANE_SCOPES, CHECKRAIL_MCP_SERVER_ID, CHECKRAIL_READ_SCOPE } from '../lib/mcp-oauth.js'
import { checkrailAccessSummary, visibleTools } from '../mcp/server.js'
import { requireMember, requireProductRole } from '../middleware/session.js'
import { connectorIcon } from '../marketplace/catalog.js'
import { loadMemberServers } from '../sync/member-sync.js'

/**
 * Home, the live map: AI tools → CheckRail → connectors with today's
 * counts per outcome, and what needs an admin now. Metadata only.
 */
export const home = new Hono()

home.use('/v1/home', requireMember(), requireProductRole('admin'))

const label = (u: { name: string | null; email: string | null } | null | undefined) => u?.name || u?.email || 'Someone'

home.get('/v1/home', async (c) => {
  const { organizationId } = c.get('member')
  // The design's "Last 24 hours": a rolling window, not since midnight.
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000)
  const window = { organizationId, startedAt: { gte: since } }
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
  const [
    byStatus,
    byClient,
    byServer,
    laptop,
    connectors,
    notApproved,
    openRequests,
    reviews,
    toolChanges,
    grants,
    allowlist,
    rules,
    linked,
    unannotated,
    activeMembers,
    ssoProvider,
    disabled,
    week,
    workspace,
  ] = await Promise.all([
    prisma.invocationEvent.groupBy({ by: ['status'], where: window, _count: { _all: true } }),
    prisma.invocationEvent.groupBy({ by: ['oauthClientId', 'clientTarget'], where: { ...window, deviceId: null }, _count: { _all: true } }),
    prisma.invocationEvent.groupBy({ by: ['mcpServerId', 'status'], where: window, _count: { _all: true } }),
    // Laptop calls (CheckRail Agent): the Device is set.
    prisma.invocationEvent.groupBy({ by: ['clientTarget'], where: { ...window, deviceId: { not: null } }, _count: { _all: true } }),
    prisma.mcpServer.findMany({
      where: { organizationId, status: { not: 'disabled' } },
      select: { slug: true, name: true, status: true, createdByMemberId: true, createdByActorType: true },
    }),
    prisma.auditLog.count({ where: { organizationId, action: 'agent_client.refused', createdAt: { gte: since } } }),
    prisma.agentClientAccessRequest.findMany({ where: { organizationId, openKey: { not: null } }, include: { entry: true }, orderBy: { createdAt: 'asc' } }),
    prisma.reviewRequest.findMany({
      where: { organizationId, status: 'pending', parentReviewRequestId: null },
      orderBy: { createdAt: 'asc' },
      take: 5,
      select: { id: true, artifactType: true, mcpServerId: true, submittedByMemberId: true, bundleVersionId: true, skillPackVersionId: true },
    }),
    loadToolChanges(organizationId),
    prisma.mcpClientGrant.groupBy({ by: ['oauthClientId', 'memberId'], where: { organizationId, kind: 'gateway', revokedAt: null } }),
    prisma.agentClientAllowlistEntry.groupBy({ by: ['status'], where: { organizationId }, _count: { _all: true } }),
    prisma.toolPolicyRule.findMany({ where: { organizationId } }).then((rows) => rows.map(toPolicyRule)),
    prisma.linkedAccount.groupBy({ by: ['appId'], where: { organizationId, revokedAt: null }, _count: { _all: true } }),
    prisma.mcpToolCatalogEntry.findMany({
      where: { organizationId, retiredAt: null, readOnlyHint: null, destructiveHint: null },
      select: { id: true, mcpServerId: true, toolName: true },
    }),
    prisma.member.count({ where: { organizationId, active: true } }),
    prisma.ssoProvider.findFirst({ where: { organizationId }, select: { issuer: true } }),
    prisma.mcpServer.findMany({ where: { organizationId, status: 'disabled' }, select: { slug: true } }).then((rows) => new Set(rows.map((r) => r.slug))),
    prisma.invocationEvent.groupBy({ by: ['memberId', 'status'], where: { organizationId, startedAt: { gte: weekAgo } }, _count: { _all: true } }),
    listOrgDomains(prisma, organizationId).then(({ domains }) =>
      googleWorkspaceDomain(organizationId, domains.filter((d) => d.verified).map((d) => d.domain)),
    ),
  ])
  const statusCount = (s: string) => byStatus.find((r) => r.status === s)?._count._all ?? 0
  const clientIds = [...new Set([...byClient.flatMap((r) => (r.oauthClientId ? [r.oauthClientId] : [])), ...grants.map((g) => g.oauthClientId)])]
  const memberIds = [
    ...new Set([
      ...openRequests.map((r) => r.memberId),
      ...reviews.map((r) => r.submittedByMemberId),
      ...connectors.flatMap((cn) => (cn.createdByMemberId ? [cn.createdByMemberId] : [])),
    ]),
  ]
  const [clients, members, apps, reviewedTools] = await Promise.all([
    prisma.mcpOAuthClient.findMany({ where: { clientId: { in: clientIds } }, select: { clientId: true, clientName: true } }),
    prisma.member.findMany({ where: { organizationId, id: { in: memberIds } }, select: { id: true, user: { select: { name: true, email: true } } } }),
    prisma.upstreamOAuthApp.findMany({ where: { organizationId }, select: { id: true, mcpServerId: true } }),
    prisma.mcpToolCatalogChange.findMany({
      where: { organizationId, afterEntryId: { in: unannotated.map((t) => t.id) }, acknowledgedAt: { not: null } },
      select: { afterEntryId: true },
    }),
  ])
  const nameOf = new Map(clients.map((cl) => [cl.clientId, cl.clientName]))
  nameOf.set(API_KEY_CLIENT_ID, API_KEY_CLIENT_NAME)
  const memberName = (id: string | null) => label(members.find((m) => m.id === id)?.user)

  // AI tools: hosted (Org endpoint) calls in the window, with how many Members have connected each.
  const aiTools = new Map<string, { client: string; name: string; calls: number; members: number }>()
  const row = (client: string) =>
    aiTools.get(client) ?? aiTools.set(client, { client, name: nameOf.get(client) || client, calls: 0, members: 0 }).get(client)!
  for (const r of byClient) row(r.oauthClientId ?? r.clientTarget ?? 'unknown').calls += r._count._all
  for (const g of grants) row(g.oauthClientId).members += 1

  const requested = new Map<string, { entryId: string; name: string; tried: number }>()
  for (const r of openRequests) {
    const entry = requested.get(r.entryId) ?? { entryId: r.entryId, name: r.entry.label ?? r.entry.value, tried: 0 }
    entry.tried += 1
    requested.set(r.entryId, entry)
  }

  const linkedBy = new Map(apps.map((a) => [a.mcpServerId, linked.find((l) => l.appId === a.id)?._count._all ?? 0]))
  const named = new Set(rules.filter((r) => r.selectorKind === 'name').map((r) => `${r.mcpServerId}/${r.toolName}`))
  // Reviewed on the Changes tab, or waiting there: not asked a second time here.
  const covered = new Set([
    ...reviewedTools.map((r) => r.afterEntryId),
    ...[...toolChanges.values()].flat().flatMap((ch) => (ch.needsDecision ? [ch.afterId] : [])),
  ])
  const undecided = new Map<string, number>()
  for (const t of unannotated) {
    if (!named.has(`${t.mcpServerId}/${t.toolName}`) && !covered.has(t.id)) undecided.set(t.mcpServerId, (undecided.get(t.mcpServerId) ?? 0) + 1)
  }
  const nameOfConnector = (slug: string) => connectors.find((cn) => cn.slug === slug)?.name ?? slug
  // SkillPack reads (ADR-0032) count as calls, but there is no connector to show for them.
  const slugs = new Set([...connectors.map((cn) => cn.slug), ...byServer.map((r) => r.mcpServerId).filter((id) => id !== SKILL_PACKS_SERVER_ID)])
  const recent = await getActivity(organizationId, { from: since, to: new Date(), retentionDays: 1 }, {}, 5)
  const connectorReviews = reviews.filter((r) => r.mcpServerId)
  const issuer = ssoProvider?.issuer

  return c.json({
    since: since.toISOString(),
    totals: {
      calls: byStatus.reduce((n, r) => n + r._count._all, 0),
      allowed: statusCount('ok') + statusCount('error'),
      errors: statusCount('error'),
      denied: statusCount('denied'),
      notLinked: statusCount('not_linked'),
      notApproved,
    },
    // The last 7 days, for the welcome on Home.
    week: {
      calls: week.reduce((n, r) => n + r._count._all, 0),
      denied: week.filter((r) => r.status === 'denied').reduce((n, r) => n + r._count._all, 0),
      people: new Set(week.map((r) => r.memberId)).size,
    },
    members: {
      active: activeMembers,
      sso: issuer ? (URL.canParse(issuer) ? new URL(issuer).hostname : issuer) : workspace ? 'Google Workspace' : null,
    },
    aiTools: [...aiTools.values()].sort((a, b) => b.calls - a.calls || b.members - a.members),
    allowedAiTools: allowlist.find((a) => a.status === 'allowed')?._count._all ?? 0,
    requested: [...requested.values()],
    laptop: {
      calls: laptop.reduce((n, r) => n + r._count._all, 0),
      clients: laptop.map((r) => r.clientTarget ?? 'unknown'),
    },
    policy: { rules: rules.length },
    linkedAccounts: linked.reduce((n, r) => n + r._count._all, 0),
    lastCall: recent.find((r) => r.toolName) ?? null,
    connectors: [...slugs]
      .map((slug) => {
        const cn = connectors.find((x) => x.slug === slug)
        return {
          slug,
          name: cn?.name ?? slug,
          status: cn?.status ?? null,
          calls: byServer.filter((r) => r.mcpServerId === slug).reduce((n, r) => n + r._count._all, 0),
          denied: byServer.find((r) => r.mcpServerId === slug && r.status === 'denied')?._count._all ?? 0,
          linked: linkedBy.get(slug) ?? 0,
          policy: policyLabel(rules, slug),
          submittedBy: cn?.status === 'in_review' ? (cn.createdByActorType === 'agent' ? 'an AI tool' : memberName(cn.createdByMemberId)) : null,
        }
      })
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
    needsYou: {
      aiToolRequests: openRequests.length,
      reviews: connectorReviews.map((r) => ({ id: r.id, title: `${nameOfConnector(r.mcpServerId!)} connector is waiting for review`, submittedBy: memberName(r.submittedByMemberId) })),
      otherReviews: reviews.length - connectorReviews.length,
      // One row per connector. A disabled one serves nobody, so its changes wait until it is back.
      toolChanges: [...toolChanges]
        .filter(([slug]) => !disabled.has(slug))
        .map(([slug, changes]) => ({
          slug,
          name: nameOfConnector(slug),
          decisions: decisionCount(changes),
          // Set when the first listing is all there is to decide.
          firstSeen: changes.some((ch) => ch.needsDecision && !ch.firstSeen) ? 0 : changes.filter((ch) => ch.firstSeen).length,
        }))
        .filter((r) => r.decisions > 0)
        .sort((a, b) => b.decisions - a.decisions || a.name.localeCompare(b.name)),
      unannotated: [...undecided].map(([slug, count]) => ({ slug, name: nameOfConnector(slug), count })),
    },
    recent,
  })
})

home.use('/v1/me/access', requireMember())

/**
 * My access, any Member: what my AI tools can reach and may do, the AI
 * tools I have connected, the approved ones I could connect, and my own recent
 * calls. Linked accounts and requests have their own /v1/me endpoints.
 */
home.get('/v1/me/access', async (c) => {
  const { organizationId, memberId, productRoles } = c.get('member')
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { slug: true, name: true } })
  // The seeded CheckRail Admins entry gives way to the built-in row below, as on the Org endpoint (ADR-0023).
  const servers = ((await loadMemberServers(organizationId, memberId)) ?? []).filter(
    (s) => s.transport !== 'stdio' && s.url && s.id !== CHECKRAIL_MCP_SERVER_ID,
  )
  const ids = servers.map((s) => s.id)
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
  const [policy, catalog, apps, grants, approved, recent] = await Promise.all([
    // No particular AI tool: what any approved AI tool of mine may do here.
    loadToolPolicy(policyStore, { organizationId, memberId, caller: null }),
    prisma.mcpToolCatalogEntry.findMany({
      where: { organizationId, mcpServerId: { in: ids }, retiredAt: null },
      select: { mcpServerId: true, toolName: true, readOnlyHint: true, destructiveHint: true },
    }),
    prisma.upstreamOAuthApp.findMany({
      where: { organizationId, mcpServerId: { in: ids } },
      include: { linkedAccounts: { where: { memberId, revokedAt: null }, select: { id: true } } },
    }),
    prisma.mcpClientGrant.findMany({
      where: { organizationId, memberId, revokedAt: null, expiresAt: { gt: new Date() } },
      include: { oauthClient: { select: { clientName: true } } },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.agentClientAllowlistEntry.findMany({
      where: { organizationId, status: 'allowed', teamIds: { isEmpty: true } },
      select: { kind: true, value: true, label: true },
      orderBy: { createdAt: 'asc' },
    }),
    getActivity(organizationId, { from: weekAgo, to: new Date(), retentionDays: 7 }, { memberId }, 5),
  ])
  const appBy = new Map(apps.map((a) => [a.mcpServerId, a]))
  const checkrailRole = checkrailAccessSummary(productRoles)
  const checkrailTools = visibleTools({ productRoles, scopes: [...CONTROL_PLANE_SCOPES] }).map((t) => ({
    name: t.name,
    annotations: { readOnlyHint: t.scope === CHECKRAIL_READ_SCOPE },
  }))
  const checkrailPolicy = policySummary(policy.rules, CHECKRAIL_MCP_SERVER_ID, policy.subject, checkrailTools)
  const [me, lastCalls] = await Promise.all([
    prisma.member.findUniqueOrThrow({
      where: { id: memberId },
      select: { user: { select: { name: true, email: true, teammembers: { where: { team: { organizationId } }, select: { team: { select: { name: true } } } } } } },
    }),
    prisma.invocationEvent.groupBy({ by: ['grantId'], where: { organizationId, memberId, grantId: { in: grants.map((g) => g.id) } }, _max: { startedAt: true } }),
  ])
  return c.json({
    member: { name: me.user.name, email: me.user.email, teams: me.user.teammembers.map((t) => t.team.name) },
    orgName: org.name,
    orgEndpoint: env.gatewayUrl ? `${env.gatewayUrl}/org/${org.slug}/mcp` : null,
    connectors: servers.map((server) => {
      const tools = catalog
        .filter((t) => t.mcpServerId === server.id)
        .map((t) => ({ name: t.toolName, offByDefault: offByDefault(server.url, t.toolName), annotations: { readOnlyHint: t.readOnlyHint ?? undefined, destructiveHint: t.destructiveHint ?? undefined } }))
      const app = appBy.get(server.id)
      return {
        slug: server.id,
        name: server.displayName ?? server.id,
        icon: connectorIcon({ slug: server.id, url: server.url }, env.connectorHostUrl),
        summary: policySummary(policy.rules, server.id, policy.subject, tools.length ? tools : null),
        signIn: server.auth?.type !== 'oauth' ? 'none' : !app ? 'not_configured' : app.linkedAccounts.length ? 'linked' : 'not_linked',
      }
    }).concat(
      checkrailRole
        ? [{
            slug: CHECKRAIL_MCP_SERVER_ID,
            name: 'CheckRail',
            icon: null,
            summary: checkrailPolicy === 'All tools allowed' ? checkrailRole : `${checkrailRole} · ${checkrailPolicy}`,
            signIn: 'none',
          }]
        : [],
    ),
    aiTools: grants.map((g) => ({
      grantId: g.id,
      name: g.oauthClient.clientName ?? g.clientTarget ?? g.oauthClientId,
      kind: g.kind,
      connectedAt: g.createdAt,
      lastCallAt: lastCalls.find((r) => r.grantId === g.id)?._max.startedAt ?? null,
    })),
    approvedAiTools: approved.map((e) => e.label ?? e.value),
    recent,
  })
})

home.use('/v1/me/activity', requireMember())

const emptyAsUndefined = (v: string | undefined) => (v && v.trim() !== '' ? v : undefined)

const memberActivityQuerySchema = z.object({
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  preset: z.string().optional(),
  q: z.string().trim().max(200).optional(),
  outcome: z.enum(['allowed', 'error', 'denied', 'not_linked', 'not_approved']).optional(),
  mcpServerId: z.string().min(1).max(255).optional(),
  client: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
})

/** Paginated, searchable MCP call log for the signed-in Member. */
home.get('/v1/me/activity', async (c) => {
  const { organizationId, memberId } = c.get('member')
  const parsed = memberActivityQuerySchema.safeParse({
    from: emptyAsUndefined(c.req.query('from')),
    to: emptyAsUndefined(c.req.query('to')),
    preset: emptyAsUndefined(c.req.query('preset')),
    q: emptyAsUndefined(c.req.query('q')),
    outcome: emptyAsUndefined(c.req.query('outcome')),
    mcpServerId: emptyAsUndefined(c.req.query('mcpServerId')),
    client: emptyAsUndefined(c.req.query('client')),
    limit: emptyAsUndefined(c.req.query('limit')),
    offset: emptyAsUndefined(c.req.query('offset')),
  })
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const retentionDays = await loadOrgRetentionDays(prisma, organizationId)
  const window = parseAnalyticsWindow(
    { from: parsed.data.from, to: parsed.data.to, preset: parsed.data.preset ?? '7d' },
    retentionDays,
  )
  const page = await getMemberActivityPage(
    organizationId,
    memberId,
    window,
    {
      q: parsed.data.q,
      outcome: parsed.data.outcome,
      mcpServerId: parsed.data.mcpServerId,
      client: parsed.data.client,
    },
    { limit: parsed.data.limit, offset: parsed.data.offset },
  )
  return c.json(page)
})
