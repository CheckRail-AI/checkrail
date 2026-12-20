import { Hono } from 'hono'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { prisma, prismaBase } from '../db.js'
import { enableAllowlistWithDefaults } from '../lib/agent-clients.js'
import { revokeLinkedAccounts, revokeMemberSessions } from '../lib/linked-accounts.js'
import { operatorAudit } from '../lib/audit.js'
import {
  assertCanEnroll,
  baselineCommercialStatus,
  CommercialError,
  commercialSummary,
  countActiveSeats,
  createTrialCommercial,
  PLAN_SEAT_LIMITS,
  PLAN_TIERS,
  planChange,
  refreshOrgStatus,
  TRIAL_DAYS,
} from '../lib/commercial.js'
import {
  buildInviteLink,
  invitationExpiry,
  isPendingInvitation,
  listPendingInvitations,
  resendInvitation,
  revokeInvitation,
  sendInvitationMail,
} from '../lib/invite-link.js'
import { emailEnabled } from '../lib/mailer.js'
import { issueSignInLink, resetRefusal, ssoManagedEmail } from '../lib/onboarding.js'
import { loadOrgRetentionDays } from '../analytics/index.js'
import { env } from '../env.js'
import { requirePlatformOperator } from '../middleware/operator.js'

export const operator = new Hono()

operator.use('/v1/operator/*', requirePlatformOperator())

operator.get('/v1/operator/me', async (c) => {
  const op = c.get('operator')
  return c.json({ userId: op.userId, email: op.userEmail, isPlatformOperator: true })
})

operator.get('/v1/operator/organizations', async (c) => {
  const q = c.req.query('q')?.trim()
  const orgs = await prisma.organization.findMany({
    where: q
      ? {
          OR: [
            { name: { contains: q, mode: 'insensitive' } },
            { slug: { contains: q, mode: 'insensitive' } },
          ],
        }
      : undefined,
    orderBy: { createdAt: 'desc' },
    take: 100,
  })

  const summaries = await Promise.all(
    orgs.map(async (org) => {
      const commercial = await prisma.organizationCommercial.findUnique({
        where: { organizationId: org.id },
      })
      const activeSeats = await countActiveSeats(prisma, org.id)
      const activeDevices = await prisma.device.count({
        where: { organizationId: org.id, revokedAt: null },
      })
      return {
        id: org.id,
        name: org.name,
        slug: org.slug,
        createdAt: org.createdAt.toISOString(),
        commercial: commercial
          ? commercialSummary(commercial, activeSeats, activeDevices, { includeProviderIds: true })
          : null,
      }
    }),
  )

  return c.json({ organizations: summaries })
})

const provisionSchema = z.object({
  name: z.string().min(1).max(128),
  slug: z.string().min(2).max(64).regex(/^[a-z0-9-]+$/),
  adminEmail: z.string().email(),
  deploymentMode: z.enum(['cloud', 'self_hosted']).default('cloud'),
  planTier: z.enum(PLAN_TIERS).default('trial'),
  seatLimit: z.number().int().min(1).max(100_000).optional(),
})

