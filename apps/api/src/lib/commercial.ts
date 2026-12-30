import type { Prisma, PrismaClient } from '../generated/client.js'
import type { OrgCommercialStatus, OrganizationCommercial, PlanTier } from '../generated/client.js'

/** The Terms (checkrail.ai/terms, clause 4.2) and the pricing page state this. */
export const TRIAL_DAYS = 7
/** Payment failure (set by the Stripe webhook). */
export const GRACE_DAYS = 7
/** An org over its seat limit with no subscription, e.g. an unpaid trial that became Free. */
export const OVER_LIMIT_NOTICE_DAYS = 14
const DAY_MS = 24 * 3600 * 1000

/** Default seat limit per plan tier (ADR-0028); a Platform Operator can set any other.
 * The `pro` enum value is unused and left in the database type (migrations are expand-only). */
export const PLAN_SEAT_LIMITS = {
  trial: 200,
  free: 5,
  starter: 25,
  team: 75,
  business: 200,
  enterprise: 500,
} as const satisfies Record<Exclude<PlanTier, 'pro'>, number>

export type CurrentPlanTier = keyof typeof PLAN_SEAT_LIMITS
export const PLAN_TIERS = Object.keys(PLAN_SEAT_LIMITS) as [CurrentPlanTier, ...CurrentPlanTier[]]

export const TRIAL_SEAT_LIMIT = PLAN_SEAT_LIMITS.trial

/** Self-hosted installs have no seat limit (ADR-0026). The column is a non-null Int, so
 * "unlimited" is a value no org reaches; the admin UI shows it as "Unlimited". */
export const UNLIMITED_SEATS = 1_000_000

export class CommercialError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: 402 | 403 = 402,
  ) {
    super(message)
    this.name = 'CommercialError'
  }
}

export async function countActiveSeats(
  db: Pick<PrismaClient, 'member'>,
  organizationId: string,
): Promise<number> {
  return db.member.count({ where: { organizationId, active: true } })
}

export async function getCommercial(
  db: Pick<PrismaClient, 'organizationCommercial'>,
  organizationId: string,
): Promise<OrganizationCommercial | null> {
  return db.organizationCommercial.findUnique({ where: { organizationId } })
}

export type CommercialPatch = Partial<Pick<OrganizationCommercial, 'status' | 'graceEndsAt' | 'planTier' | 'seatLimit'>>

/**
 * The status change dates and seat usage call for, or null (ADR-0028):
 * - suspended / churned: only an operator changes them;
 * - with a Stripe subscription: the webhook owns the status, and seats are checked at enrollment;
 * - an unpaid trial past its end becomes Free;
 * - over the seat limit, or a self-hosted license expired: grace with a notice period;
 * - back within limits: grace ends.
 */
export function commercialTransition(
  c: OrganizationCommercial,
  activeSeats: number,
  now = new Date(),
): CommercialPatch | null {
  if (c.status === 'suspended' || c.status === 'churned' || c.stripeSubscriptionId) return null

  const patch: CommercialPatch = {}
  let { status, planTier, seatLimit } = c
  // Only the trial plan lapses (also when already in grace). An operator-provisioned org on
  // another tier is never downgraded by a date; an old row with status 'trial' keeps ADR-0010.
  if (planTier === 'trial' && c.trialEndsAt && c.trialEndsAt <= now) {
    if (status === 'trial') status = patch.status = 'active'
    planTier = patch.planTier = 'free'
    seatLimit = patch.seatLimit = PLAN_SEAT_LIMITS.free
  }

  if (activeSeats > seatLimit) {
    if (status !== 'grace') {
      patch.status = 'grace'
      patch.graceEndsAt = new Date(now.getTime() + OVER_LIMIT_NOTICE_DAYS * DAY_MS)
    }
  } else if (status === 'grace') {
    patch.status = planTier === 'trial' ? 'trial' : 'active'
    patch.graceEndsAt = null
  }
  return Object.keys(patch).length ? patch : null
}

/**
 * What an operator's plan change implies: the plan's seat band, and a trial that starts or
 * ends with it. Fields the operator sets explicitly override these. Over the new limit,
 * refreshOrgStatus then starts the notice.
 */
export function planChange(
  c: OrganizationCommercial,
  planTier: CurrentPlanTier,
  now = new Date(),
): Partial<Pick<OrganizationCommercial, 'status' | 'seatLimit' | 'trialEndsAt'>> {
  if (planTier === c.planTier) return {}
  const patch = { seatLimit: PLAN_SEAT_LIMITS[planTier] }
  if (planTier === 'trial') {
    return { ...patch, status: 'trial', trialEndsAt: new Date(now.getTime() + TRIAL_DAYS * DAY_MS) }
  }
  return { ...patch, trialEndsAt: null, ...(c.status === 'trial' ? { status: 'active' } : {}) }
}

