import type { MiddlewareHandler } from 'hono'
import { auth } from '../auth.js'
import { prisma, prismaBase } from '../db.js'
import { env } from '../env.js'
import { hasScopedSession } from '../lib/onboarding.js'

export interface OperatorContext {
  userId: string
  userEmail: string
}

declare module 'hono' {
  interface ContextVariableMap {
    operator: OperatorContext
  }
}

/**
 * Enforces member.active === true for operators without letting an unrelated customer org
 * cut off a platform operator:
 * - When a vendor org is configured (PLATFORM_OPERATOR_SSO_ORG_ID or the registered
 *   PLATFORM_OPERATOR_SSO_PROVIDER_ID's org), vendor-org membership governs: deactivation
 *   in the vendor org revokes operator access even if active in a customer org, while
 *   deactivation in a customer org never strips operator access.
 * - IdP-synced operators (`source: 'idp:...'`) fail closed whenever the vendor org cannot
 *   be resolved or the user lacks an active membership there.
 * - When no vendor org is configured, require at least one active membership whenever the
 *   user holds org memberships (a freshly bootstrapped operator with zero memberships is
 *   still permitted to provision the first org).
 */
async function hasActiveOperatorMembership(userId: string, operatorSource: string): Promise<boolean> {
  const members = await prismaBase.member.findMany({
    where: { userId },
    select: { organizationId: true, active: true },
  })
  const isIdpSynced = operatorSource.startsWith('idp:')
  const vendorOrgId =
    env.platformOperatorSsoOrgId ??
    (env.platformOperatorSsoProviderId
      ? (
          await prismaBase.ssoProvider.findUnique({
            where: { providerId: env.platformOperatorSsoProviderId },
            select: { organizationId: true },
          })
        )?.organizationId ?? null
      : null)

  if (vendorOrgId) {
    const vendorMember = members.find((m) => m.organizationId === vendorOrgId)
    if (vendorMember) return vendorMember.active
    if (isIdpSynced) return false
    if (members.length > 0 && !members.some((m) => m.active)) return false
    return true
  }

  if (isIdpSynced) return false
  if (members.length > 0 && !members.some((m) => m.active)) return false
  return true
}

export async function isPlatformOperator(userId: string, sessionId?: string): Promise<boolean> {
  if (sessionId && (await hasScopedSession(sessionId))) return false
  const row = await prisma.platformOperator.findUnique({ where: { userId } })
  if (!row) return false
  return hasActiveOperatorMembership(userId, row.source)
}

/** Requires Better Auth session + platform_operator row + active membership + unscoped session. */
export function requirePlatformOperator(): MiddlewareHandler {
  return async (c, next) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers })
    if (!session) return c.json({ error: 'unauthenticated' }, 401)

    if (await hasScopedSession(session.session.id)) {
      return c.json({ error: 'forbidden', detail: 'scoped session cannot access operator routes' }, 403)
    }

    const operator = await prisma.platformOperator.findUnique({
      where: { userId: session.user.id },
    })
    if (!operator) return c.json({ error: 'forbidden', detail: 'platform_operator required' }, 403)

    if (!(await hasActiveOperatorMembership(session.user.id, operator.source))) {
      return c.json({ error: 'forbidden', detail: 'inactive member' }, 403)
    }

    c.set('operator', { userId: session.user.id, userEmail: session.user.email })
    await next()
  }
}

/** Grant operator role (seed / IdP hook). */
export async function grantPlatformOperator(userId: string, source: string): Promise<void> {
  await prisma.platformOperator.upsert({
    where: { userId },
    update: { source },
    create: { userId, source },
  })
}