operator.post('/v1/operator/organizations', async (c) => {
  const parsed = provisionSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const op = c.get('operator')
  const data = parsed.data

  const existing = await prisma.organization.findUnique({ where: { slug: data.slug } })
  if (existing) return c.json({ error: 'slug_taken' }, 409)

  const orgId = randomUUID()
  const now = new Date()
  await prismaBase.organization.create({
    data: { id: orgId, name: data.name, slug: data.slug, createdAt: now },
  })

  await prisma.organizationSettings.create({
    data: {
      organizationId: orgId,
      proxyMode: data.deploymentMode === 'self_hosted' ? 'local_proxy' : 'cloud_gateway',
    },
  })
  await enableAllowlistWithDefaults(orgId)

  const seatLimit = data.seatLimit ?? PLAN_SEAT_LIMITS[data.planTier]

  const installId = data.deploymentMode === 'self_hosted' ? randomUUID() : null

  // Only a trial runs out; an operator-provisioned plan (e.g. an Enterprise contract) does not.
  const isTrial = data.deploymentMode === 'cloud' && data.planTier === 'trial'
  await prisma.organizationCommercial.create({
    data: {
      organizationId: orgId,
      status: isTrial ? 'trial' : 'active',
      deploymentMode: data.deploymentMode,
      planTier: data.planTier,
      seatLimit,
      trialEndsAt: isTrial ? new Date(Date.now() + TRIAL_DAYS * 24 * 3600 * 1000) : null,
      selfHostedInstallId: installId,
    },
  })

  // Written directly: Better Auth's createInvitation needs the inviter to be a
  // Member, and the operator is not one, so that call always failed.
  // The first admin is the org's Owner.
  const invitation = await prisma.invitation.create({
    data: {
      id: randomUUID(),
      organizationId: orgId,
      email: data.adminEmail.toLowerCase(),
      role: 'owner',
      status: 'pending',
      expiresAt: invitationExpiry(),
      inviterId: op.userId,
    },
  })
  const emailDelivery = await sendInvitationMail(invitation, data.name)

  await operatorAudit({
    organizationId: orgId,
    actorUserId: op.userId,
    action: 'operator.organization.provision',
    targetType: 'organization',
    targetId: orgId,
    metadata: { slug: data.slug, deploymentMode: data.deploymentMode, adminEmail: data.adminEmail },
  })

  return c.json(
    {
      organization: { id: orgId, name: data.name, slug: data.slug },
      invitationId: invitation.id,
      inviteLink: buildInviteLink(invitation.id),
      emailDelivery,
    },
    201,
  )
})

operator.get('/v1/operator/organizations/:id/commercial', async (c) => {
  const orgId = c.req.param('id')
  const org = await prisma.organization.findUnique({ where: { id: orgId } })
  if (!org) return c.json({ error: 'not_found' }, 404)

  let commercial = await prisma.organizationCommercial.findUnique({ where: { organizationId: orgId } })
  if (!commercial) {
    commercial = await createTrialCommercial(prisma, orgId, { deploymentMode: 'cloud' })
  }
  commercial = (await refreshOrgStatus(prisma, orgId)) ?? commercial

  const activeSeats = await countActiveSeats(prisma, orgId)
  const activeDevices = await prisma.device.count({
    where: { organizationId: orgId, revokedAt: null },
  })

  return c.json({
    organization: { id: org.id, name: org.name, slug: org.slug },
    commercial: commercialSummary(commercial, activeSeats, activeDevices, {
      includeProviderIds: true,
    }),
    // The insight tabs' "30 day" figures cover at most this many days.
    telemetryRetentionDays: await loadOrgRetentionDays(prisma, orgId),
  })
})

const patchCommercialSchema = z.object({
  status: z.enum(['trial', 'active', 'grace', 'suspended', 'churned']).optional(),
  planTier: z.enum(PLAN_TIERS).optional(),
  seatLimit: z.number().int().min(1).max(100_000).optional(),
  deploymentMode: z.enum(['cloud', 'self_hosted']).optional(),
  trialEndsAt: z.string().datetime().nullable().optional(),
  checkrailAgent: z.boolean().optional(),
})

operator.patch('/v1/operator/organizations/:id/commercial', async (c) => {
  const parsed = patchCommercialSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const orgId = c.req.param('id')
  const op = c.get('operator')

  const commercial = await prisma.organizationCommercial.findUnique({ where: { organizationId: orgId } })
  if (!commercial) return c.json({ error: 'not_found' }, 404)

  const { trialEndsAt, ...rest } = parsed.data
  if (rest.planTier && rest.planTier !== commercial.planTier && commercial.stripeSubscriptionId) {
    // The Stripe webhook owns a subscribed org's plan (ADR-0028); change it in Stripe.
    return c.json({ error: 'subscription_owns_plan' }, 409)
  }
  const toDate = (v: string | null) => (v === null ? null : new Date(v))
  await prisma.organizationCommercial.update({
    where: { organizationId: orgId },
    data: {
      ...(rest.planTier ? planChange(commercial, rest.planTier) : {}),
      ...rest,
      ...(trialEndsAt !== undefined ? { trialEndsAt: toDate(trialEndsAt) } : {}),
    },
  })
  // A smaller plan may put the org over its limit: start the notice now, not at the next sweep.
  const updated = (await refreshOrgStatus(prisma, orgId))!

  await operatorAudit({
    organizationId: orgId,
    actorUserId: op.userId,
    action: 'operator.commercial.update',
    targetType: 'organizationCommercial',
    targetId: orgId,
    metadata: parsed.data,
  })

  const activeSeats = await countActiveSeats(prisma, orgId)
  const activeDevices = await prisma.device.count({
    where: { organizationId: orgId, revokedAt: null },
  })

  return c.json({
    commercial: commercialSummary(updated, activeSeats, activeDevices, { includeProviderIds: true }),
  })
})

