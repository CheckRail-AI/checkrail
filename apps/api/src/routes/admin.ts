import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { auth } from '../auth.js'
import { env } from '../env.js'
import { discoverOidcEndpoints, domainsOverlap, domainVerificationRecords, PROVIDER_ID_MAX, validDomains } from '../lib/sso.js'
import { isReservedOperatorProviderId } from '../lib/operator-idp-sync.js'
import { listSyncAssignments } from '../catalog/queries.js'
import { backfillSkillManifests } from '../catalog/skill-manifest.js'
import { prisma, prismaBase } from '../db.js'
import { revokeLinkedAccounts, revokeMemberSessions, revokeUnassignedLinkedAccounts } from '../lib/linked-accounts.js'
import { audit } from '../lib/audit.js'
import { CommercialError, retentionCapDays } from '../lib/commercial.js'
import { CONTROL_PLANE_MCP_PATH } from '../lib/mcp-oauth.js'
import { issueSignInLink, resetRefusal, ssoManagedEmail } from '../lib/onboarding.js'
import { hasRole, loadProductRoles, requireAnyProductRole, requireMember, requireProductRole } from '../middleware/session.js'

export const admin = new Hono()

admin.use('/v1/organization', requireMember(), requireProductRole('admin'))
admin.use('/v1/organization-settings', requireMember(), requireProductRole('admin'))
admin.use('/v1/members', requireMember(), requireProductRole('admin'))
admin.use('/v1/members/*', requireMember(), requireProductRole('admin'))
admin.use('/v1/sync-assignments', requireMember(), requireProductRole('admin'))
admin.use('/v1/sync-assignments/*', requireMember(), requireProductRole('admin'))
admin.use('/v1/sso/*', requireMember(), requireProductRole('admin'))
admin.use('/v1/audit-logs', requireMember(), requireAnyProductRole('editor', 'security'))

// --- Audit trail (target-scoped; no org-wide dump) ---------------------------

admin.get('/v1/audit-logs', async (c) => {
  const ctx = c.get('member')
  const targetType = c.req.query('targetType')
  const targetId = c.req.query('targetId')
  if (!targetType || !targetId) {
    return c.json({ error: 'invalid_request', detail: 'targetType and targetId required' }, 400)
  }

  if (targetType === 'bundle_version') {
    const version = await prisma.bundleVersion.findFirst({
      where: { id: targetId, organizationId: ctx.organizationId },
    })
    if (!version) return c.json({ error: 'not_found' }, 404)
  } else {
    return c.json({ error: 'invalid_request', detail: 'unsupported targetType' }, 400)
  }

  const rows = await prisma.auditLog.findMany({
    where: { organizationId: ctx.organizationId, targetType, targetId },
    orderBy: { createdAt: 'desc' },
    take: 100,
  })
  return c.json({ auditLogs: rows })
})

// --- Organization settings ---------------------------------------------------

admin.get('/v1/organization-settings', async (c) => {
  const ctx = c.get('member')
  const [settings, organization, commercial] = await Promise.all([
    prisma.organizationSettings.upsert({
      where: { organizationId: ctx.organizationId },
      update: {},
      create: { organizationId: ctx.organizationId },
    }),
    prisma.organization.findUniqueOrThrow({
      where: { id: ctx.organizationId },
      select: { id: true, name: true, slug: true },
    }),
    prisma.organizationCommercial.findUnique({
      where: { organizationId: ctx.organizationId },
    }),
  ])
  return c.json({
    settings,
    organization: {
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      orgEndpoint: env.gatewayUrl ? `${env.gatewayUrl}/org/${organization.slug}/mcp` : null,
      mcpUrl: `${env.betterAuthUrl}${CONTROL_PLANE_MCP_PATH}`,
    },
    maxRetentionDays: retentionCapDays(commercial),
  })
})

