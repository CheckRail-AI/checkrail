import { prisma, prismaBase } from '../db.js'
import { env } from '../env.js'
import { grantPlatformOperator } from '../middleware/operator.js'

const normalizeIssuer = (issuer: string) => issuer.trim().replace(/\/+$/, '')

/**
 * Whether `providerId` is reserved for the platform-operator SSO provider for this caller org.
 * Reserved for every tenant org EXCEPT the configured vendor organization (`PLATFORM_OPERATOR_SSO_ORG_ID`),
 * so the vendor org can register and rotate its own provider cleanly.
 */
export function isReservedOperatorProviderId(
  providerId: string,
  organizationId?: string,
  opts?: {
    operatorProviderId?: string | undefined
    operatorOrgId?: string | undefined
  },
): boolean {
  const operatorProviderId =
    opts && 'operatorProviderId' in opts ? opts.operatorProviderId : env.platformOperatorSsoProviderId
  if (!operatorProviderId) return false
  if (providerId.trim().toLowerCase() !== operatorProviderId.trim().toLowerCase()) return false
  const operatorOrgId = opts && 'operatorOrgId' in opts ? opts.operatorOrgId : env.platformOperatorSsoOrgId
  if (operatorOrgId && organizationId && organizationId === operatorOrgId) return false
  return true
}

/** Normalize IdP group claims from OIDC userInfo / SAML attributes. */
export function extractIdpGroups(userInfo: Record<string, unknown>): string[] {
  const raw = userInfo.groups ?? userInfo.group ?? userInfo.memberOf ?? userInfo.roles
  if (Array.isArray(raw)) return raw.map(String)
  if (typeof raw === 'string') return raw.split(/[,;]/).map((s) => s.trim()).filter(Boolean)
  return []
}

/**
 * What a login's group claim does to platform_operator. Only the CheckRail-owned
 * provider's claim counts, strictly bound to its configured vendor organizationId
 * and pinned issuer: any org admin can register an IdP that asserts any group, so
 * a login through another provider, org, or issuer neither grants nor revokes.
 */
export function operatorSyncDecision(input: {
  requiredGroup: string | undefined
  operatorProviderId: string | undefined
  providerId: string
  groups: string[]
  expectedOrganizationId?: string | null
  organizationId?: string | null
  expectedIssuer?: string | null
  issuer?: string | null
}): 'grant' | 'revoke' | 'ignore' {
  if (!input.requiredGroup || !input.operatorProviderId || input.providerId !== input.operatorProviderId) return 'ignore'
  if (!input.expectedOrganizationId || !input.organizationId || input.organizationId !== input.expectedOrganizationId) return 'ignore'
  if (!input.expectedIssuer || !input.issuer || normalizeIssuer(input.issuer) !== normalizeIssuer(input.expectedIssuer)) return 'ignore'
  return input.groups.includes(input.requiredGroup) ? 'grant' : 'revoke'
}

/**
 * Grant or revoke platform_operator from the operator provider's group claim.
 * Fails closed at runtime if the provider is not registered, unverified, owned by
 * a different organization, or mismatches PLATFORM_OPERATOR_SSO_ISSUER.
 */
export async function syncPlatformOperatorFromIdp(
  userId: string,
  userInfo: Record<string, unknown>,
  provider: { providerId: string; organizationId?: string | null; issuer?: string | null },
): Promise<void> {
  const requiredGroup = env.platformOperatorIdpGroup
  const operatorProviderId = env.platformOperatorSsoProviderId
  const expectedOrganizationId = env.platformOperatorSsoOrgId
  if (!requiredGroup || !operatorProviderId || !expectedOrganizationId || provider.providerId !== operatorProviderId) return

  const stored = await prismaBase.ssoProvider.findUnique({
    where: { providerId: operatorProviderId },
    select: { organizationId: true, issuer: true, domainVerified: true },
  })
  if (
    !stored ||
    !stored.domainVerified ||
    !stored.organizationId ||
    !stored.issuer ||
    stored.organizationId !== expectedOrganizationId
  ) {
    return
  }

  const configuredIssuer = env.platformOperatorSsoIssuer
  if (configuredIssuer && normalizeIssuer(stored.issuer) !== normalizeIssuer(configuredIssuer)) {
    return
  }
  const expectedIssuer = configuredIssuer ?? stored.issuer

  const decision = operatorSyncDecision({
    requiredGroup,
    operatorProviderId,
    providerId: provider.providerId,
    groups: extractIdpGroups(userInfo),
    expectedOrganizationId,
    organizationId: provider.organizationId,
    expectedIssuer,
    issuer: provider.issuer,
  })
  if (decision === 'grant') {
    const existingMember = await prismaBase.member.findFirst({
      where: { userId, organizationId: expectedOrganizationId },
      select: { active: true },
    })
    if (existingMember && !existingMember.active) {
      await prisma.platformOperator.deleteMany({ where: { userId } })
      return
    }
    await grantPlatformOperator(userId, `idp:${requiredGroup}`)
  }
  if (decision === 'revoke') await prisma.platformOperator.deleteMany({ where: { userId } })
}