operator.post('/v1/operator/organizations/:id/suspend', async (c) => {
  const orgId = c.req.param('id')
  const op = c.get('operator')
  const parsed = z
    .object({ suspended: z.boolean() })
    .safeParse(await c.req.json().catch(() => ({ suspended: true })))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const body = parsed.data

  const commercial = await prisma.organizationCommercial.findUnique({ where: { organizationId: orgId } })
  if (!commercial) return c.json({ error: 'not_found' }, 404)

  let updated: typeof commercial
  if (body.suspended) {
    updated = await prisma.organizationCommercial.update({
      where: { organizationId: orgId },
      data: { status: 'suspended' },
    })
  } else {
    await prisma.organizationCommercial.update({
      where: { organizationId: orgId },
      data: { status: baselineCommercialStatus(commercial) },
    })
    updated = (await refreshOrgStatus(prisma, orgId)) ?? commercial
  }

  await operatorAudit({
    organizationId: orgId,
    actorUserId: op.userId,
    action: body.suspended ? 'operator.organization.suspend' : 'operator.organization.unsuspend',
    targetType: 'organization',
    targetId: orgId,
    metadata: {},
  })

  return c.json({ status: updated.status })
})

// AI Assist monthly budget (ADR-0030): it caps spend on our TypeSafe key, so only an operator sets it.
// null = DEFAULT_AI_BUDGET_USD.
operator.patch('/v1/operator/organizations/:id/ai-budget', async (c) => {
  const parsed = z
    .object({ aiMonthlyBudgetUsd: z.number().min(0).max(10_000).nullable() })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const orgId = c.req.param('id')
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true } })
  if (!org) return c.json({ error: 'not_found' }, 404)
  await prisma.organizationSettings.upsert({
    where: { organizationId: orgId },
    update: { aiMonthlyBudgetUsd: parsed.data.aiMonthlyBudgetUsd },
    create: { organizationId: orgId, aiMonthlyBudgetUsd: parsed.data.aiMonthlyBudgetUsd },
  })
  await operatorAudit({
    organizationId: orgId,
    actorUserId: c.get('operator').userId,
    action: 'operator.ai_budget.update',
    targetType: 'organization_settings',
    targetId: orgId,
    metadata: parsed.data,
  })
  return c.json({ aiMonthlyBudgetUsd: parsed.data.aiMonthlyBudgetUsd })
})

operator.get('/v1/operator/organizations/:id/usage', async (c) => {
  const orgId = c.req.param('id')
  const activeSeats = await countActiveSeats(prisma, orgId)
  const activeDevices = await prisma.device.count({
    where: { organizationId: orgId, revokedAt: null },
  })
  return c.json({ activeSeats, activeDevices })
})

operator.get('/v1/operator/organizations/:id/invitations', async (c) => {
  const rows = await listPendingInvitations(c.req.param('id'))
  return c.json({
    invitations: rows.map((row) => ({
      id: row.id,
      email: row.email,
      role: row.role ?? 'member',
      expiresAt: row.expiresAt.toISOString(),
      expired: !isPendingInvitation(row),
      inviteLink: buildInviteLink(row.id),
    })),
    emailEnabled,
  })
})

operator.post('/v1/operator/organizations/:id/invitations/:invitationId/resend', async (c) => {
  const result = await resendInvitation(c.req.param('id'), c.req.param('invitationId'))
  if (!result) return c.json({ error: 'not_found' }, 404)
  await operatorAudit({
    organizationId: c.req.param('id'),
    actorUserId: c.get('operator').userId,
    action: 'operator.invitation.resend',
    targetType: 'invitation',
    targetId: c.req.param('invitationId'),
  })
  return c.json({ expiresAt: result.expiresAt.toISOString(), emailDelivery: result.email })
})

