import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { auth } from '../auth.js'
import { prisma } from '../db.js'
import { env } from '../env.js'
import { captureProductEvent, hasAnalyticsConsent } from '../lib/analytics.js'
import { audit } from '../lib/audit.js'
import { consentRequired, recordConsent } from '../lib/consent.js'
import { accessRequestMail, sendMail } from '../lib/mailer.js'
import {
  dnsHasRecord,
  domainOwner,
  domainRecord,
  emailDomain,
  isFreeMailDomain,
  isReservedOrgSlug,
  listOrgDomains,
  MAX_DOMAINS_PER_ORG,
  newDomainToken,
  normalizeDomain,
  splitDomainInput,
  syncLegacySettingsDomain,
} from '../lib/org-domain.js'
import { PLAN_SEAT_LIMITS } from '../lib/commercial.js'
import { hasScopedSession } from '../lib/onboarding.js'
import { rateLimit, rateLimitByKey } from '../middleware/rate-limit.js'
import { requireMember, requireProductRole } from '../middleware/session.js'

/** Self-serve sign-up: start an org with company domain(s); verify them by DNS TXT. */
export const signup = new Hono()

const consoleOrigin = (c: Context) => c.req.header('origin') === env.adminOrigin
const enabled = () => env.selfServeSignup || env.openSignup

/** The signed-in user, who must have confirmed their email (dev open sign-up excepted). */
async function verifiedUser(c: Context) {
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) return { error: c.json({ error: 'unauthenticated' }, 401) }
  if (await hasScopedSession(session.session.id)) {
    return { error: c.json({ error: 'session_scoped', detail: 'Sign in directly to create or request access to an organization.' }, 403) }
  }
  if (!session.user.emailVerified && !env.openSignup) return { error: c.json({ error: 'email_not_verified' }, 403) }
  return { user: session.user }
}

/** A domain the org may claim: well-formed, not a free-mail domain. */
function claimable(input: string): { domain: string } | { error: 'invalid_domain' | 'free_mail_domain' } {
  const domain = normalizeDomain(input)
  if (!domain) return { error: 'invalid_domain' }
  if (isFreeMailDomain(domain)) return { error: 'free_mail_domain' }
  return { domain }
}

/** Validate and deduplicate a list of raw domain inputs. */
function parseClaimableDomains(
  rawList: string[],
): { domains: string[] } | { error: 'invalid_domain' | 'free_mail_domain'; domain: string } {
  const seen = new Set<string>()
  const domains: string[] = []
  for (const raw of rawList) {
    const claim = claimable(raw)
    if ('error' in claim) return { error: claim.error, domain: raw }
    if (!seen.has(claim.domain)) {
      seen.add(claim.domain)
      domains.push(claim.domain)
    }
  }
  if (domains.length === 0) return { error: 'invalid_domain', domain: '' }
  return { domains }
}

const createSchema = z.object({
  name: z.string().trim().min(1).max(128),
  slug: z.string().min(2).max(64).regex(/^[a-z0-9-]+$/),
  /** Required for free-mail addresses; defaults to the email's domain otherwise. Accepts comma-separated domains. */
  domain: z.string().max(2000).optional(),
  /** Optional list of domains to claim at org creation. */
  domains: z.array(z.string().max(253)).max(MAX_DOMAINS_PER_ORG).optional(),
  /** The Terms, accepted for the organization. Required on the hosted service. */
  acceptTerms: z.boolean().optional(),
  /** The optional marketing emails box. Only a tick is recorded. */
  marketing: z.boolean().optional(),
})

