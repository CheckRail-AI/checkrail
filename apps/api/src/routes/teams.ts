import { Hono } from 'hono'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { listTeams } from '../catalog/queries.js'
import { prisma } from '../db.js'
import { revokeDisallowedGrants } from '../lib/agent-clients.js'
import { requireMember, requireProductRole } from '../middleware/session.js'
import { sweepLinkedAccounts } from './connectors.js'

export const teams = new Hono()

teams.use('/v1/teams', requireMember(), requireProductRole('admin'))
teams.use('/v1/teams/*', requireMember(), requireProductRole('admin'))

teams.get('/v1/teams', async (c) => {
  const ctx = c.get('member')
  return c.json(await listTeams(ctx.organizationId))
})

teams.get('/v1/teams/:id', async (c) => {
  const ctx = c.get('member')
  const team = await prisma.team.findFirst({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
  })
  if (!team) return c.json({ error: 'not_found' }, 404)

  const teamMembers = await prisma.teamMember.findMany({
    where: { teamId: team.id },
    select: { userId: true },
  })
  const userIds = teamMembers.map((tm) => tm.userId)
  const members = userIds.length
    ? await prisma.member.findMany({
        where: { organizationId: ctx.organizationId, userId: { in: userIds } },
        include: { user: { select: { email: true, name: true } } },
        orderBy: { createdAt: 'asc' },
      })
    : []

  const assignments = await prisma.productRoleAssignment.findMany({
    where: { organizationId: ctx.organizationId, memberId: { in: members.map((m) => m.id) } },
  })
  const rolesByMember = new Map<string, string[]>()
  for (const a of assignments) {
    rolesByMember.set(a.memberId, [...(rolesByMember.get(a.memberId) ?? []), a.role])
  }

  return c.json({
    team: { id: team.id, name: team.name, memberCount: members.length },
    members: members.map((m) => ({
      memberId: m.id,
      email: m.user.email,
      name: m.user.name,
      active: m.active,
      orgRole: m.role,
      productRoles: rolesByMember.get(m.id) ?? [],
    })),
  })
})

teams.patch('/v1/teams/:id', async (c) => {
  const parsed = z
    .object({ name: z.string().min(1).max(255) })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const updated = await prisma.team.updateMany({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
    data: { name: parsed.data.name, updatedAt: new Date() },
  })
  if (updated.count === 0) return c.json({ error: 'not_found' }, 404)
  const team = await prisma.team.findFirst({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
    include: { _count: { select: { teammembers: true } } },
  })
  return c.json({
    team: {
      id: team!.id,
      name: team!.name,
      memberCount: team!._count.teammembers,
    },
  })
})

teams.post('/v1/teams', async (c) => {
  const parsed = z
    .object({ name: z.string().min(1).max(255) })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const team = await prisma.team.create({
    data: {
      id: randomUUID(),
      name: parsed.data.name,
      organizationId: ctx.organizationId,
      createdAt: new Date(),
    },
  })
  return c.json({ team }, 201)
})

teams.delete('/v1/teams/:id', async (c) => {
  const ctx = c.get('member')
  const teamId = c.req.param('id')
  const deleted = await prisma.$transaction(async (tx) => {
    const res = await tx.team.deleteMany({
      where: { id: teamId, organizationId: ctx.organizationId },
    })
    if (res.count === 0) return false
    // Connector grants to the team go with it (ADR-0022 §2); its Members may lose servers.
    await tx.mcpServerAccess.deleteMany({
      where: { organizationId: ctx.organizationId, targetType: 'team', targetId: teamId },
    })
    // Atomically prune the deleted team from Agent Client allowlist entries; an allowed entry
    // whose sole team was deleted must NOT become teamIds: [] (org-wide), so demote it to pending.
    await tx.$executeRaw`
      UPDATE "agentClientAllowlistEntry"
      SET "teamIds" = array_remove("teamIds", ${teamId}),
          "status" = CASE
            WHEN "status" = 'allowed'::"AgentClientEntryStatus"
             AND cardinality(array_remove("teamIds", ${teamId})) = 0
            THEN 'pending'::"AgentClientEntryStatus"
            ELSE "status"
          END,
          "updatedAt" = NOW()
      WHERE "organizationId" = ${ctx.organizationId}
        AND ${teamId} = ANY("teamIds")
    `
    return true
  })
  if (!deleted) return c.json({ error: 'not_found' }, 404)
  await revokeDisallowedGrants(ctx.organizationId)
  sweepLinkedAccounts(ctx.organizationId)
  return c.json({ ok: true })
})

// Adds an org Member to a Team (BA teamMember links by userId).
teams.post('/v1/teams/:id/members', async (c) => {
  const parsed = z
    .object({ memberId: z.string().min(1) })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')

  const [team, member] = await Promise.all([
    prisma.team.findFirst({
      where: { id: c.req.param('id'), organizationId: ctx.organizationId },
    }),
    prisma.member.findFirst({
      where: { id: parsed.data.memberId, organizationId: ctx.organizationId },
    }),
  ])
  if (!team || !member) return c.json({ error: 'not_found' }, 404)

  const existing = await prisma.teamMember.findFirst({
    where: { teamId: team.id, userId: member.userId },
  })
  if (existing) return c.json({ error: 'already_in_team' }, 409)

  const teamMember = await prisma.teamMember.create({
    data: { id: randomUUID(), teamId: team.id, userId: member.userId, createdAt: new Date() },
  })
  return c.json({ teamMember }, 201)
})

teams.delete('/v1/teams/:id/members/:memberId', async (c) => {
  const ctx = c.get('member')
  const member = await prisma.member.findFirst({
    where: { id: c.req.param('memberId'), organizationId: ctx.organizationId },
  })
  if (!member) return c.json({ error: 'not_found' }, 404)
  const deleted = await prisma.teamMember.deleteMany({
    where: {
      teamId: c.req.param('id'),
      userId: member.userId,
      team: { organizationId: ctx.organizationId },
    },
  })
  if (deleted.count === 0) return c.json({ error: 'not_found' }, 404)
  // Leaving a team can take away a Team-scoped AI tool, connector, or Bundle server: revoke immediately.
  await revokeDisallowedGrants(ctx.organizationId)
  sweepLinkedAccounts(ctx.organizationId)
  return c.json({ ok: true })
})