operator.delete('/v1/operator/organizations/:id/invitations/:invitationId', async (c) => {
  if (!(await revokeInvitation(c.req.param('id'), c.req.param('invitationId')))) {
    return c.json({ error: 'not_found' }, 404)
  }
  await operatorAudit({
    organizationId: c.req.param('id'),
    actorUserId: c.get('operator').userId,
    action: 'operator.invitation.revoke',
    targetType: 'invitation',
    targetId: c.req.param('invitationId'),
  })
  return c.json({ ok: true })
})

// Break-glass sign-in link for anyone in the org who does not sign in through SSO.
operator.post('/v1/operator/organizations/:id/sign-in-link', async (c) => {
  const parsed = z.object({ email: z.string().email() }).safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const member = await prisma.member.findFirst({
    where: { organizationId: c.req.param('id'), user: { email: parsed.data.email.toLowerCase() } },
    include: { user: { select: { id: true, email: true } } },
  })
  if (!member) return c.json({ error: 'not_found', detail: 'no member with that email in this organization' }, 404)
  const refusal = resetRefusal(
    { ssoManaged: await ssoManagedEmail(member.user.email), isAdmin: false, otherActiveOrganizations: 0 },
    'operator',
  )
  if (refusal) return c.json({ error: refusal }, 403)
  const result = await issueSignInLink(member.user, c.req.param('id'))
  if (result.deliveryFailed) return c.json({ error: 'mail_delivery_failed' }, 502)
  await operatorAudit({
    organizationId: c.req.param('id'),
    actorUserId: c.get('operator').userId,
    action: 'operator.sign_in_link.issue',
    targetType: 'member',
    targetId: member.id,
    metadata: { emailed: result.emailed },
  })
  return c.json(result)
})

// --- Users: basic helpers for supporting an org's people from the operator console ---

const orgRole = z.enum(['owner', 'admin', 'member'])

/** An org always keeps one active owner, so someone can still run it. */
export function orphansOrg(
  target: { role: string; active: boolean },
  change: { role?: string; active?: boolean },
  otherActiveOwners: number,
): boolean {
  const ownerBefore = target.role === 'owner' && target.active
  const ownerAfter = (change.role ?? target.role) === 'owner' && (change.active ?? target.active)
  return ownerBefore && !ownerAfter && otherActiveOwners === 0
}

operator.get('/v1/operator/organizations/:id/members', async (c) => {
  const members = await prisma.member.findMany({
    where: { organizationId: c.req.param('id') },
    include: { user: { select: { email: true, name: true } } },
    orderBy: { createdAt: 'asc' },
  })
  return c.json({
    members: members.map((m) => ({
      id: m.id,
      email: m.user.email,
      name: m.user.name,
      role: m.role,
      active: m.active,
      createdAt: m.createdAt.toISOString(),
    })),
  })
})

