import { randomUUID } from 'node:crypto'
import type { PrismaClient } from '../generated/client.js'
import { enableAllowlistWithDefaults } from './agent-clients.js'
import { UNLIMITED_SEATS } from './commercial.js'

/**
 * Self-hosted (ADR-0026): upsert the install's one org by slug, with every feature and
 * no seat limit. Re-run on every boot; an install that had a pre-ADR-0026 license keeps
 * its org (same slug) and loses the license's limits and expiry.
 */
export async function bootstrapSelfHostedOrg(db: PrismaClient, slug: string): Promise<string> {
  let org = await db.organization.findUnique({ where: { slug } })
  const created = !org
  org ??= await db.organization.create({
    data: { id: randomUUID(), name: slug, slug, createdAt: new Date() },
  })
  // Every boot, so an org row left without settings (a failed first boot, a hand-made row)
  // gets them; `update: {}` keeps the admin's choices.
  await db.organizationSettings.upsert({
    where: { organizationId: org.id },
    create: { organizationId: org.id, proxyMode: 'local_proxy' },
    update: {},
  })
  // Same defaults as an operator-provisioned org (ADR-0019 §4).
  if (created) await enableAllowlistWithDefaults(org.id, db)

  const commercial = {
    status: 'active',
    deploymentMode: 'self_hosted',
    planTier: 'enterprise',
    seatLimit: UNLIMITED_SEATS,
    trialEndsAt: null,
    graceEndsAt: null,
    licenseExpiresAt: null,
    checkrailAgent: true,
  } as const
  await db.organizationCommercial.upsert({
    where: { organizationId: org.id },
    create: { organizationId: org.id, ...commercial },
    update: commercial,
  })

  console.log(`[self-hosted] serving org ${slug}: no license, no seat limit`)
  return org.id
}
