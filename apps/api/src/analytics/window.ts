import type { PrismaClient } from '../generated/client.js'
import { retentionCapDays } from '../lib/commercial.js'
import type { AnalyticsWindow } from './types.js'

const MS_PER_DAY = 86_400_000

export interface WindowInput {
  from?: string
  to?: string
  /** Preset shorthand when from/to omitted: 7d | 30d | 90d */
  preset?: string
}

/** Parse analytics time window; clamp to org retention policy. */
export function parseAnalyticsWindow(
  input: WindowInput,
  retentionDays: number,
  now = new Date(),
): AnalyticsWindow {
  const retentionMs = retentionDays * MS_PER_DAY
  const earliest = new Date(now.getTime() - retentionMs)

  let to = input.to ? new Date(input.to) : now
  if (Number.isNaN(to.getTime())) to = now
  if (to > now) to = now

  let from: Date
  if (input.from) {
    from = new Date(input.from)
    if (Number.isNaN(from.getTime())) from = new Date(to.getTime() - 7 * MS_PER_DAY)
  } else {
    const presetDays = parsePresetDays(input.preset) ?? 7
    const clampedPreset = Math.min(presetDays, retentionDays)
    from = new Date(to.getTime() - clampedPreset * MS_PER_DAY)
  }

  if (from < earliest) from = earliest
  if (from > to) from = new Date(to.getTime() - MS_PER_DAY)

  return { from, to, retentionDays }
}

function parsePresetDays(preset?: string): number | null {
  if (!preset) return null
  const match = /^(\d+)d$/.exec(preset.trim())
  if (!match) return null
  return Number(match[1])
}

/** The org's setting (default 90 days), capped by its plan (ADR-0028), so a downgrade
 * shortens the window without rewriting the setting. */
export async function loadOrgRetentionDays(
  prisma: Pick<PrismaClient, 'organizationSettings' | 'organizationCommercial'>,
  organizationId: string,
): Promise<number> {
  const [settings, commercial] = await Promise.all([
    prisma.organizationSettings.findUnique({ where: { organizationId } }),
    prisma.organizationCommercial.findUnique({ where: { organizationId }, select: { planTier: true, deploymentMode: true } }),
  ])
  return Math.min(settings?.telemetryRetentionDays ?? 90, retentionCapDays(commercial))
}
