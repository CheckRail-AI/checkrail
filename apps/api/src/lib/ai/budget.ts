import { prisma } from '../../db.js'

/**
 * Default monthly USD budget on cloud when the org's aiMonthlyBudgetUsd is null, whatever the plan.
 * Jev costs ~$0.04 per 1M input tokens, so this covers hundreds of SkillPack reviews a month.
 */
export const DEFAULT_AI_BUDGET_USD = 3

export function utcMonthBounds(now = new Date()): { from: Date; to: Date } {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  return { from, to }
}

export async function sumAiSpendMicros(
  organizationId: string,
  from: Date,
  to: Date,
): Promise<number> {
  const agg = await prisma.aiUsageEvent.aggregate({
    where: {
      organizationId,
      status: 'ok',
      createdAt: { gte: from, lt: to },
    },
    _sum: { costMicros: true },
  })
  return agg._sum.costMicros ?? 0
}

/**
 * The budget caps spend on our TypeSafe key, so it applies on cloud only. Self-hosted
 * operators run their own key and pay TypeSafe directly: `enforced` is false there.
 */
export async function loadEffectiveBudgetUsd(organizationId: string): Promise<{
  enforced: boolean
  budgetUsd: number
  spentMicros: number
  overBudget: boolean
  periodFrom: Date
  periodTo: Date
}> {
  const [settings, commercial] = await Promise.all([
    prisma.organizationSettings.findUnique({ where: { organizationId } }),
    prisma.organizationCommercial.findUnique({ where: { organizationId } }),
  ])
  const enforced = commercial?.deploymentMode !== 'self_hosted'
  const budgetUsd =
    settings?.aiMonthlyBudgetUsd != null ? Number(settings.aiMonthlyBudgetUsd) : DEFAULT_AI_BUDGET_USD
  const { from, to } = utcMonthBounds()
  const spentMicros = await sumAiSpendMicros(organizationId, from, to)
  return {
    enforced,
    budgetUsd,
    spentMicros,
    overBudget: enforced && spentMicros >= Math.round(budgetUsd * 1_000_000),
    periodFrom: from,
    periodTo: to,
  }
}