admin.patch('/v1/organization-settings', async (c) => {
  const parsed = z
    .object({
      proxyMode: z.enum(['cloud_gateway', 'local_proxy']).optional(),
      telemetryRetentionDays: z.number().int().min(1).max(365).optional(),
      pollIntervalMinutes: z.number().int().min(5).max(15).optional(),
      mcpOfflineGraceHours: z.number().int().min(0).max(24).optional(),
      skillsOverMcpEnabled: z.boolean().optional(),
      privacyPolicyUrl: z.preprocess(
        (v) => (typeof v === 'string' && v.trim() === '' ? null : typeof v === 'string' ? v.trim() : v),
        z
          .string()
          .max(2048)
          .refine((v) => {
            try {
              return new URL(v).protocol === 'https:'
            } catch {
              return false
            }
          }, 'privacyPolicyUrl must be an https:// URL')
          .nullable()
          .optional(),
      ),
    })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  if (parsed.data.telemetryRetentionDays != null) {
    const commercial = await prisma.organizationCommercial.findUnique({ where: { organizationId: ctx.organizationId } })
    const maxDays = retentionCapDays(commercial)
    if (parsed.data.telemetryRetentionDays > maxDays) return c.json({ error: 'retention_over_plan', maxDays }, 400)
  }
  // ADR-0032: this decides what leaves for hosted AI tools, so it takes a trusted Origin and is audited.
  const { skillsOverMcpEnabled } = parsed.data
  if (skillsOverMcpEnabled !== undefined && !adminOriginOnly(c)) {
    return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  }
  const before = await prisma.organizationSettings.findUnique({
    where: { organizationId: ctx.organizationId },
    select: { skillsOverMcpEnabled: true },
  })
  const settings = await prisma.organizationSettings.upsert({
    where: { organizationId: ctx.organizationId },
    update: parsed.data,
    create: { organizationId: ctx.organizationId, ...parsed.data },
  })
  if (skillsOverMcpEnabled !== undefined && skillsOverMcpEnabled !== (before?.skillsOverMcpEnabled ?? false)) {
    await audit({
      organizationId: ctx.organizationId,
      actorMemberId: ctx.memberId,
      actorUserId: ctx.userId,
      action: 'organization.skills_over_mcp',
      targetType: 'organization',
      targetId: ctx.organizationId,
      metadata: { enabled: skillsOverMcpEnabled },
    })
  }
  // Versions published before ADR-0032 have no manifest yet. If this stops halfway, turning it on again, or opening a version's page, finishes it.
  if (skillsOverMcpEnabled) {
    void backfillSkillManifests(ctx.organizationId).catch((error) =>
      console.error('[skill-manifest] backfill failed:', error instanceof Error ? error.message : error),
    )
  }
  return c.json({ settings })
})

