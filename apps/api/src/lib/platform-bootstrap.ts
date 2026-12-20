import { randomUUID, timingSafeEqual } from 'node:crypto'
import { prismaBase } from '../db.js'
import { createTrialCommercial } from './commercial.js'
import { isPlaceholderSecret } from './self-hosted-secrets.js'

export type BootstrapReject = {
  ok: false
  error: string
  detail?: string
  status: 403 | 503 | 404
}

function secretsMatch(provided: string, configured: string): boolean {
  const a = Buffer.from(provided)
  const b = Buffer.from(configured)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Pre-auth checks: deployment mode and secret configured on server. */
export function validatePlatformBootstrapEnv(input: {
  deploymentMode: 'cloud' | 'self_hosted'
  configuredSecret?: string
  isProduction?: boolean
}): { ok: true; configuredSecret: string } | BootstrapReject {
  if (input.deploymentMode !== 'cloud') {
    return { ok: false, error: 'not_available', detail: 'cloud deployment only', status: 404 }
  }
  if (!input.configuredSecret) {
    return { ok: false, error: 'bootstrap_not_configured', status: 503 }
  }
  const prod = input.isProduction ?? process.env.NODE_ENV === 'production'
  if (prod && (input.configuredSecret.length < 32 || isPlaceholderSecret(input.configuredSecret))) {
    return {
      ok: false,
      error: 'bootstrap_secret_weak',
      detail: 'PLATFORM_BOOTSTRAP_SECRET must be at least 32 non-placeholder characters in production',
      status: 503,
    }
  }
  return { ok: true, configuredSecret: input.configuredSecret }
}

/** Post-auth secret check. Wrong/missing secret → uniform 403 (no status oracle). */
export function validatePlatformBootstrapSecret(input: {
  configuredSecret: string
  providedSecret?: string
}): { ok: true } | { ok: false; error: 'forbidden'; status: 403 } {
  if (!input.providedSecret || !secretsMatch(input.providedSecret, input.configuredSecret)) {
    return { ok: false, error: 'forbidden', status: 403 }
  }
  return { ok: true }
}

/** True once initial bootstrap has completed (or any platform operator already exists). */
export async function isPlatformBootstrapped(): Promise<boolean> {
  const [state, existing] = await Promise.all([
    prismaBase.platformBootstrapState.findUnique({ where: { id: 'singleton' }, select: { id: true } }),
    prismaBase.platformOperator.findFirst({ select: { userId: true } }),
  ])
  return Boolean(state || existing)
}

/**
 * Atomically grant the first platform operator using a permanent one-way singleton
 * latch (`platformBootstrapState`). Even if every `platformOperator` row is later
 * removed, bootstrap can never reopen, and concurrent calls serialize on the PK.
 */
export async function grantFirstPlatformOperator(
  userId: string,
  source: string,
): Promise<'granted' | 'already_bootstrapped'> {
  return prismaBase.$transaction(async (tx) => {
    const claimed = await tx.$executeRaw`
      INSERT INTO "platformBootstrapState" ("id", "bootstrappedByUserId")
      SELECT 'singleton', ${userId}
      WHERE NOT EXISTS (SELECT 1 FROM "platformOperator")
      ON CONFLICT ("id") DO NOTHING
    `
    if (Number(claimed) !== 1) return 'already_bootstrapped'
    await tx.platformOperator.create({ data: { userId, source } })
    return 'granted'
  })
}

export function vendorOrgSlugCandidates(preferredSlug: string, userId: string): string[] {
  const local = preferredSlug.replace(/[^a-z0-9-]/g, '').slice(0, 48) || 'vendor'
  return [local, `${local}-vendor`, `${local}-${userId.slice(0, 8)}`]
}

/** Ensure the bootstrapping user belongs to a vendor org (Admin UI requires /v1/me). */
export async function ensureBootstrapVendorOrg(
  userId: string,
  preferredSlug: string,
  orgName: string,
): Promise<{ organizationId: string; slug: string; created: boolean }> {
  const existingMember = await prismaBase.member.findFirst({
    where: { userId, active: true },
    include: { organization: { select: { id: true, slug: true } } },
  })
  if (existingMember?.organization) {
    return {
      organizationId: existingMember.organizationId,
      slug: existingMember.organization.slug,
      created: false,
    }
  }

  for (const slug of vendorOrgSlugCandidates(preferredSlug, userId)) {
    const taken = await prismaBase.organization.findUnique({ where: { slug } })
    if (taken) continue

    const orgId = randomUUID()
    const memberId = randomUUID()
    const now = new Date()

    await prismaBase.organization.create({
      data: { id: orgId, name: orgName, slug, createdAt: now },
    })
    await prismaBase.organizationSettings.create({
      data: { organizationId: orgId },
    })
    await createTrialCommercial(prismaBase, orgId)
    await prismaBase.member.create({
      data: {
        id: memberId,
        organizationId: orgId,
        userId,
        role: 'owner',
        createdAt: now,
        active: true,
      },
    })
    await prismaBase.productRoleAssignment.create({
      data: { organizationId: orgId, memberId, role: 'admin' },
    })
    const { seedCheckRailAdminsSafely } = await import('../catalog/seed-checkrail-admins.js')
    await seedCheckRailAdminsSafely(orgId, memberId)

    return { organizationId: orgId, slug, created: true }
  }

  throw new Error(`vendor_org_slug_unavailable:${preferredSlug}`)
}
