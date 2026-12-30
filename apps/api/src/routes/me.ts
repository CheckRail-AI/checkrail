import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { auth } from '../auth.js'
import { prisma } from '../db.js'
import { audit } from '../lib/audit.js'
import { googleWorkspaceDomain } from '../lib/auto-join.js'
import { consentRequired, consentState, recordConsent } from '../lib/consent.js'
import { commercialSummary, countActiveSeats, refreshOrgStatus } from '../lib/commercial.js'
import { isPlatformOperator } from '../middleware/operator.js'
import { CHECKRAIL_ADMINS_TEAM, seedCheckRailAdminsSafely } from '../catalog/seed-checkrail-admins.js'
import { env } from '../env.js'
import { listOrgDomains } from '../lib/org-domain.js'
import { CONTROL_PLANE_MCP_PATH } from '../lib/mcp-oauth.js'
import { hasScopedSession, resolveSessionScope, ssoManagedEmail } from '../lib/onboarding.js'
import { emailInProviderDomain } from '../lib/sso.js'
import { hasRole, loadMemberContext, requireMember, resolveProductRoles } from '../middleware/session.js'

export const me = new Hono()

const trustedOrigin = (c: Context) => c.req.header('origin') === env.adminOrigin

// ponytail: regex UA heuristic for session labels; replace with a proper parser if device analytics expand.
export function describeUserAgent(ua: string | null | undefined): string {
  const raw = ua?.trim()
  if (!raw) return 'Web browser'
  let os: string | null = null
  if (/iPhone|iPad|iPod/i.test(raw)) os = 'iOS'
  else if (/Android/i.test(raw)) os = 'Android'
  else if (/Mac OS X|Macintosh/i.test(raw)) os = 'macOS'
  else if (/Windows/i.test(raw)) os = 'Windows'
  else if (/Linux/i.test(raw)) os = 'Linux'

  let browser: string | null = null
  if (/Edg\//i.test(raw)) browser = 'Edge'
  else if (/Firefox\//i.test(raw)) browser = 'Firefox'
  else if (/Chrome\//i.test(raw) && !/Edg\//i.test(raw) && !/OPR\//i.test(raw)) browser = 'Chrome'
  else if (/Safari\//i.test(raw) && !/Chrome\//i.test(raw)) browser = 'Safari'

  if (browser && os) return `${browser} on ${os}`
  return browser ?? os ?? 'Web browser'
}

/** The orgs this user is an active Member of, for the org switcher. */
async function listOrganizations(userId: string, scopedOrganizationId?: string | null) {
  const rows = await prisma.member.findMany({
    where: { userId, active: true, ...(scopedOrganizationId ? { organizationId: scopedOrganizationId } : {}) },
    select: { organization: { select: { id: true, name: true, slug: true } } },
    orderBy: { createdAt: 'asc' },
  })
  return rows.map((r) => r.organization)
}

me.get('/v1/me', async (c) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) return c.json({ error: 'unauthenticated' }, 401)

  const scope = await resolveSessionScope(session.session.id)
  if (scope.scoped && 'error' in scope) return c.json({ error: scope.error }, 403)
  const scopedOrganizationId = scope.scoped ? scope.organizationId : null

  const [memberResult, organizations] = await Promise.all([
    loadMemberContext(c),
    listOrganizations(session.user.id, scopedOrganizationId),
  ])
  if ('error' in memberResult) {
    const isPlatformOperatorFlag = await isPlatformOperator(session.user.id, session.session.id)
    // Signed in but in no org, or in several with none chosen: the admin shows the org
    // picker, or "create an organization". Anything else is a real refusal.
    if (memberResult.error === 'no_active_organization' || memberResult.error === 'not_a_member') {
      return c.json({
        user: { id: session.user.id, email: session.user.email, name: session.user.name, emailVerified: session.user.emailVerified },
        organization: null,
        organizations,
        canCreateOrganization: !scope.scoped && (env.selfServeSignup || env.openSignup),
        member: null,
        productRoles: [],
        consent: scope.scoped ? null : await consentState(session.user.id, null),
        isPlatformOperator: isPlatformOperatorFlag,
        billing: null,
        entitlements: { checkrailAgent: false },
      })
    }
    return c.json({ error: memberResult.error }, memberResult.status)
  }

  const ctx = memberResult
  const [organization, isPlatformOperatorFlag, commercial, homePreference, consent] = await Promise.all([
    prisma.organization.findUnique({
      where: { id: ctx.organizationId },
      select: { id: true, name: true, slug: true },
    }),
    isPlatformOperator(ctx.userId, session.session.id),
    prisma.organizationCommercial.findUnique({ where: { organizationId: ctx.organizationId } }),
    prisma.memberHomePreference.findUnique({ where: { memberId: ctx.memberId }, select: { hidden: true } }),
    // A link an admin passed on by hand does not prove who opened it: it is never asked to agree to anything.
    scope.scoped ? null : consentState(ctx.userId, ctx),
  ])

  let billing = null
  if (commercial) {
    const refreshed = (await refreshOrgStatus(prisma, ctx.organizationId)) ?? commercial
    const activeSeats = await countActiveSeats(prisma, ctx.organizationId)
    billing = commercialSummary(refreshed, activeSeats, 0)
  }

  return c.json({
    user: { id: ctx.userId, email: ctx.userEmail, name: session.user.name, emailVerified: session.user.emailVerified },
    organization,
    organizations,
    canCreateOrganization: !scope.scoped && (env.selfServeSignup || env.openSignup),
    member: { id: ctx.memberId, orgRole: ctx.orgRole },
    homeHidden: homePreference?.hidden ?? [],
    productRoles: ctx.productRoles,
    consent,
    isPlatformOperator: isPlatformOperatorFlag,
    billing,
    // No commercial row (dev seeds, pre-billing orgs) means nothing to restrict.
    entitlements: { checkrailAgent: commercial?.checkrailAgent ?? true },
    connectorHostUrl: env.connectorHostUrl ?? null,
  })
})

/**
 * Accept the Terms, or opt in to or out of marketing emails. Asked for after sign-in, not on the
 * sign-up form, so every way in (email link, Google, SSO, invitation, auto-join) meets it.
 */
me.post('/v1/me/consent', async (c) => {
  if (!trustedOrigin(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  if (!consentRequired()) return c.json({ error: 'not_found' }, 404)
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) return c.json({ error: 'unauthenticated' }, 401)
  if (await hasScopedSession(session.session.id)) {
    return c.json({ error: 'session_scoped', detail: 'This requires a full sign-in.' }, 403)
  }
  const parsed = z
    .object({
      terms: z.literal(true).optional(),
      /** The organization the Terms shown would bind. Absent: the wording for someone who binds none. */
      organizationId: z.string().optional(),
      marketing: z.boolean().optional(),
    })
    .refine((v) => v.terms !== undefined || v.marketing !== undefined)
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const { terms, organizationId = null, marketing } = parsed.data
  // The proof German courts ask for: the inbox's owner opted in, not someone who typed the address.
  if (marketing && !session.user.emailVerified) return c.json({ error: 'email_not_verified' }, 403)
  const member = await loadMemberContext(c)
  const ctx = 'error' in member ? null : member
  // The role or the active organization can change while the page is open: never record a wording nobody saw.
  if (terms && organizationId !== (ctx?.orgRole === 'owner' ? ctx.organizationId : null)) {
    return c.json({ error: 'consent_scope_changed' }, 409)
  }
  await recordConsent(session.user.id, {
    ...(terms ? { terms: { organizationId } } : {}),
    ...(marketing === undefined ? {} : { marketing }),
  })
  return c.json({ consent: await consentState(session.user.id, ctx) })
})

/** Optional parts of Home a Member can hide for themselves. */
const homeSections = ['guide', 'welcome'] as const

me.put('/v1/me/home', requireMember(), async (c) => {
  const parsed = z.object({ hidden: z.array(z.enum(homeSections)) }).safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const { memberId } = c.get('member')
  const hidden = [...new Set(parsed.data.hidden)]
  await prisma.memberHomePreference.upsert({ where: { memberId }, create: { memberId, hidden }, update: { hidden } })
  return c.json({ homeHidden: hidden })
})

/**
 * Steps an org can do without: small teams have nobody to tell, and not everyone runs an IdP.
 * The rest are what CheckRail is for; an admin who wants none of it hides the whole guide.
 */
const skippableSteps = ['sso', 'team'] as const

me.put('/v1/me/onboarding/steps/:step', requireMember(), async (c) => {
  const ctx = c.get('member')
  if (!hasRole(ctx.productRoles, 'admin')) return c.json({ error: 'forbidden', required: 'admin' }, 403)
  const step = z.enum(skippableSteps).safeParse(c.req.param('step'))
  if (!step.success) return c.json({ error: 'step_not_skippable' }, 400)
  const body = z.object({ skipped: z.boolean() }).safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.json({ error: 'invalid_request', issues: body.error.issues }, 400)
  const { organizationId } = ctx
  // ponytail: read then write; two admins skipping different steps in the same instant can lose one, and it is one click to redo.
  const current = await prisma.organizationSettings.findUnique({ where: { organizationId }, select: { onboardingSkipped: true } })
  const others = (current?.onboardingSkipped ?? []).filter((s) => s !== step.data)
  const onboardingSkipped = body.data.skipped ? [...others, step.data] : others
  await prisma.organizationSettings.upsert({
    where: { organizationId },
    create: { organizationId, onboardingSkipped },
    update: { onboardingSkipped },
  })
  await audit({
    organizationId,
    actorMemberId: ctx.memberId,
    action: body.data.skipped ? 'onboarding.step.skip' : 'onboarding.step.unskip',
    targetType: 'organization',
    targetId: organizationId,
    metadata: { step: step.data },
  })
  return c.json({ skipped: onboardingSkipped })
})

/**
 * Get started: steps that tick themselves from existing tables on every call; the UI never
 * ticks one. The only stored state is which optional steps an admin skipped.
 * Admins only; others get 403.
 */
me.get('/v1/me/onboarding', requireMember(), async (c) => {
  const ctx = c.get('member')
  if (!hasRole(ctx.productRoles, 'admin')) return c.json({ error: 'forbidden', required: 'admin' }, 403)
  const org = ctx.organizationId

  // Orgs provisioned by an operator had no member at creation: seed on the first admin visit.
  await seedCheckRailAdminsSafely(org, ctx.memberId)
  const team = await prisma.team.findFirst({ where: { organizationId: org, name: CHECKRAIL_ADMINS_TEAM } })
  if (team && (await prisma.teamMember.count({ where: { teamId: team.id } })) === 0) {
    await prisma.teamMember.create({
      data: { id: crypto.randomUUID(), teamId: team.id, userId: ctx.userId, createdAt: new Date() },
    })
  }

  const [organization, orgDomainState, ssoProviders, connector, aiTool, firstCall, connected, activeMembers, settings] = await Promise.all([
    prisma.organization.findUniqueOrThrow({ where: { id: org }, select: { slug: true } }),
    listOrgDomains(prisma, org),
    prisma.ssoProvider.findMany({ where: { organizationId: org }, select: { providerId: true, issuer: true } }),
    prisma.mcpServer.findFirst({ where: { organizationId: org, status: 'enabled' }, orderBy: { enabledAt: 'asc' }, select: { name: true } }),
    prisma.mcpClientGrant.findFirst({
      where: { organizationId: org, kind: 'gateway' },
      orderBy: { createdAt: 'asc' },
      select: { oauthClient: { select: { clientName: true } }, member: { select: { user: { select: { name: true, email: true } } } } },
    }),
    // "Reaches a connector": an allowed call that got to the upstream, ok or not.
    prisma.invocationEvent.findFirst({
      where: { organizationId: org, memberId: ctx.memberId, status: { in: ['ok', 'error'] } },
      orderBy: { startedAt: 'asc' },
      select: { mcpServerId: true, toolName: true },
    }),
    prisma.member.count({ where: { organizationId: org, active: true, mcpClientGrants: { some: { kind: 'gateway', revokedAt: null } } } }),
    prisma.member.count({ where: { organizationId: org, active: true } }),
    prisma.organizationSettings.findUnique({ where: { organizationId: org }, select: { onboardingSkipped: true } }),
  ])
  const ssoMembers = ssoProviders.length
    ? await prisma.member.count({
        where: { organizationId: org, active: true, user: { accounts: { some: { providerId: { in: ssoProviders.map((p) => p.providerId) } } } } },
      })
    : 0
  const issuer = ssoProviders[0]?.issuer
  const ssoName = issuer ? (URL.canParse(issuer) ? new URL(issuer).hostname : issuer) : null
  const who = aiTool ? aiTool.member.user.name || aiTool.member.user.email : null
  const verifiedDomains = orgDomainState.domains.filter((d) => d.verified)
  // Google Workspace on the company's own verified domain is company sign-in too, no IdP setup needed.
  const workspace = ssoMembers > 0 ? null : await googleWorkspaceDomain(org, verifiedDomains.map((d) => d.domain))
  const skipped = new Set(settings?.onboardingSkipped)
  const pendingDomains = orgDomainState.domains.filter((d) => !d.verified && d.record)
  const domainStep =
    orgDomainState.domains.length > 0
      ? {
          domain: {
            done: verifiedDomains.length > 0,
            note:
              verifiedDomains.length === 1
                ? `${verifiedDomains[0]!.domain} verified`
                : verifiedDomains.length > 1
                  ? `${verifiedDomains.length} domains verified`
                  : null,
          },
        }
      : {}
  const pendingDomainRecords =
    verifiedDomains.length === 0
      ? pendingDomains.map((d) => ({ id: d.id, domain: d.domain, host: d.record!.host, value: d.record!.value }))
      : []
  const pendingDomainRecord = pendingDomainRecords[0]
    ? { domain: pendingDomainRecords[0].domain, host: pendingDomainRecords[0].host, value: pendingDomainRecords[0].value }
    : null

  return c.json({
    orgEndpoint: env.gatewayUrl ? `${env.gatewayUrl}/org/${organization.slug}/mcp` : null,
    // "Set up by chatting": the CheckRail MCP Server, the old guide's first step.
    mcpUrl: `${env.betterAuthUrl}${CONTROL_PLANE_MCP_PATH}`,
    domainRecord: pendingDomainRecord,
    domainRecords: pendingDomainRecords,
    steps: {
      ...domainStep,
      sso: {
        done: ssoMembers > 0 || workspace !== null,
        skipped: skipped.has('sso'),
        note: workspace ? `Signed in with Google Workspace at ${workspace}` : ssoName ? `${ssoName} connected · ${ssoMembers} member${ssoMembers === 1 ? '' : 's'} signed in with SSO` : null,
      },
      connector: { done: Boolean(connector), note: connector ? `${connector.name} enabled` : null },
      aitool: {
        done: Boolean(aiTool),
        note: aiTool ? `${aiTool.oauthClient.clientName ?? 'An AI tool'} connected · first sign-in by ${who}` : null,
      },
      firstcall: { done: Boolean(firstCall), note: firstCall ? `First call: ${firstCall.mcpServerId} · ${firstCall.toolName}` : null },
      team: {
        // Three people, or everyone when the whole team is two.
        done: connected >= 3 || (activeMembers === 2 && connected === 2),
        skipped: skipped.has('team'),
        note: `${connected} member${connected === 1 ? '' : 's'} connected`,
        connected,
      },
    },
  })
})

// --- User profile & browser sessions (any signed-in User) -------------------

me.get('/v1/me/profile', async (c) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) return c.json({ error: 'unauthenticated' }, 401)

  const scope = await resolveSessionScope(session.session.id)
  if (scope.scoped && 'error' in scope) return c.json({ error: scope.error }, 403)
  const scopedOrganizationId = scope.scoped ? scope.organizationId : null

  const [user, accounts, sessions, memberships, operatorFlag, memberCtx, ssoManaged] = await Promise.all([
    prisma.user.findUniqueOrThrow({
      where: { id: session.user.id },
      select: { id: true, name: true, email: true, emailVerified: true, createdAt: true },
    }),
    prisma.account.findMany({
      where: { userId: session.user.id, providerId: 'google' },
      select: { providerId: true },
    }),
    // Never select or return Session.token. Scoped sessions only see themselves.
    prisma.session.findMany({
      where: {
        userId: session.user.id,
        expiresAt: { gt: new Date() },
        ...(scope.scoped ? { id: session.session.id } : {}),
      },
      select: { id: true, ipAddress: true, userAgent: true, createdAt: true, updatedAt: true, expiresAt: true },
      orderBy: { updatedAt: 'desc' },
    }),
    prisma.member.findMany({
      where: {
        userId: session.user.id,
        active: true,
        ...(scopedOrganizationId ? { organizationId: scopedOrganizationId } : {}),
      },
      include: { organization: { select: { id: true, name: true, slug: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    isPlatformOperator(session.user.id, session.session.id),
    loadMemberContext(c),
    ssoManagedEmail(session.user.email),
  ])

  const memberIds = memberships.map((m) => m.id)
  const orgIds = memberships.map((m) => m.organizationId)
  const [roleRows, teamRows, ssoProviders] = await Promise.all([
    memberIds.length
      ? prisma.productRoleAssignment.findMany({
          where: { memberId: { in: memberIds } },
          select: { memberId: true, role: true },
        })
      : Promise.resolve([]),
    orgIds.length
      ? prisma.teamMember.findMany({
          where: { userId: session.user.id, team: { organizationId: { in: orgIds } } },
          select: { team: { select: { organizationId: true, name: true } } },
        })
      : Promise.resolve([]),
    ssoManaged
      ? prisma.ssoProvider.findMany({
          where: {
            domainVerified: true,
            ...(scopedOrganizationId ? { organizationId: scopedOrganizationId } : {}),
          },
          select: { providerId: true, domain: true, issuer: true },
        })
      : Promise.resolve([]),
  ])

  const matchedSso = ssoProviders.find((p) => emailInProviderDomain(user.email, p.domain)) ?? null
  const sso = matchedSso
    ? {
        providerId: matchedSso.providerId,
        domain: matchedSso.domain,
        issuerHost: URL.canParse(matchedSso.issuer) ? new URL(matchedSso.issuer).hostname : matchedSso.issuer,
      }
    : null

  const activeOrgId = !('error' in memberCtx) ? memberCtx.organizationId : null

  return c.json({
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      createdAt: user.createdAt.toISOString(),
    },
    isPlatformOperator: operatorFlag,
    signInMethods: {
      emailLink: !ssoManaged,
      googleLinked: accounts.some((a) => a.providerId === 'google'),
      googleAvailable: Boolean(env.google) && !ssoManaged,
      sso,
    },
    sessions: sessions.map((s) => ({
      id: s.id,
      current: s.id === session.session.id,
      browser: describeUserAgent(s.userAgent),
      ipAddress: s.ipAddress ?? null,
      createdAt: s.createdAt.toISOString(),
      lastActiveAt: s.updatedAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
    })),
    memberships: memberships.map((m) => ({
      memberId: m.id,
      organizationId: m.organization.id,
      organizationName: m.organization.name,
      organizationSlug: m.organization.slug,
      orgRole: m.role,
      productRoles: resolveProductRoles(
        m.role,
        roleRows.filter((r) => r.memberId === m.id),
      ),
      teams: teamRows
        .filter((t) => t.team.organizationId === m.organizationId)
        .map((t) => t.team.name)
        .sort(),
      current: activeOrgId === m.organization.id,
    })),
  })
})

me.patch('/v1/me/profile', async (c) => {
  if (!trustedOrigin(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) return c.json({ error: 'unauthenticated' }, 401)
  if (await hasScopedSession(session.session.id)) {
    return c.json({ error: 'session_scoped', detail: 'Profile changes require a full sign-in.' }, 403)
  }
  const parsed = z
    .object({ name: z.string().trim().min(1).max(120) })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const user = await prisma.user.update({
    where: { id: session.user.id },
    data: { name: parsed.data.name },
    select: { id: true, name: true, email: true, emailVerified: true },
  })
  return c.json({ user })
})

me.post('/v1/me/sessions/:id/revoke', async (c) => {
  if (!trustedOrigin(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) return c.json({ error: 'unauthenticated' }, 401)
  if (await hasScopedSession(session.session.id)) {
    return c.json({ error: 'session_scoped', detail: 'Session management requires a full sign-in.' }, 403)
  }
  const id = c.req.param('id')
  if (id === session.session.id) {
    return c.json({ error: 'cannot_revoke_current_session', detail: 'Use Sign out to end your current session.' }, 400)
  }
  const deleted = await prisma.session.deleteMany({
    where: { id, userId: session.user.id },
  })
  if (deleted.count === 0) return c.json({ error: 'not_found' }, 404)
  return c.json({ ok: true })
})

me.post('/v1/me/sessions/revoke-others', async (c) => {
  if (!trustedOrigin(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) return c.json({ error: 'unauthenticated' }, 401)
  if (await hasScopedSession(session.session.id)) {
    return c.json({ error: 'session_scoped', detail: 'Session management requires a full sign-in.' }, 403)
  }
  const deleted = await prisma.session.deleteMany({
    where: { userId: session.user.id, id: { not: session.session.id } },
  })
  return c.json({ ok: true, revoked: deleted.count })
})