operator.patch('/v1/operator/organizations/:id/members/:memberId', async (c) => {
  const parsed = z
    .object({ role: orgRole.optional(), active: z.boolean().optional() })
    .refine((b) => b.role !== undefined || b.active !== undefined, 'role or active required')
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const orgId = c.req.param('id')
  const op = c.get('operator')
  const target = await prisma.member.findFirst({ where: { id: c.req.param('memberId'), organizationId: orgId } })
  if (!target) return c.json({ error: 'not_found' }, 404)

  const { role, active } = parsed.data
  // Reactivation goes through prisma (not the transaction) for the seat-limit check in db.ts.
  // Only `active: true` goes this way: it never removes an owner, so it needs no owner lock.
  if (active === true && !target.active) {
    try {
      await prisma.member.update({ where: { id: target.id }, data: { active: true } })
    } catch (err) {
      if (err instanceof CommercialError) return c.json({ error: err.code, detail: err.message }, err.status)
      throw err
    }
  }
  // A role change or deactivation runs under the same owner lock as PATCH /v1/members/:id/active,
  // against the member as it is under the lock, so concurrent changes cannot remove the last owner.
  if (role !== undefined || active === false) {
    const change = { ...(role !== undefined ? { role } : {}), ...(active === false ? { active: false } : {}) }
    const outcome = await prismaBase.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('org-owner:' || ${orgId}))`
      const current = await tx.member.findUniqueOrThrow({ where: { id: target.id }, select: { role: true, active: true } })
      const otherActiveOwners = await tx.member.count({
        where: { organizationId: orgId, role: 'owner', active: true, id: { not: target.id } },
      })
      if (orphansOrg(current, change, otherActiveOwners)) return 'last_owner' as const
      await tx.member.update({ where: { id: target.id }, data: change })
      if (active === false) await revokeMemberSessions(tx, orgId, target.id, {})
      return 'ok' as const
    })
    if (outcome === 'last_owner') return c.json({ error: 'last_owner', detail: 'make someone else owner first' }, 409)
  }
  await operatorAudit({
    organizationId: orgId,
    actorUserId: op.userId,
    action: 'operator.member.update',
    targetType: 'member',
    targetId: target.id,
    metadata: { from: { role: target.role, active: target.active }, to: parsed.data },
  })
  // After commit and after the audit row: this step calls each provider.
  if (active === false) {
    await revokeLinkedAccounts({ organizationId: orgId, memberId: target.id }, 'member_deactivated', {
      userId: op.userId,
      actorType: 'operator',
    })
  }
  return c.json({ ok: true })
})

/** Invite someone, or re-send the pending invitation that email already has. */
operator.post('/v1/operator/organizations/:id/invitations', async (c) => {
  const parsed = z
    .object({ email: z.string().trim().email(), role: orgRole.default('member') })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const orgId = c.req.param('id')
  const op = c.get('operator')
  const email = parsed.data.email.toLowerCase()
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { name: true } })
  if (!org) return c.json({ error: 'not_found' }, 404)

  const member = await prisma.member.findFirst({ where: { organizationId: orgId, user: { email } } })
  if (member) {
    return c.json(
      { error: 'already_member', detail: member.active ? 'already a member' : 'a deactivated member: reactivate them instead' },
      409,
    )
  }

  const pending = await prisma.invitation.findFirst({ where: { organizationId: orgId, email, status: 'pending' } })
  let invitation, emailDelivery
  if (pending) {
    invitation = await prisma.invitation.update({ where: { id: pending.id }, data: { role: parsed.data.role } })
    emailDelivery = (await resendInvitation(orgId, pending.id))!.email
  } else {
    try {
      await assertCanEnroll(prisma, orgId)
    } catch (err) {
      if (err instanceof CommercialError) return c.json({ error: err.code, detail: err.message }, err.status)
      throw err
    }
    // Direct write, as at provisioning: the operator is not a Member.
    invitation = await prisma.invitation.create({
      data: {
        id: randomUUID(),
        organizationId: orgId,
        email,
        role: parsed.data.role,
        status: 'pending',
        expiresAt: invitationExpiry(),
        inviterId: op.userId,
      },
    })
    emailDelivery = await sendInvitationMail(invitation, org.name)
  }

  await operatorAudit({
    organizationId: orgId,
    actorUserId: op.userId,
    action: pending ? 'operator.invitation.resend' : 'operator.invitation.create',
    targetType: 'invitation',
    targetId: invitation.id,
    metadata: { email, role: parsed.data.role },
  })
  return c.json(
    { invitationId: invitation.id, inviteLink: buildInviteLink(invitation.id), emailDelivery, resent: !!pending },
    pending ? 200 : 201,
  )
})

/**
 * Delete an org and everything it owns. Every table with an `organizationId` column is
 * cleared, so a new org-scoped table is covered without touching this; foreign keys inside
 * the org all cascade. Users stay (they may belong to other orgs), and so do SkillPack blobs,
 * which are content-addressed and may be shared.
 * ponytail: blobs no SkillPackVersion references any more are left behind; a blob GC is the
 * upgrade path if that storage matters.
 */
export async function deleteOrganization(organizationId: string): Promise<void> {
  const tables = await prismaBase.$queryRaw<{ table_name: string }[]>`
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = current_schema() AND c.column_name = 'organizationId' AND t.table_type = 'BASE TABLE'`
  await prismaBase.$transaction([
    prismaBase.session.updateMany({
      where: { activeOrganizationId: organizationId },
      data: { activeOrganizationId: null, activeTeamId: null },
    }),
    // Table names come from the catalog, not from the request.
    ...tables.map((t) =>
      prismaBase.$executeRawUnsafe(`DELETE FROM "${t.table_name}" WHERE "organizationId" = $1`, organizationId),
    ),
    prismaBase.organization.delete({ where: { id: organizationId } }),
  ])
}

operator.delete('/v1/operator/organizations/:id', async (c) => {
  const orgId = c.req.param('id')
  const op = c.get('operator')
  const org = await prisma.organization.findUnique({ where: { id: orgId } })
  if (!org) return c.json({ error: 'not_found' }, 404)

  const body = z.object({ confirmSlug: z.string() }).safeParse(await c.req.json().catch(() => null))
  if (!body.success || body.data.confirmSlug !== org.slug) {
    return c.json({ error: 'confirm_slug_mismatch', message: 'Type the org ID to confirm' }, 400)
  }
  const commercial = await prisma.organizationCommercial.findUnique({ where: { organizationId: orgId } })
  if (commercial?.stripeSubscriptionId) {
    return c.json({ error: 'has_subscription', message: 'Cancel the Stripe subscription first' }, 409)
  }

  await deleteOrganization(orgId)
  // Written after the delete, so this entry outlives the org's own audit log.
  await operatorAudit({
    organizationId: orgId,
    actorUserId: op.userId,
    action: 'operator.organization.delete',
    targetType: 'organization',
    targetId: orgId,
    metadata: { name: org.name, slug: org.slug },
  })
  return c.json({ deleted: true })
})

// Platform operators: any operator can grant or revoke another.
// ponytail: platform-level audit rows use the org ID 'platform' (auditLog.organizationId is required, no FK).
const PLATFORM_AUDIT_ORG = 'platform'

operator.get('/v1/operator/operators', async (c) => {
  const rows = await prisma.platformOperator.findMany({
    include: { user: { select: { email: true, name: true } } },
    orderBy: { grantedAt: 'asc' },
  })
  return c.json({
    operators: rows.map((r) => ({
      userId: r.userId,
      email: r.user.email,
      name: r.user.name,
      source: r.source,
      grantedAt: r.grantedAt.toISOString(),
    })),
  })
})

operator.post('/v1/operator/operators', async (c) => {
  const body = z.object({ email: z.string().email() }).safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.json({ error: 'invalid_request', issues: body.error.issues }, 400)
  const op = c.get('operator')
  const email = body.data.email.toLowerCase()
  // Needs an existing account: the console only opens for someone who has signed in to an org.
  const user = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } })
  if (!user) {
    return c.json({ error: 'user_not_found', message: 'No account with that email. Invite them to an organization and have them sign in once.' }, 404)
  }
  const existing = await prisma.platformOperator.findUnique({ where: { userId: user.id } })
  if (existing) return c.json({ error: 'already_operator' }, 409)

  await prisma.platformOperator.create({ data: { userId: user.id, source: `operator:${op.userId}` } })
  await operatorAudit({
    organizationId: PLATFORM_AUDIT_ORG,
    actorUserId: op.userId,
    action: 'operator.platform_operator.grant',
    targetType: 'user',
    targetId: user.id,
    metadata: { email: user.email },
  })
  return c.json({ userId: user.id, email: user.email }, 201)
})

operator.delete('/v1/operator/operators/:userId', async (c) => {
  const op = c.get('operator')
  const userId = c.req.param('userId')
  // Never yourself, so at least one operator always remains.
  if (userId === op.userId) return c.json({ error: 'cannot_remove_self' }, 400)
  const { count } = await prisma.platformOperator.deleteMany({ where: { userId } })
  if (!count) return c.json({ error: 'not_found' }, 404)
  await operatorAudit({
    organizationId: PLATFORM_AUDIT_ORG,
    actorUserId: op.userId,
    action: 'operator.platform_operator.revoke',
    targetType: 'user',
    targetId: userId,
  })
  return c.json({ removed: true })
})
