import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { evaluateToolPolicy, matchingRules, offByDefault, presetRules } from '@checkrail-ai/mcp-governance'
import { memberTeamIds, toPolicyRule } from '@checkrail-ai/mcp-governance/policy-store'
import { prisma } from '../db.js'
import { env } from '../env.js'
import { audit } from '../lib/audit.js'
import { requireMember, requireProductRole } from '../middleware/session.js'
import type { ToolPolicyRule } from '../generated/client.js'

/**
 * Tool policy rules (ADR-0021). Security and admin roles, in the admin UI
 * only: never a CheckRail MCP Server tool (ADR-0014). Every change is audited.
 * The chokepoints and `check` call the same pure evaluator from mcp-governance.
 */
export const toolPolicy = new Hono()

for (const path of ['/v1/tool-policy', '/v1/tool-policy/*']) {
  toolPolicy.use(path, requireMember(), requireProductRole('security'))
}

const trustedOrigin = (c: Context) => c.req.header('origin') === env.adminOrigin
const untrusted = (c: Context) => c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)

const serverId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)

const ruleBody = z
  .object({
    mcpServerId: serverId,
    selectorKind: z.enum(['name', 'readOnly', 'destructive', 'any']),
    toolName: z.string().min(1).max(255).optional(),
    subjectKind: z.enum(['all_members', 'team', 'agent_client']),
    subjectId: z.string().min(1).max(100).optional(),
    effect: z.enum(['allow', 'deny']),
    reason: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine((r) => (r.selectorKind === 'name') === Boolean(r.toolName), 'toolName is required for, and only for, a name selector')
  .refine((r) => (r.subjectKind === 'all_members') !== Boolean(r.subjectId), 'subjectId is required for a team or agent_client subject')

function view(row: ToolPolicyRule & { createdByName?: string | null }) {
  return {
    ...toPolicyRule(row),
    reason: row.reason,
    createdBy: { memberId: row.createdByMemberId, name: row.createdByName ?? null },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** A Team or allowlist entry named as a subject must be this org's. */
async function subjectExists(organizationId: string, kind: 'all_members' | 'team' | 'agent_client', id: string): Promise<boolean> {
  if (kind === 'all_members') return true
  if (kind === 'team') return Boolean(await prisma.team.findFirst({ where: { id, organizationId }, select: { id: true } }))
  return Boolean(await prisma.agentClientAllowlistEntry.findFirst({ where: { id, organizationId }, select: { id: true } }))
}

/** Who rules can name (Teams, active Members, allowed AI tools), for security reviewers who are not admins. */
toolPolicy.get('/v1/tool-policy/subjects', async (c) => {
  const { organizationId } = c.get('member')
  const [teams, members, agentClients] = await Promise.all([
    prisma.team.findMany({
      where: { organizationId },
      select: { id: true, name: true, _count: { select: { teammembers: true } } },
      orderBy: { name: 'asc' },
    }),
    prisma.member.findMany({
      where: { organizationId, active: true },
      select: { id: true, user: { select: { name: true, email: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.agentClientAllowlistEntry.findMany({
      where: { organizationId, status: 'allowed' },
      select: { id: true, kind: true, value: true, label: true },
      orderBy: { createdAt: 'asc' },
    }),
  ])
  return c.json({
    teams: teams.map((t) => ({ id: t.id, name: t.name, memberCount: t._count.teammembers })),
    members: members.map((m) => ({ id: m.id, name: m.user.name, email: m.user.email })),
    agentClients,
  })
})

toolPolicy.get('/v1/tool-policy/rules', async (c) => {
  const { organizationId } = c.get('member')
  const q = c.req.query()
  const rows = await prisma.toolPolicyRule.findMany({
    where: {
      organizationId,
      ...(q.mcpServerId ? { mcpServerId: q.mcpServerId } : {}),
      ...(q.subjectKind === 'all_members' || q.subjectKind === 'team' || q.subjectKind === 'agent_client' ? { subjectKind: q.subjectKind } : {}),
      ...(q.subjectId ? { subjectId: q.subjectId } : {}),
    },
    orderBy: [{ mcpServerId: 'asc' }, { createdAt: 'asc' }],
  })
  const creators = await prisma.member.findMany({
    where: { id: { in: rows.flatMap((r) => (r.createdByMemberId ? [r.createdByMemberId] : [])) }, organizationId },
    select: { id: true, user: { select: { name: true } } },
  })
  const names = new Map(creators.map((m) => [m.id, m.user.name]))
  return c.json({
    rules: rows.map((r) => view({ ...r, createdByName: r.createdByMemberId ? names.get(r.createdByMemberId) : null })),
    resolution: 'Most specific selector wins (tool name, then annotation, then every tool), then the most specific subject (a Team or AI tool, then everyone). Deny wins ties. No rule means allowed, except Gmail’s sending tools: those need a rule that allows them by name.',
  })
})

toolPolicy.post('/v1/tool-policy/rules', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  const member = c.get('member')
  const parsed = ruleBody.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const input = parsed.data
  if (!(await subjectExists(member.organizationId, input.subjectKind, input.subjectId ?? ''))) {
    return c.json({ error: 'unknown_subject' }, 404)
  }
  const key = {
    organizationId: member.organizationId,
    mcpServerId: input.mcpServerId,
    selectorKind: input.selectorKind,
    toolName: input.toolName ?? '',
    subjectKind: input.subjectKind,
    subjectId: input.subjectId ?? '',
  }
  // The same selector and subject twice is one rule: writing it again sets its effect.
  const row = await prisma.toolPolicyRule.upsert({
    where: { organizationId_mcpServerId_selectorKind_toolName_subjectKind_subjectId: key },
    create: { ...key, effect: input.effect, reason: input.reason || null, createdByMemberId: member.memberId },
    update: { effect: input.effect, ...(input.reason !== undefined ? { reason: input.reason || null } : {}) },
  })
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: 'tool_policy.rule_set',
    targetType: 'mcp_server',
    targetId: input.mcpServerId,
    metadata: { ruleId: row.id, ...toPolicyRule(row) },
  })
  return c.json({ rule: view(row) }, 201)
})

toolPolicy.patch('/v1/tool-policy/rules/:id', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  const member = c.get('member')
  const parsed = z
    .object({ effect: z.enum(['allow', 'deny']).optional(), reason: z.string().trim().max(500).nullable().optional() })
    .strict()
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const existing = await prisma.toolPolicyRule.findFirst({ where: { id: c.req.param('id'), organizationId: member.organizationId } })
  if (!existing) return c.json({ error: 'not_found' }, 404)
  const row = await prisma.toolPolicyRule.update({
    where: { id: existing.id },
    data: {
      ...(parsed.data.effect ? { effect: parsed.data.effect } : {}),
      ...(parsed.data.reason !== undefined ? { reason: parsed.data.reason || null } : {}),
    },
  })
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: 'tool_policy.rule_set',
    targetType: 'mcp_server',
    targetId: row.mcpServerId,
    metadata: { ruleId: row.id, ...toPolicyRule(row), previousEffect: existing.effect },
  })
  return c.json({ rule: view(row) })
})

toolPolicy.delete('/v1/tool-policy/rules/:id', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  const member = c.get('member')
  const existing = await prisma.toolPolicyRule.findFirst({ where: { id: c.req.param('id'), organizationId: member.organizationId } })
  if (!existing) return c.json({ error: 'not_found' }, 404)
  await prisma.toolPolicyRule.delete({ where: { id: existing.id } })
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: 'tool_policy.rule_delete',
    targetType: 'mcp_server',
    targetId: existing.mcpServerId,
    metadata: { ruleId: existing.id, ...toPolicyRule(existing) },
  })
  return c.json({ deleted: true })
})