admin.patch('/v1/organization', async (c) => {
  if (!adminOriginOnly(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const parsed = z
    .object({ name: z.string().trim().min(1).max(128) })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const prev = await prisma.organization.findUniqueOrThrow({
    where: { id: ctx.organizationId },
    select: { id: true, name: true, slug: true },
  })
  const organization = await prisma.organization.update({
    where: { id: ctx.organizationId },
    data: { name: parsed.data.name },
    select: { id: true, name: true, slug: true },
  })
  if (prev.name !== organization.name) {
    await audit({
      organizationId: ctx.organizationId,
      actorMemberId: ctx.memberId,
      actorUserId: ctx.userId,
      action: 'organization.update',
      targetType: 'organization',
      targetId: ctx.organizationId,
      metadata: { from: prev.name, to: organization.name },
    })
  }
  return c.json({ organization })
})

// --- Members -------------------------------------------------------------------

admin.get('/v1/members', async (c) => {
  const ctx = c.get('member')
  const members = await prisma.member.findMany({
    where: { organizationId: ctx.organizationId },
    include: { user: { select: { email: true, name: true } } },
    orderBy: { createdAt: 'asc' },
  })
  const assignments = await prisma.productRoleAssignment.findMany({
    where: { organizationId: ctx.organizationId },
  })
  const rolesByMember = new Map<string, string[]>()
  for (const a of assignments) {
    rolesByMember.set(a.memberId, [...(rolesByMember.get(a.memberId) ?? []), a.role])
  }

  const teamMembers = await prisma.teamMember.findMany({
    where: {
      userId: { in: members.map((m) => m.userId) },
      team: { organizationId: ctx.organizationId },
    },
    include: { team: { select: { id: true, name: true } } },
  })
  const teamsByUser = new Map<string, { id: string; name: string }[]>()
  for (const tm of teamMembers) {
    teamsByUser.set(tm.userId, [...(teamsByUser.get(tm.userId) ?? []), tm.team])
  }

  // People columns: linked accounts and the AI tools each Member has connected.
  const [linked, grants, lastCalls, connectors] = await Promise.all([
    prisma.linkedAccount.findMany({
      where: { organizationId: ctx.organizationId, revokedAt: null },
      select: { memberId: true, app: { select: { mcpServerId: true } } },
    }),
    prisma.mcpClientGrant.findMany({
      where: { organizationId: ctx.organizationId, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { memberId: true, clientTarget: true, oauthClientId: true, oauthClient: { select: { clientName: true } } },
    }),
    // "Last active": the Member's latest call through CheckRail. One index lookup per Member; a groupBy reads every call.
    prisma.$queryRaw<{ memberId: string; at: Date | null }[]>`
      SELECT m.id AS "memberId",
             (SELECT max(ie."startedAt") FROM "invocationEvent" ie
              WHERE ie."organizationId" = m."organizationId" AND ie."memberId" = m.id) AS at
      FROM member m WHERE m."organizationId" = ${ctx.organizationId}
    `,
    prisma.mcpServer.findMany({ where: { organizationId: ctx.organizationId }, select: { slug: true, name: true } }),
  ])
  const connectorName = new Map(connectors.map((cn) => [cn.slug, cn.name]))
  const lastCallAt = new Map(lastCalls.map((r) => [r.memberId, r.at]))
  const aiToolsByMember = new Map<string, Set<string>>()
  for (const g of grants) {
    const set = aiToolsByMember.get(g.memberId) ?? new Set<string>()
    set.add(g.oauthClient.clientName ?? g.clientTarget ?? g.oauthClientId)
    aiToolsByMember.set(g.memberId, set)
  }

  return c.json({
    members: members.map((m) => ({
      id: m.id,
      email: m.user.email,
      name: m.user.name,
      orgRole: m.role,
      active: m.active,
      productRoles: rolesByMember.get(m.id) ?? [],
      teams: teamsByUser.get(m.userId) ?? [],
      linkedAccounts: linked.filter((l) => l.memberId === m.id).length,
      linkedServices: linked
        .filter((l) => l.memberId === m.id)
        .map((l) => connectorName.get(l.app.mcpServerId) ?? l.app.mcpServerId)
        .sort(),
      lastActiveAt: lastCallAt.get(m.id) ?? null,
      aiTools: [...(aiToolsByMember.get(m.id) ?? [])].sort(),
    })),
  })
})

/** What deactivating a Member revokes with them: their AI tool grants and linked accounts. */
admin.get('/v1/members/:id/deactivation-preview', async (c) => {
  const ctx = c.get('member')
  const target = await prisma.member.findFirst({ where: { id: c.req.param('id'), organizationId: ctx.organizationId } })
  if (!target) return c.json({ error: 'not_found' }, 404)
  const [grants, linked, devices] = await Promise.all([
    prisma.mcpClientGrant.findMany({
      where: { memberId: target.id, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { kind: true, clientTarget: true, oauthClientId: true, oauthClient: { select: { clientName: true } } },
    }),
    prisma.linkedAccount.findMany({ where: { memberId: target.id, revokedAt: null }, select: { app: { select: { mcpServerId: true } } } }),
    prisma.device.count({ where: { memberId: target.id, revokedAt: null } }),
  ])
  return c.json({
    aiToolGrants: grants.map((g) => ({ name: g.oauthClient.clientName ?? g.clientTarget ?? g.oauthClientId, kind: g.kind })),
    linkedAccounts: linked.map((l) => l.app.mcpServerId),
    devices,
  })
})

// --- Product roles (editor | security | admin) --------------------------------

admin.post('/v1/members/:id/product-roles', async (c) => {
  const parsed = z
    .object({ role: z.enum(['editor', 'security', 'admin']) })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const target = await prisma.member.findFirst({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
  })
  if (!target) return c.json({ error: 'not_found' }, 404)

  await prisma.productRoleAssignment.upsert({
    where: { memberId_role: { memberId: target.id, role: parsed.data.role } },
    update: {},
    create: {
      organizationId: ctx.organizationId,
      memberId: target.id,
      role: parsed.data.role,
    },
  })
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'product_role.grant',
    targetType: 'member',
    targetId: target.id,
    metadata: { role: parsed.data.role },
  })
  return c.json({ ok: true }, 201)
})

admin.delete('/v1/members/:id/product-roles/:role', async (c) => {
  const ctx = c.get('member')
  const role = c.req.param('role')
  if (!['editor', 'security', 'admin'].includes(role)) {
    return c.json({ error: 'invalid_request' }, 400)
  }
  const deleted = await prisma.productRoleAssignment.deleteMany({
    where: {
      memberId: c.req.param('id'),
      role: role as 'editor' | 'security' | 'admin',
      organizationId: ctx.organizationId,
    },
  })
  if (deleted.count === 0) return c.json({ error: 'not_found' }, 404)
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'product_role.revoke',
    targetType: 'member',
    targetId: c.req.param('id'),
    metadata: { role },
  })
  return c.json({ ok: true })
})

