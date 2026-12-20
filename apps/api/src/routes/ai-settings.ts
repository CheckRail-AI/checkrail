import { Hono } from 'hono'
import { z } from 'zod'
import { prisma } from '../db.js'
import type { Prisma } from '../generated/client.js'
import { env } from '../env.js'
import { audit } from '../lib/audit.js'
import { loadEffectiveBudgetUsd } from '../lib/ai/index.js'
import { requireMember, requireProductRole } from '../middleware/session.js'

export const aiSettings = new Hono()

aiSettings.use('/v1/organization-settings/ai', requireMember(), requireProductRole('admin'))

// AI Assist is TypeSafe Jev only (ADR-0030). The provider, key and model columns stay in
// the schema (expand-only migrations) but are no longer read or written. The monthly budget
// and spend are operator-only (Operator → Organizations → AI Assist); an org sees only
// whether AI Assist is paused for the month.
function publicAiSettings(row: { aiEnabled: boolean; aiFeatureFlags: unknown }) {
  return { aiEnabled: row.aiEnabled, aiFeatureFlags: row.aiFeatureFlags ?? {} }
}

aiSettings.get('/v1/organization-settings/ai', async (c) => {
  const ctx = c.get('member')
  const settings = await prisma.organizationSettings.upsert({
    where: { organizationId: ctx.organizationId },
    update: {},
    create: { organizationId: ctx.organizationId },
  })
  const budget = await loadEffectiveBudgetUsd(ctx.organizationId)
  return c.json({
    settings: publicAiSettings(settings),
    paused: budget.overBudget,
    typesafeConfigured: Boolean(env.typesafeApiKey),
  })
})

const putSchema = z.object({
  aiEnabled: z.boolean().optional(),
  aiFeatureFlags: z.object({ skill_pack_risk: z.boolean().optional(), catalog_search: z.boolean().optional() }).optional(),
})

aiSettings.put('/v1/organization-settings/ai', async (c) => {
  const parsed = putSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const body = parsed.data

  const update: Prisma.OrganizationSettingsUncheckedUpdateInput = {}
  if (body.aiEnabled !== undefined) update.aiEnabled = body.aiEnabled
  if (body.aiFeatureFlags !== undefined) update.aiFeatureFlags = body.aiFeatureFlags as Prisma.InputJsonValue

  const settings = await prisma.organizationSettings.upsert({
    where: { organizationId: ctx.organizationId },
    update,
    create: {
      organizationId: ctx.organizationId,
      aiEnabled: body.aiEnabled ?? false,
      aiFeatureFlags: (body.aiFeatureFlags ?? {}) as Prisma.InputJsonValue,
    },
  })

  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'ai.settings.update',
    targetType: 'organization_settings',
    targetId: ctx.organizationId,
    metadata: { aiEnabled: settings.aiEnabled, aiFeatureFlags: settings.aiFeatureFlags ?? {} },
  })

  return c.json({ settings: publicAiSettings(settings), paused: (await loadEffectiveBudgetUsd(ctx.organizationId)).overBudget })
})