/**
 * Presets write ordinary rules. Applying one replaces the server's
 * everyone-wide `*` and annotation rules; name rules and Team or AI tool
 * exceptions stay. `everything` just removes those rules.
 */
toolPolicy.post('/v1/tool-policy/presets', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  const member = c.get('member')
  const parsed = z
    .object({ mcpServerId: serverId, preset: z.enum(['read_only', 'block_destructive', 'everything']) })
    .strict()
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const { mcpServerId, preset } = parsed.data
  const organizationId = member.organizationId
  const rows = await prisma.$transaction(async (tx) => {
    await tx.toolPolicyRule.deleteMany({
      where: { organizationId, mcpServerId, subjectKind: 'all_members', selectorKind: { in: ['any', 'readOnly', 'destructive'] } },
    })
    return Promise.all(
      presetRules(preset, mcpServerId).map((r) =>
        tx.toolPolicyRule.create({
          data: { organizationId, mcpServerId, selectorKind: r.selectorKind, toolName: '', subjectKind: r.subjectKind, subjectId: '', effect: r.effect, createdByMemberId: member.memberId },
        }),
      ),
    )
  })
  await audit({
    organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: 'tool_policy.preset',
    targetType: 'mcp_server',
    targetId: mcpServerId,
    metadata: { preset, ruleIds: rows.map((r) => r.id) },
  })
  return c.json({ rules: rows.map((r) => view(r)) })
})