// Offboarding switch: kills sessions value for sync + device refresh.
admin.patch('/v1/members/:id/active', async (c) => {
  const parsed = z
    .object({ active: z.boolean() })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const memberId = c.req.param('id')
  try {
    if (!parsed.data.active) {
      const outcome = await prismaBase.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('org-owner:' || ${ctx.organizationId}))`
        const target = await tx.member.findFirst({
          where: { id: memberId, organizationId: ctx.organizationId },
          select: { id: true, role: true, active: true },
        })
        if (!target) return 'not_found' as const
        if (target.role === 'owner' && ctx.orgRole !== 'owner') {
          return 'owner_required' as const
        }
        if (target.role === 'owner' && target.active) {
          const otherActiveOwners = await tx.member.count({
            where: { organizationId: ctx.organizationId, role: 'owner', active: true, id: { not: target.id } },
          })
          if (otherActiveOwners === 0) return 'last_owner' as const
        }
        await tx.member.update({ where: { id: target.id }, data: { active: false } })
        await revokeMemberSessions(tx, ctx.organizationId, target.id, { memberId: ctx.memberId })
        return 'ok' as const
      })
      if (outcome === 'not_found') return c.json({ error: 'not_found' }, 404)
      if (outcome === 'owner_required') {
        return c.json(
          { error: 'forbidden', detail: 'only an organization owner can deactivate an owner' },
          403,
        )
      }
      if (outcome === 'last_owner') {
        return c.json(
          { error: 'last_owner_cannot_be_deactivated', detail: 'Promote another active owner before deactivating the last owner.' },
          409,
        )
      }
    } else {
      const target = await prisma.member.findFirst({
        where: { id: memberId, organizationId: ctx.organizationId },
        select: { id: true },
      })
      if (!target) return c.json({ error: 'not_found' }, 404)
      await prisma.member.update({
        where: { id: target.id },
        data: { active: true },
      })
    }
    await audit({
      organizationId: ctx.organizationId,
      actorMemberId: ctx.memberId,
      action: parsed.data.active ? 'member.activate' : 'member.deactivate',
      targetType: 'member',
      targetId: memberId,
    })
    // After commit and after the audit row: this step calls each provider.
    if (!parsed.data.active) {
      await revokeLinkedAccounts({ organizationId: ctx.organizationId, memberId }, 'member_deactivated', {
        memberId: ctx.memberId,
        userId: ctx.userId,
      })
    }
    return c.json({ ok: true })
  } catch (err) {
    if (err instanceof CommercialError) {
      return c.json({ error: err.code, detail: err.message }, err.status)
    }
    throw err
  }
})

// Admin-issued sign-in link: emailed, or returned to copy when email is off.
admin.post('/v1/members/:id/sign-in-link', async (c) => {
  const ctx = c.get('member')
  const member = await prisma.member.findFirst({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId, active: true },
    include: { user: { select: { id: true, email: true } } },
  })
  if (!member) return c.json({ error: 'not_found' }, 404)
  const [ssoManaged, roles, otherActiveOrganizations, platformOp] = await Promise.all([
    ssoManagedEmail(member.user.email),
    loadProductRoles(member),
    prisma.member.count({
      where: { userId: member.userId, active: true, organizationId: { not: ctx.organizationId } },
    }),
    prisma.platformOperator.findUnique({ where: { userId: member.userId }, select: { userId: true } }),
  ])
  const refusal = resetRefusal(
    { ssoManaged, isAdmin: hasRole(roles, 'admin'), isPlatformOperator: !!platformOp, otherActiveOrganizations },
    'org_admin',
  )
  if (refusal) return c.json({ error: refusal }, 403)
  const result = await issueSignInLink(member.user, ctx.organizationId)
  if (result.deliveryFailed) return c.json({ error: 'mail_delivery_failed' }, 502)
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'member.sign_in_link.issue',
    targetType: 'member',
    targetId: member.id,
    metadata: { emailed: result.emailed },
  })
  return c.json(result)
})

// --- Sync assignments (task 07) ---

admin.get('/v1/sync-assignments', async (c) => {
  const ctx = c.get('member')
  return c.json(await listSyncAssignments(ctx.organizationId))
})

admin.post('/v1/sync-assignments', async (c) => {
  const parsed = z
    .object({
      bundleVersionId: z.string().min(1),
      targetType: z.enum(['team', 'all_members', 'manual_cohort']),
      targetId: z.string().optional(),
      priority: z.number().int().default(0),
    })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const data = parsed.data
  if (data.targetType === 'manual_cohort') {
    return c.json({ error: 'not_implemented', detail: 'manual_cohort assignments are not supported yet' }, 501)
  }
  if (data.targetType !== 'all_members' && !data.targetId) {
    return c.json({ error: 'invalid_request', detail: 'targetId required for this targetType' }, 400)
  }

  const version = await prisma.bundleVersion.findFirst({
    where: { id: data.bundleVersionId, organizationId: ctx.organizationId },
    include: { bundle: { select: { archivedAt: true } } },
  })
  if (!version) return c.json({ error: 'not_found' }, 404)
  if (version.status !== 'published') {
    return c.json({ error: 'invalid_state', detail: 'only published versions can be assigned' }, 409)
  }
  if (version.bundle.archivedAt) {
    return c.json({ error: 'bundle_archived', detail: 'restore bundle before assigning' }, 409)
  }
  if (data.targetType === 'team') {
    const team = await prisma.team.findFirst({
      where: { id: data.targetId, organizationId: ctx.organizationId },
    })
    if (!team) return c.json({ error: 'not_found', detail: 'team' }, 404)
  }

  const existing = await prisma.syncAssignment.findFirst({
    where: {
      organizationId: ctx.organizationId,
      bundleVersionId: data.bundleVersionId,
      targetType: data.targetType,
      targetId: data.targetType === 'all_members' ? null : (data.targetId ?? null),
    },
  })
  if (existing) {
    return c.json({ error: 'duplicate_assignment', detail: 'assignment already exists' }, 409)
  }

  const assignment = await prisma.syncAssignment.create({
    data: {
      organizationId: ctx.organizationId,
      bundleVersionId: data.bundleVersionId,
      targetType: data.targetType,
      targetId: data.targetId ?? null,
      priority: data.priority,
    },
  })
  return c.json({ syncAssignment: assignment }, 201)
})

admin.patch('/v1/sync-assignments/:id', async (c) => {
  const parsed = z
    .object({
      targetType: z.enum(['team', 'all_members', 'manual_cohort']).optional(),
      targetId: z.string().nullable().optional(),
      priority: z.number().int().optional(),
    })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const existing = await prisma.syncAssignment.findFirst({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
  })
  if (!existing) return c.json({ error: 'not_found' }, 404)

  const targetType = parsed.data.targetType ?? existing.targetType
  const targetId =
    parsed.data.targetId !== undefined ? parsed.data.targetId : existing.targetId
  if (targetType === 'manual_cohort') {
    return c.json({ error: 'not_implemented', detail: 'manual_cohort assignments are not supported yet' }, 501)
  }
  if (targetType !== 'all_members' && !targetId) {
    return c.json({ error: 'invalid_request', detail: 'targetId required for this targetType' }, 400)
  }
  if (targetType === 'team' && targetId) {
    const team = await prisma.team.findFirst({
      where: { id: targetId, organizationId: ctx.organizationId },
    })
    if (!team) return c.json({ error: 'not_found', detail: 'team' }, 404)
  }

  const assignment = await prisma.syncAssignment.update({
    where: { id: existing.id },
    data: {
      ...(parsed.data.targetType !== undefined ? { targetType: parsed.data.targetType } : {}),
      ...(parsed.data.targetId !== undefined ? { targetId } : {}),
      ...(parsed.data.priority !== undefined ? { priority: parsed.data.priority } : {}),
    },
  })
  sweepLinkedAccounts(ctx.organizationId)
  return c.json({ syncAssignment: assignment })
})

admin.delete('/v1/sync-assignments/:id', async (c) => {
  const ctx = c.get('member')
  const deleted = await prisma.syncAssignment.deleteMany({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
  })
  if (deleted.count === 0) return c.json({ error: 'not_found' }, 404)
  sweepLinkedAccounts(ctx.organizationId)
  return c.json({ ok: true })
})

/** A server that left all of a Member's assignments loses its linked account (ADR-0020 §5). Best effort. */
function sweepLinkedAccounts(organizationId: string): void {
  void revokeUnassignedLinkedAccounts(organizationId).catch((error) =>
    console.error('[broker] linked-account sweep failed:', error instanceof Error ? error.message : error),
  )
}

// --- SSO provider registration (wraps @better-auth/sso; adds audit trail) -----

const ssoRegisterInput = z.object({
  // Capped so the domain verification TXT label fits a DNS label.
  providerId: z.string().max(PROVIDER_ID_MAX).regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase letters, digits and dashes'),
  domain: z
    .string()
    .transform((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .refine(validDomains, 'enter a domain like acme.com'),
  issuer: z.string().trim().url().startsWith('https://'),
  oidcConfig: z.object({ clientId: z.string().trim().min(1), clientSecret: z.string().min(1) }),
})

const adminOriginOnly = (c: Context) => c.req.header('origin') === env.adminOrigin

admin.get('/v1/sso/providers', async (c) => {
  const ctx = c.get('member')
  const providers = await prisma.ssoProvider.findMany({
    where: { organizationId: ctx.organizationId },
    select: { id: true, providerId: true, domain: true, issuer: true, domainVerified: true },
    orderBy: { domain: 'asc' },
  })
  // Better Auth's OIDC redirect URI is this prefix + providerId; the admin shows it to paste into the IdP.
  return c.json({ providers, callbackUrlPrefix: `${env.betterAuthUrl}/api/auth/sso/callback/` })
})

admin.delete('/v1/sso/providers/:id', async (c) => {
  if (!adminOriginOnly(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const ctx = c.get('member')
  const deleted = await prisma.ssoProvider.deleteMany({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
  })
  if (deleted.count === 0) return c.json({ error: 'not_found' }, 404)
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'sso_provider.delete',
    targetType: 'sso_provider',
    targetId: c.req.param('id'),
  })
  return c.json({ ok: true })
})

/**
 * Whether another org's verified provider could claim an email at `domain`.
 * Unverified providers take no sign-ins, so they block nobody: a squatter
 * cannot hold a domain it has no DNS control over.
 */
async function domainTaken(organizationId: string, domain: string): Promise<boolean> {
  // Filtered here, not with Prisma `NOT`: SQL drops rows whose nullable organizationId is null.
  const [verified, orgDomains, legacyDomains] = await Promise.all([
    prisma.ssoProvider.findMany({ where: { domainVerified: true }, select: { domain: true, organizationId: true } }),
    // Another org's DNS-verified company domains own these addresses too.
    prisma.organizationDomain.findMany({ where: { verifiedDomain: { not: null } }, select: { verifiedDomain: true, organizationId: true } }),
    prisma.organizationSettings.findMany({ where: { verifiedDomain: { not: null } }, select: { verifiedDomain: true, organizationId: true } }),
  ])
  return (
    verified.some((p) => p.organizationId !== organizationId && domainsOverlap(p.domain, domain)) ||
    [...orgDomains, ...legacyDomains].some((o) => o.organizationId !== organizationId && domainsOverlap(o.verifiedDomain!, domain))
  )
}

const authErrorDetail = (err: unknown) => (err instanceof Error ? err.message : String(err))

// The DNS TXT records to publish for an unverified provider (the token lasts 7 days; asking again renews it).
admin.post('/v1/sso/providers/:id/domain-verification', async (c) => {
  if (!adminOriginOnly(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const ctx = c.get('member')
  const provider = await prisma.ssoProvider.findFirst({ where: { id: c.req.param('id'), organizationId: ctx.organizationId } })
  if (!provider) return c.json({ error: 'not_found' }, 404)
  try {
    const { domainVerificationToken } = await auth.api.requestDomainVerification({
      headers: c.req.raw.headers,
      body: { providerId: provider.providerId },
    })
    return c.json({ dnsRecords: domainVerificationRecords(provider.providerId, provider.domain, domainVerificationToken) })
  } catch (err) {
    return c.json({ error: 'domain_verification_failed', detail: authErrorDetail(err) }, 400)
  }
})

// Look the TXT records up; on success the provider starts taking sign-ins.
admin.post('/v1/sso/providers/:id/verify-domain', async (c) => {
  if (!adminOriginOnly(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const ctx = c.get('member')
  const provider = await prisma.ssoProvider.findFirst({ where: { id: c.req.param('id'), organizationId: ctx.organizationId } })
  if (!provider) return c.json({ error: 'not_found' }, 404)
  if (await domainTaken(ctx.organizationId, provider.domain)) {
    return c.json({ error: 'domain_taken', detail: `another organization already signs in ${provider.domain} with SSO` }, 409)
  }
  try {
    await auth.api.verifyDomain({ headers: c.req.raw.headers, body: { providerId: provider.providerId } })
  } catch (err) {
    return c.json({ error: 'domain_verification_failed', detail: authErrorDetail(err) }, 400)
  }
  // Sign-in looks a provider up by domain before it checks verification, so another
  // org's unproven claim on these domains would still get in the way: drop it.
  // `domainVerified` null counts as unverified, which a Prisma `NOT` would skip.
  const claims = await prisma.ssoProvider.findMany({
    where: { OR: [{ domainVerified: false }, { domainVerified: null }] },
    select: { id: true, domain: true, organizationId: true },
  })
  const dropped = claims
    .filter((p) => p.organizationId !== ctx.organizationId && domainsOverlap(p.domain, provider.domain))
    .map((p) => p.id)
  if (dropped.length) await prisma.ssoProvider.deleteMany({ where: { id: { in: dropped } } })
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'sso_provider.verify_domain',
    targetType: 'sso_provider',
    targetId: provider.id,
    metadata: { domain: provider.domain, providerId: provider.providerId, droppedUnverifiedClaims: dropped.length },
  })
  return c.json({ ok: true })
})

admin.post('/v1/sso/register', async (c) => {
  if (!adminOriginOnly(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const ctx = c.get('member')
  const parsed = ssoRegisterInput.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', detail: parsed.error.issues[0]?.message }, 400)
  const body = parsed.data
  if (isReservedOperatorProviderId(body.providerId, ctx.organizationId)) {
    return c.json({ error: 'provider_id_reserved', detail: 'this SSO provider ID is reserved' }, 403)
  }
  // Sign-in picks the provider by email domain across every org: one org's domain is never another's.
  if (await domainTaken(ctx.organizationId, body.domain)) {
    return c.json({ error: 'domain_taken', detail: `another organization already signs in ${body.domain} with SSO` }, 409)
  }

  try {
    const { issuer: discoveredIssuer, ...endpoints } = await discoverOidcEndpoints(body.issuer)
    const provider = await auth.api.registerSSOProvider({
      headers: c.req.raw.headers,
      body: {
        providerId: body.providerId,
        domain: body.domain,
        organizationId: ctx.organizationId,
        // As discovered: ID tokens are checked against this exact string.
        issuer: discoveredIssuer,
        oidcConfig: {
          ...body.oidcConfig,
          ...endpoints,
          skipDiscovery: true,
          // The standard claims, plus Google's Workspace domain (see ssoIdentityInDomain).
          // No `id`: Better Auth 1.7 always keys the account on the verified `sub`.
          mapping: { email: 'email', emailVerified: 'email_verified', name: 'name', image: 'picture', extraFields: { hd: 'hd' } },
        },
      },
    })
    const id = (provider as { id?: string }).id ?? 'unknown'
    await audit({
      organizationId: ctx.organizationId,
      actorMemberId: ctx.memberId,
      action: 'sso_provider.register',
      targetType: 'sso_provider',
      targetId: id,
      metadata: { domain: body.domain, providerId: body.providerId },
    })
    // registerSSOProvider echoes oidcConfig, client secret included; return only the public fields.
    const { providerId, domain, issuer, domainVerificationToken } = provider
    return c.json(
      {
        provider: { id, providerId, domain, issuer, domainVerified: false },
        dnsRecords: domainVerificationToken ? domainVerificationRecords(providerId, domain, domainVerificationToken) : [],
      },
      201,
    )
  } catch (err) {
    return c.json(
      { error: 'sso_register_failed', detail: err instanceof Error ? err.message : String(err) },
      400,
    )
  }
})