/** Apply commercialTransition and return the current row. */
export async function refreshOrgStatus(
  db: Pick<PrismaClient, 'organizationCommercial' | 'member'>,
  organizationId: string,
): Promise<OrganizationCommercial | null> {
  const commercial = await getCommercial(db, organizationId)
  if (!commercial) return null
  // Same early exit as commercialTransition, so a paid org's sync poll costs no member count.
  if (commercial.status === 'suspended' || commercial.status === 'churned' || commercial.stripeSubscriptionId) return commercial
  const patch = commercialTransition(commercial, await countActiveSeats(db, organizationId))
  if (!patch) return commercial
  return db.organizationCommercial.update({ where: { organizationId }, data: patch })
}

/**
 * ADR-0028: a cloud org with no subscription that is still over its seat limit when the
 * notice ends gets no sync, gateway or Org endpoint until it pays or deactivates Members.
 * Paying orgs keep ADR-0010 (sync continues); Stripe ends an unpaid subscription, which
 * makes the org Free and starts the notice.
 */
export function serviceBlocked(c: OrganizationCommercial, activeSeats: number, now = new Date()): boolean {
  return (
    c.deploymentMode === 'cloud' &&
    !c.stripeSubscriptionId &&
    c.status === 'grace' &&
    c.graceEndsAt != null &&
    c.graceEndsAt <= now &&
    activeSeats > c.seatLimit
  )
}

/**
 * Apply due transitions to every cloud org without a subscription, so a trial lapses and a
 * notice ends even for an org that only uses hosted AI tools (no Device polls sync).
 * ponytail: one pass over all unpaid orgs, run hourly in-process; a job queue is the upgrade
 * path when this passes a few thousand orgs.
 */
export async function refreshUnpaidOrgs(
  db: Pick<PrismaClient, 'organizationCommercial' | 'member'>,
  /** Tests limit the sweep to their own orgs. */
  only?: string[],
): Promise<number> {
  const rows = await db.organizationCommercial.findMany({
    where: {
      deploymentMode: 'cloud',
      stripeSubscriptionId: null,
      status: { in: ['trial', 'active', 'grace'] },
      ...(only ? { organizationId: { in: only } } : {}),
    },
    select: { organizationId: true },
  })
  for (const { organizationId } of rows) await refreshOrgStatus(db, organizationId)
  return rows.length
}

/** Usage history an org may keep (ADR-0028): Free 30 days, paid 90, Enterprise and self-hosted 365. */
export function retentionCapDays(c: Pick<OrganizationCommercial, 'planTier' | 'deploymentMode'> | null): number {
  if (!c || c.deploymentMode === 'self_hosted' || c.planTier === 'enterprise') return 365
  return c.planTier === 'free' ? 30 : 90
}

type EnrollOpts = { skipSeatLimit?: boolean; /** Seats about to be added (default 1). */ additionalSeats?: number }

export function enrollmentBlocked(
  commercial: OrganizationCommercial,
  activeSeats: number,
  opts?: EnrollOpts,
): boolean {
  if (commercial.status === 'suspended' || commercial.status === 'churned') return true

  const now = new Date()
  // ADR-0010: grace blocks enrollment once it ends, not when it starts.
  if (commercial.status === 'grace' && (!commercial.graceEndsAt || commercial.graceEndsAt <= now)) {
    return true
  }
  if (commercial.trialEndsAt && commercial.trialEndsAt <= now && commercial.status === 'trial') {
    return true
  }
  if (!opts?.skipSeatLimit) {
    const adding = opts?.additionalSeats ?? 1
    if (activeSeats + adding > commercial.seatLimit) {
      return true
    }
  }
  return false
}

/** Row-lock commercial state, then verify enrollment is allowed. Must run inside a transaction. */
export async function lockCommercialForEnrollment(
  db: Pick<PrismaClient, '$executeRaw'>,
  organizationId: string,
): Promise<void> {
  await db.$executeRaw`SELECT 1 FROM "organizationCommercial" WHERE "organizationId" = ${organizationId} FOR UPDATE`
}

export async function assertCanEnroll(
  db: Pick<PrismaClient, 'organizationCommercial' | 'member'>,
  organizationId: string,
  opts?: EnrollOpts,
): Promise<void> {
  let commercial = await refreshOrgStatus(db, organizationId)
  if (!commercial) {
    throw new CommercialError('No commercial enrollment record', 'no_commercial', 402)
  }

  if (commercial.status === 'suspended') {
    throw new CommercialError('Organization is suspended', 'org_suspended', 403)
  }
  if (commercial.status === 'churned') {
    throw new CommercialError('Organization is churned', 'org_churned', 403)
  }

  const activeSeats = await countActiveSeats(db, organizationId)
  commercial = (await refreshOrgStatus(db, organizationId)) ?? commercial

  if (enrollmentBlocked(commercial, activeSeats, opts)) {
    const adding = opts?.additionalSeats ?? 1
    if (!opts?.skipSeatLimit && activeSeats + adding > commercial.seatLimit) {
      throw new CommercialError('Seat limit exceeded', 'seat_limit_exceeded', 402)
    }
    throw new CommercialError('Trial or license expired', 'license_expired', 402)
  }
}

