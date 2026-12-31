import type { Context, MiddlewareHandler } from 'hono'
import { auth } from '../auth.js'
import { prisma } from '../db.js'
import { resolveSessionScope } from '../lib/onboarding.js'

export type ProductRole = 'editor' | 'security' | 'admin'

export interface MemberContext {
  userId: string
  userEmail: string
  organizationId: string
  memberId: string
  /** Better Auth org role: owner | admin | member */
  orgRole: string
  productRoles: ProductRole[]
}

declare module 'hono' {
  interface ContextVariableMap {
    member: MemberContext
  }
}

/** BA org owners/admins are product admins; everything else is explicit. */
export function resolveProductRoles(
  orgRole: string,
  assignments: { role: ProductRole }[],
): ProductRole[] {
  const roles = new Set<ProductRole>(assignments.map((a) => a.role))
  if (orgRole === 'owner' || orgRole === 'admin') roles.add('admin')
  return [...roles]
}

export function hasRole(roles: ProductRole[], required: ProductRole): boolean {
  // admin supersedes editor/security; editor and security are disjoint.
  return roles.includes(required) || roles.includes('admin')
}

export async function loadMemberContext(c: Context): Promise<MemberContext | { error: string; status: 401 | 403 }> {
  return memberContextFromHeaders(c.req.raw.headers)
}

export async function memberContextFromHeaders(
  headers: Headers,
): Promise<MemberContext | { error: string; status: 401 | 403 }> {
  const session = await auth.api.getSession({ headers })
  if (!session) return { error: 'unauthenticated', status: 401 }

  // Active org from the BA session (the org switcher sets it). Hand-shared (issued /
  // invitation) sessions are strictly pinned to their scoped organization and never
  // fall back to another org. Unscoped sessions fall back to a sole active membership.
  const activeOrganizationId = session.session.activeOrganizationId ?? null
  const scope = await resolveSessionScope(session.session.id)
  if (scope.scoped) {
    if ('error' in scope) return { error: scope.error, status: 403 }
    if (activeOrganizationId && activeOrganizationId !== scope.organizationId) {
      return {
        error: scope.kind === 'issued' ? 'issued_session_org_scoped' : 'invitation_session_scoped',
        status: 403,
      }
    }
    const scopedMember = await prisma.member.findFirst({
      where: { userId: session.user.id, organizationId: scope.organizationId },
    })
    if (!scopedMember?.active) return { error: 'not_a_member', status: 403 }
    return {
      userId: session.user.id,
      userEmail: session.user.email,
      organizationId: scopedMember.organizationId,
      memberId: scopedMember.id,
      orgRole: scopedMember.role,
      productRoles: await loadProductRoles(scopedMember),
    }
  }

  let member = activeOrganizationId
    ? await prisma.member.findFirst({ where: { userId: session.user.id, organizationId: activeOrganizationId } })
    : null
  if (!member?.active) {
    const memberships = await prisma.member.findMany({
      where: { userId: session.user.id, active: true },
      take: 2,
    })
    if (memberships.length === 1) member = memberships[0]!
    else if (memberships.length > 1) return { error: 'no_active_organization', status: 403 }
    else return { error: activeOrganizationId ? 'not_a_member' : 'no_active_organization', status: 403 }
  }
  const organizationId = member.organizationId

  return {
    userId: session.user.id,
    userEmail: session.user.email,
    organizationId,
    memberId: member.id,
    orgRole: member.role,
    productRoles: await loadProductRoles(member),
  }
}

export async function loadProductRoles(member: { id: string; role: string }): Promise<ProductRole[]> {
  const assignments = await prisma.productRoleAssignment.findMany({
    where: { memberId: member.id },
    select: { role: true },
  })
  return resolveProductRoles(member.role, assignments)
}

/** Requires a Better Auth session + active membership in the active org. */
export function requireMember(): MiddlewareHandler {
  return async (c, next) => {
    // Hono's '/x/*' also matches '/x', so a router guarding both would look the session up twice.
    if (c.get('member')) return next()
    const result = await loadMemberContext(c)
    if ('error' in result) return c.json({ error: result.error }, result.status)
    c.set('member', result)
    await next()
  }
}

/** Layered on top of requireMember. */
export function requireProductRole(role: ProductRole): MiddlewareHandler {
  return async (c, next) => {
    const member = c.get('member')
    if (!member) return c.json({ error: 'unauthenticated' }, 401)
    if (!hasRole(member.productRoles, role)) {
      return c.json({ error: 'forbidden', required: role }, 403)
    }
    await next()
  }
}

/** Member must hold at least one of the roles (admin satisfies all). */
export function requireAnyProductRole(...roles: ProductRole[]): MiddlewareHandler {
  return async (c, next) => {
    const member = c.get('member')
    if (!member) return c.json({ error: 'unauthenticated' }, 401)
    if (!roles.some((role) => hasRole(member.productRoles, role))) {
      return c.json({ error: 'forbidden', required: roles.join('|') }, 403)
    }
    await next()
  }
}