const checkBody = z
  .object({
    mcpServerId: serverId,
    toolName: z.string().min(1).max(255),
    memberId: z.string().min(1).max(100).optional(),
    teamId: z.string().min(1).max(100).optional(),
    agentClientEntryId: z.string().min(1).max(100).optional(),
  })
  .strict()
  .refine((b) => !(b.memberId && b.teamId), 'pick a Member or a Team, not both')

/**
 * "Check a call": the same pure evaluation the chokepoints run, against the
 * tool's hints as captured in the catalog (ADR-0015). A tool not captured yet
 * has no hints, so only name and `*` rules can match it, as at the chokepoint.
 */
toolPolicy.post('/v1/tool-policy/check', async (c) => {
  const { organizationId } = c.get('member')
  const parsed = checkBody.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const input = parsed.data
  if (input.memberId && !(await prisma.member.findFirst({ where: { id: input.memberId, organizationId }, select: { id: true } }))) {
    return c.json({ error: 'unknown_member' }, 404)
  }
  if (input.teamId && !(await subjectExists(organizationId, 'team', input.teamId))) return c.json({ error: 'unknown_team' }, 404)
  if (input.agentClientEntryId && !(await subjectExists(organizationId, 'agent_client', input.agentClientEntryId))) {
    return c.json({ error: 'unknown_agent_client' }, 404)
  }
  const [server, rows, entry, teamIds] = await Promise.all([
    prisma.mcpServer.findFirst({ where: { organizationId, slug: input.mcpServerId }, select: { url: true } }),
    prisma.toolPolicyRule.findMany({ where: { organizationId, mcpServerId: input.mcpServerId } }),
    prisma.mcpToolCatalogEntry.findFirst({
      where: { organizationId, mcpServerId: input.mcpServerId, toolName: input.toolName, retiredAt: null },
      select: { readOnlyHint: true, destructiveHint: true },
    }),
    input.memberId ? memberTeamIds(prisma, organizationId, input.memberId) : Promise.resolve(input.teamId ? [input.teamId] : []),
  ])
  const tool = {
    name: input.toolName,
    offByDefault: offByDefault(server?.url, input.toolName),
    annotations: { readOnlyHint: entry?.readOnlyHint ?? undefined, destructiveHint: entry?.destructiveHint ?? undefined },
  }
  const subject = { teamIds, agentClientIds: input.agentClientEntryId ? [input.agentClientEntryId] : [] }
  const rules = rows.map(toPolicyRule)
  const decision = evaluateToolPolicy(rules, input.mcpServerId, tool, subject)
  return c.json({
    effect: decision.effect,
    rule: decision.rule,
    matching: matchingRules(rules, input.mcpServerId, tool, subject).map((r) => r.id),
    tool: { name: input.toolName, inCatalog: Boolean(entry), readOnlyHint: entry?.readOnlyHint ?? null, destructiveHint: entry?.destructiveHint ?? null },
  })
})