/** Serialize seat-cap checks with the member write that consumes a seat. */
export async function withEnrollmentLock<T>(
  db: PrismaClient,
  organizationId: string,
  opts: EnrollOpts | undefined,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await lockCommercialForEnrollment(tx, organizationId)
    await assertCanEnroll(tx, organizationId, opts)
    return fn(tx)
  })
}

/** Device register for an already-active member — seat cap does not apply. */
export async function assertCanRegisterDevice(
  db: Pick<PrismaClient, 'organizationCommercial' | 'member'>,
  organizationId: string,
): Promise<void> {
  return assertCanEnroll(db, organizationId, { skipSeatLimit: true })
}

export async function assertSyncAllowed(
  db: Pick<PrismaClient, 'organizationCommercial' | 'member'>,
  organizationId: string,
): Promise<void> {
  const commercial = await refreshOrgStatus(db, organizationId)
  if (!commercial) return
  if (commercial.status === 'suspended' || commercial.status === 'churned') {
    throw new CommercialError('Organization is suspended', 'org_suspended', 403)
  }
  if (commercial.status === 'grace' && serviceBlocked(commercial, await countActiveSeats(db, organizationId))) {
    throw new CommercialError(
      'More active Members than the plan covers: upgrade or deactivate Members in the admin console',
      'plan_limit_exceeded',
      402,
    )
  }
}

export async function createTrialCommercial(
  db: Pick<PrismaClient, 'organizationCommercial'>,
  organizationId: string,
  opts?: { deploymentMode?: 'cloud' | 'self_hosted'; seatLimit?: number },
): Promise<OrganizationCommercial> {
  const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 24 * 3600 * 1000)
  return db.organizationCommercial.create({
    data: {
      organizationId,
      status: opts?.deploymentMode === 'self_hosted' ? 'active' : 'trial',
      deploymentMode: opts?.deploymentMode ?? 'cloud',
      planTier: 'trial',
      seatLimit: opts?.seatLimit ?? TRIAL_SEAT_LIMIT,
      trialEndsAt: opts?.deploymentMode === 'self_hosted' ? null : trialEndsAt,
    },
  })
}

/** Idempotent trial enrollment: the org creator's member row is written by Better Auth
 * before `organizationCreation.afterCreate` runs, so the first member bootstraps it. */
export async function ensureTrialCommercial(
  db: Pick<PrismaClient, 'organizationCommercial'>,
  organizationId: string,
): Promise<OrganizationCommercial> {
  const existing = await db.organizationCommercial.findUnique({ where: { organizationId } })
  return existing ?? createTrialCommercial(db, organizationId)
}

/** Baseline status when lifting operator suspension (before refreshOrgStatus). */
export function baselineCommercialStatus(
  commercial: OrganizationCommercial,
): OrgCommercialStatus {
  if (commercial.stripeSubscriptionId) return 'active'
  if (commercial.deploymentMode === 'self_hosted') return 'active'
  return commercial.planTier === 'trial' ? 'trial' : 'active'
}

export function commercialSummary(
  commercial: OrganizationCommercial,
  activeSeats: number,
  activeDevices: number,
  opts?: { includeProviderIds?: boolean },
) {
  const now = new Date()
  return {
    organizationId: commercial.organizationId,
    status: commercial.status,
    deploymentMode: commercial.deploymentMode,
    planTier: commercial.planTier,
    seatLimit: commercial.seatLimit,
    checkrailAgent: commercial.checkrailAgent,
    activeSeats,
    activeDevices,
    trialEndsAt: commercial.trialEndsAt?.toISOString() ?? null,
    graceEndsAt: commercial.graceEndsAt?.toISOString() ?? null,
    ...(opts?.includeProviderIds
      ? {
          stripeCustomerId: commercial.stripeCustomerId,
          stripeSubscriptionId: commercial.stripeSubscriptionId,
          selfHostedInstallId: commercial.selfHostedInstallId,
        }
      : {}),
    trialDaysRemaining:
      commercial.trialEndsAt && commercial.trialEndsAt > now
        ? Math.ceil((commercial.trialEndsAt.getTime() - now.getTime()) / (24 * 3600 * 1000))
        : 0,
  }
}
