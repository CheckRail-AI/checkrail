import type { OrganizationCommercial } from '../../../api/src/generated/client.js'
import { prisma } from '../db.js'

/**
 * ponytail: mirrors serviceBlocked in apps/api/src/lib/commercial.ts (ADR-0028); the gateway
 * image ships only the API's generated client, not its lib. test/plan-access.test.ts fails if
 * the two disagree.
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

export type PlanRefusal = { status: 402 | 403; error: 'plan_limit_exceeded' | 'org_suspended' }

export interface PlanAccessDeps {
  loadCommercial(organizationId: string): Promise<OrganizationCommercial | null>
  countActiveSeats(organizationId: string): Promise<number>
}

/** Exported so tests can stand in for the database. */
export const planAccessDeps: PlanAccessDeps = {
  loadCommercial: (organizationId) => prisma.organizationCommercial.findUnique({ where: { organizationId } }),
  countActiveSeats: (organizationId) => prisma.member.count({ where: { organizationId, active: true } }),
}

/** Why the gateway must not serve this org, or null (ADR-0028; suspension per ADR-0010). The API
 * applies the status transitions; the gateway only reads them. */
export async function planRefusal(organizationId: string, d: PlanAccessDeps = planAccessDeps, now = new Date()): Promise<PlanRefusal | null> {
  const c = await d.loadCommercial(organizationId)
  if (!c) return null
  if (c.status === 'suspended' || c.status === 'churned') return { status: 403, error: 'org_suspended' }
  // Count Members only in the one state where it can matter.
  if (c.status === 'grace' && serviceBlocked(c, await d.countActiveSeats(organizationId), now)) {
    return { status: 402, error: 'plan_limit_exceeded' }
  }
  return null
}

// ponytail: per-process 60 s cache, so a hot org costs one lookup a minute; an org that pays,
// deactivates Members or is suspended is seen within a minute. Shared cache is the upgrade path.
const TTL_MS = 60_000
const cache = new Map<string, { at: number; refusal: PlanRefusal | null }>()

export async function cachedPlanRefusal(organizationId: string): Promise<PlanRefusal | null> {
  const hit = cache.get(organizationId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.refusal
  const refusal = await planRefusal(organizationId)
  cache.set(organizationId, { at: Date.now(), refusal })
  return refusal
}