// ponytail: the dev seed and smoke scripts create every org here (CHECKRAIL_OPEN_SIGNUP=1, one IP),
// so open sign-up lifts the per-IP cap; open sign-up already lets anyone create an account.
signup.post('/v1/signup/organization', rateLimit({ windowMs: 3600_000, max: env.openSignup ? 1000 : 10 }), async (c) => {
  if (!enabled()) return c.json({ error: 'signup_disabled' }, 404)
  if (!consoleOrigin(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const who = await verifiedUser(c)
  if ('error' in who) return who.error
  const parsed = createSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  if (consentRequired() && parsed.data.acceptTerms !== true) return c.json({ error: 'terms_required' }, 400)
  if (isReservedOrgSlug(parsed.data.slug)) return c.json({ error: 'slug_reserved' }, 400)

  const fromEmail = emailDomain(who.user.email)
  let rawList: string[]
  if (parsed.data.domains && parsed.data.domains.length > 0) {
    rawList = parsed.data.domains.flatMap(splitDomainInput)
  } else if (parsed.data.domain?.trim()) {
    rawList = splitDomainInput(parsed.data.domain)
  } else if (fromEmail && !isFreeMailDomain(fromEmail)) {
    rawList = [fromEmail]
  } else {
    return c.json({ error: 'domain_required' }, 400)
  }
  if (rawList.length === 0) return c.json({ error: 'domain_required' }, 400)

  const claimed = parseClaimableDomains(rawList)
  if ('error' in claimed) return c.json({ error: claimed.error, domain: claimed.domain }, 400)
  if (claimed.domains.length > MAX_DOMAINS_PER_ORG) return c.json({ error: 'too_many_domains', max: MAX_DOMAINS_PER_ORG }, 400)

  // A verified owner already exists for any of these: ask to join it instead of starting a second org.
  for (const d of claimed.domains) {
    if (await domainOwner(prisma, d)) return c.json({ error: 'domain_owned', domain: d }, 409)
  }

  // One trial per account: someone who already owns an org starts the next one on Free,
  // so a new org every month never becomes a free 200-seat plan.
  const ownsAnOrg = (await prisma.member.count({ where: { userId: who.user.id, role: 'owner' } })) > 0

  let org: { id: string } | null
  try {
    org = await auth.api.createOrganization({ headers: c.req.raw.headers, body: { name: parsed.data.name, slug: parsed.data.slug } })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (/slug|exist/i.test(message)) return c.json({ error: 'slug_taken' }, 409)
    throw err
  }
  if (!org) return c.json({ error: 'create_failed' }, 500)
  if (consentRequired()) {
    await recordConsent(who.user.id, { terms: { organizationId: org.id }, ...(parsed.data.marketing ? { marketing: true } : {}) })
  }
  if (ownsAnOrg) {
    await prisma.organizationCommercial.update({
      where: { organizationId: org.id },
      data: { status: 'active', planTier: 'free', seatLimit: PLAN_SEAT_LIMITS.free, trialEndsAt: null },
    })
  }
  const createdDomains = []
  for (const domain of claimed.domains) {
    createdDomains.push(
      await prisma.organizationDomain.create({
        data: { organizationId: org.id, domain, token: newDomainToken() },
      }),
    )
  }
  await syncLegacySettingsDomain(prisma, org.id)
  const consented = hasAnalyticsConsent(c.req.header('cookie'))
  captureProductEvent({
    distinctId: consented ? who.user.id : `org:${org.id}`,
    organizationId: org.id,
    processPersonProfile: consented,
    event: 'organization_created',
    properties: { trial: !ownsAnOrg },
  })
  const first = createdDomains[0]!
  return c.json(
    {
      organizationId: org.id,
      slug: parsed.data.slug,
      domain: first.domain,
      record: domainRecord(first.domain, first.token),
      domains: createdDomains.map((d) => ({ id: d.id, domain: d.domain, record: domainRecord(d.domain, d.token) })),
      trial: !ownsAnOrg,
    },
    201,
  )
})

signup.post('/v1/signup/request-access', rateLimit({ windowMs: 3600_000, max: 10 }), async (c) => {
  if (!enabled()) return c.json({ error: 'signup_disabled' }, 404)
  if (!consoleOrigin(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const who = await verifiedUser(c)
  if ('error' in who) return who.error
  const parsed = z.object({ domain: z.string().max(253) }).safeParse(await c.req.json().catch(() => null))
  const domain = parsed.success ? normalizeDomain(parsed.data.domain) : null
  if (!domain) return c.json({ error: 'invalid_domain' }, 400)
  const limited = rateLimitByKey({ windowMs: 3600_000, max: 3, key: `access-request:${who.user.id}` })
  if (!limited.allowed) return c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(limited.retryAfterSec) })

  const ownerId = await domainOwner(prisma, domain)
  // Same answer either way: the requester learns nothing more than the 409 already told them.
  if (ownerId) {
    const [org, admins] = await Promise.all([
      prisma.organization.findUnique({ where: { id: ownerId }, select: { name: true } }),
      prisma.member.findMany({
        where: { organizationId: ownerId, active: true, role: { in: ['owner', 'admin'] } },
        select: { user: { select: { email: true } } },
      }),
    ])
    for (const a of admins) {
      await sendMail(accessRequestMail(a.user.email, org?.name ?? domain, who.user.email, `${env.adminOrigin}/people`)).catch((err) =>
        console.error('[mail] access request failed:', err instanceof Error ? err.message : err),
      )
    }
    await audit({
      organizationId: ownerId,
      actorUserId: who.user.id,
      actorType: 'system',
      action: 'organization.access_request',
      targetType: 'organization',
      targetId: ownerId,
      metadata: { requesterEmail: who.user.email, domain },
    })
  }
  return c.json({ ok: true }, 202)
})

// --- The org's domains, for its admins (Settings → Domains) -----------------------------

signup.use('/v1/organization-domain', requireMember(), requireProductRole('admin'))
signup.use('/v1/organization-domain/*', requireMember(), requireProductRole('admin'))

async function domainState(organizationId: string) {
  const { domains, autoJoin } = await listOrgDomains(prisma, organizationId)
  const verifiedList = domains.filter((d) => d.verified)
  const pendingList = domains.filter((d) => !d.verified)
  const primary = verifiedList[0] ?? pendingList[0] ?? null
  return {
    domains,
    domain: primary?.domain ?? null,
    verified: verifiedList.length > 0,
    allVerified: domains.length > 0 && pendingList.length === 0,
    autoJoin,
    record: pendingList[0]?.record ?? null,
  }
}

const addDomainsSchema = z
  .object({
    domain: z.string().max(2000).optional(),
    domains: z.array(z.string().max(253)).max(MAX_DOMAINS_PER_ORG).optional(),
  })
  .refine((v) => Boolean(v.domain?.trim()) || Boolean(v.domains && v.domains.length > 0), {
    message: 'domain or domains is required',
  })

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'P2002'

async function materializeLegacyDomain(organizationId: string): Promise<string | null> {
  const [count, settings] = await Promise.all([
    prisma.organizationDomain.count({ where: { organizationId } }),
    prisma.organizationSettings.findUnique({
      where: { organizationId },
      select: { domain: true, domainToken: true, verifiedDomain: true },
    }),
  ])
  const legacyDomain = settings?.verifiedDomain ?? settings?.domain ?? null
  if (count === 0 && legacyDomain) {
    try {
      const created = await prisma.organizationDomain.create({
        data: {
          organizationId,
          domain: legacyDomain,
          token: settings?.domainToken ?? newDomainToken(),
          verifiedDomain: settings?.verifiedDomain ?? null,
          verifiedAt: settings?.verifiedDomain ? new Date() : null,
        },
        select: { id: true },
      })
      return created.id
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
      const existing = await prisma.organizationDomain.findUnique({
        where: { organizationId_domain: { organizationId, domain: legacyDomain } },
        select: { id: true },
      })
      return existing?.id ?? null
    }
  }
  return null
}

signup.get('/v1/organization-domain', async (c) => c.json(await domainState(c.get('member').organizationId)))

signup.post('/v1/organization-domain', async (c) => {
  if (!consoleOrigin(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const ctx = c.get('member')
  const parsed = addDomainsSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_domain' }, 400)
  const rawList = parsed.data.domains?.length
    ? parsed.data.domains.flatMap(splitDomainInput)
    : splitDomainInput(parsed.data.domain ?? '')
  const claimed = parseClaimableDomains(rawList)
  if ('error' in claimed) return c.json({ error: claimed.error, domain: claimed.domain }, 400)

  await materializeLegacyDomain(ctx.organizationId)
  const existing = await prisma.organizationDomain.findMany({
    where: { organizationId: ctx.organizationId },
    select: { domain: true },
  })
  const existingSet = new Set(existing.map((e) => e.domain))
  for (const d of claimed.domains) {
    if (existingSet.has(d)) return c.json({ error: 'domain_exists', domain: d }, 409)
  }
  if (existing.length + claimed.domains.length > MAX_DOMAINS_PER_ORG) {
    return c.json({ error: 'too_many_domains', max: MAX_DOMAINS_PER_ORG }, 400)
  }
  for (const d of claimed.domains) {
    if (await domainOwner(prisma, d, ctx.organizationId)) return c.json({ error: 'domain_owned', domain: d }, 409)
  }

  try {
    await prisma.organizationDomain.createMany({
      data: claimed.domains.map((domain) => ({
        organizationId: ctx.organizationId,
        domain,
        token: newDomainToken(),
      })),
    })
  } catch (err) {
    if (isUniqueViolation(err)) return c.json({ error: 'domain_exists' }, 409)
    throw err
  }
  await syncLegacySettingsDomain(prisma, ctx.organizationId)
  for (const domain of claimed.domains) {
    await audit({
      organizationId: ctx.organizationId,
      actorMemberId: ctx.memberId,
      action: 'organization.add_domain',
      targetType: 'organization',
      targetId: ctx.organizationId,
      metadata: { domain },
    })
  }
  return c.json(await domainState(ctx.organizationId), 201)
})

// Backwards-compatible single-domain claim/replace: replaces a sole unverified claim, or adds the domain.
signup.put('/v1/organization-domain', async (c) => {
  if (!consoleOrigin(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const ctx = c.get('member')
  const parsed = z.object({ domain: z.string().max(253) }).safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_domain' }, 400)
  const claim = claimable(parsed.data.domain)
  if ('error' in claim) return c.json({ error: claim.error }, 400)
  if (await domainOwner(prisma, claim.domain, ctx.organizationId)) return c.json({ error: 'domain_owned', domain: claim.domain }, 409)

  await materializeLegacyDomain(ctx.organizationId)
  const existing = await prisma.organizationDomain.findMany({ where: { organizationId: ctx.organizationId } })
  if (existing.some((e) => e.domain === claim.domain)) return c.json({ error: 'domain_exists', domain: claim.domain }, 409)
  if (existing.length >= MAX_DOMAINS_PER_ORG) return c.json({ error: 'too_many_domains', max: MAX_DOMAINS_PER_ORG }, 400)

  if (existing.length === 1 && !existing[0]!.verifiedDomain) {
    await prisma.organizationDomain.update({
      where: { id: existing[0]!.id },
      data: { domain: claim.domain, token: newDomainToken() },
    })
  } else {
    await prisma.organizationDomain.create({
      data: { organizationId: ctx.organizationId, domain: claim.domain, token: newDomainToken() },
    })
  }
  await syncLegacySettingsDomain(prisma, ctx.organizationId)
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'organization.add_domain',
    targetType: 'organization',
    targetId: ctx.organizationId,
    metadata: { domain: claim.domain },
  })
  return c.json(await domainState(ctx.organizationId))
})

signup.delete('/v1/organization-domain/:id', async (c) => {
  if (!consoleOrigin(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const ctx = c.get('member')
  const id = c.req.param('id')

  if (id === 'legacy') {
    const s = await prisma.organizationSettings.findUnique({
      where: { organizationId: ctx.organizationId },
      select: { domain: true, verifiedDomain: true },
    })
    const removed = s?.verifiedDomain ?? s?.domain ?? null
    if (!removed) return c.json({ error: 'not_found' }, 404)
    await syncLegacySettingsDomain(prisma, ctx.organizationId)
    await audit({
      organizationId: ctx.organizationId,
      actorMemberId: ctx.memberId,
      action: 'organization.remove_domain',
      targetType: 'organization',
      targetId: ctx.organizationId,
      metadata: { domain: removed, wasVerified: Boolean(s?.verifiedDomain) },
    })
    return c.json(await domainState(ctx.organizationId))
  }

  const row = await prisma.organizationDomain.findFirst({ where: { id, organizationId: ctx.organizationId } })
  if (!row) return c.json({ error: 'not_found' }, 404)
  await prisma.organizationDomain.delete({ where: { id: row.id } })
  await syncLegacySettingsDomain(prisma, ctx.organizationId)
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'organization.remove_domain',
    targetType: 'organization',
    targetId: ctx.organizationId,
    metadata: { domain: row.domain, wasVerified: Boolean(row.verifiedDomain) },
  })
  return c.json(await domainState(ctx.organizationId))
})

// Auto-join (ADR-0029): anyone who signs in at any verified domain joins as a Member.
signup.put('/v1/organization-domain/auto-join', async (c) => {
  if (!consoleOrigin(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const ctx = c.get('member')
  const parsed = z.object({ enabled: z.boolean() }).safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request' }, 400)
  const { domains } = await listOrgDomains(prisma, ctx.organizationId)
  const verifiedDomains = domains.filter((d) => d.verified).map((d) => d.domain)
  if (parsed.data.enabled && verifiedDomains.length === 0) return c.json({ error: 'domain_not_verified' }, 409)
  await prisma.organizationSettings.upsert({
    where: { organizationId: ctx.organizationId },
    create: { organizationId: ctx.organizationId, autoJoin: parsed.data.enabled },
    update: { autoJoin: parsed.data.enabled },
  })
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: parsed.data.enabled ? 'organization.auto_join.enable' : 'organization.auto_join.disable',
    targetType: 'organization',
    targetId: ctx.organizationId,
    metadata: { domain: verifiedDomains[0] ?? null, domains: verifiedDomains },
  })
  return c.json(await domainState(ctx.organizationId))
})

const verifySchema = z
  .object({
    domainId: z.string().min(1).optional(),
    domain: z.string().max(253).optional(),
  })
  .optional()

type VerifyOutcome =
  | { ok: true; already: boolean; domain: string }
  | { ok: false; id: string; domain: string; error: 'record_not_found' | 'domain_owned'; record?: { host: string; value: string } }

async function verifyRow(
  row: { id: string; domain: string; token: string; verifiedDomain: string | null },
  ctx: { organizationId: string; memberId: string },
): Promise<VerifyOutcome> {
  if (row.verifiedDomain) return { ok: true, already: true, domain: row.domain }
  if (!(await dnsHasRecord(row.domain, row.token))) {
    return { ok: false, id: row.id, domain: row.domain, error: 'record_not_found', record: domainRecord(row.domain, row.token) }
  }
  if (await domainOwner(prisma, row.domain, ctx.organizationId)) {
    return { ok: false, id: row.id, domain: row.domain, error: 'domain_owned' }
  }
  try {
    await prisma.organizationDomain.update({
      where: { id: row.id },
      data: { verifiedDomain: row.domain, verifiedAt: new Date() },
    })
  } catch (err) {
    if (isUniqueViolation(err)) return { ok: false, id: row.id, domain: row.domain, error: 'domain_owned' }
    throw err
  }
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'organization.verify_domain',
    targetType: 'organization',
    targetId: ctx.organizationId,
    metadata: { domain: row.domain },
  })
  return { ok: true, already: false, domain: row.domain }
}

signup.post('/v1/organization-domain/verify', rateLimit({ windowMs: 60_000, max: 20 }), async (c) => {
  if (!consoleOrigin(c)) return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  const ctx = c.get('member')
  const rawBody = await c.req.json().catch(() => ({}))
  const parsed = verifySchema.safeParse(rawBody)
  if (!parsed.success) return c.json({ error: 'invalid_request' }, 400)
  const targetId = parsed.data?.domainId
  const targetDomain = parsed.data?.domain ? normalizeDomain(parsed.data.domain) : null
  if (parsed.data?.domain && !targetDomain) return c.json({ error: 'invalid_domain' }, 400)

  const materializedId = await materializeLegacyDomain(ctx.organizationId)
  const rows = await prisma.organizationDomain.findMany({
    where: { organizationId: ctx.organizationId },
    orderBy: [{ createdAt: 'asc' }, { domain: 'asc' }],
  })
  if (rows.length === 0) return c.json({ error: 'no_domain' }, 400)

  // Verify a single requested domain.
  if (targetId || targetDomain) {
    const effectiveId = targetId === 'legacy' ? materializedId : targetId
    const row = rows.find((r) => (targetId ? r.id === effectiveId : r.domain === targetDomain))
    if (!row) return c.json({ error: 'not_found' }, 404)
    const outcome = await verifyRow(row, ctx)
    if (!outcome.ok) {
      const status = outcome.error === 'domain_owned' ? 409 : 400
      return c.json(
        {
          error: outcome.error,
          domain: outcome.domain,
          ...(outcome.record ? { record: outcome.record } : {}),
          verifiedNow: [],
          failed: [{ id: outcome.id, domain: outcome.domain, error: outcome.error, ...(outcome.record ? { record: outcome.record } : {}) }],
        },
        status,
      )
    }
    if (!outcome.already) await syncLegacySettingsDomain(prisma, ctx.organizationId)
    return c.json({
      ...(await domainState(ctx.organizationId)),
      verifiedNow: outcome.already ? [] : [outcome.domain],
      failed: [],
    })
  }

  // Verify all pending domains for this organization.
  const pending = rows.filter((r) => !r.verifiedDomain)
  if (pending.length === 0) {
    return c.json({ ...(await domainState(ctx.organizationId)), verifiedNow: [], failed: [] })
  }

  const VERIFY_CONCURRENCY = 5
  const outcomes: VerifyOutcome[] = []
  for (let i = 0; i < pending.length; i += VERIFY_CONCURRENCY) {
    outcomes.push(...(await Promise.all(pending.slice(i, i + VERIFY_CONCURRENCY).map((row) => verifyRow(row, ctx)))))
  }
  const verifiedNow = outcomes.filter((o): o is Extract<VerifyOutcome, { ok: true }> => o.ok && !o.already).map((o) => o.domain)
  const failed = outcomes
    .filter((o): o is Extract<VerifyOutcome, { ok: false }> => !o.ok)
    .map((o) => ({ id: o.id, domain: o.domain, error: o.error, ...(o.record ? { record: o.record } : {}) }))

  if (verifiedNow.length > 0) await syncLegacySettingsDomain(prisma, ctx.organizationId)

  if (verifiedNow.length === 0 && failed.length > 0) {
    const first = failed[0]!
    const status = failed.every((f) => f.error === 'domain_owned') ? 409 : 400
    return c.json(
      {
        error: first.error,
        domain: first.domain,
        ...(first.record ? { record: first.record } : {}),
        verifiedNow: [],
        failed,
      },
      status,
    )
  }

  return c.json({
    ...(await domainState(ctx.organizationId)),
    verifiedNow,
    failed,
  })
})
