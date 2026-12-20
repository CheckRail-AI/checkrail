import { prisma } from '../db.js'
import type { Prisma } from '../generated/client.js'

export async function audit(entry: {
  organizationId: string
  actorMemberId?: string | null
  actorUserId?: string | null
  actorType?: 'member' | 'operator' | 'agent' | 'system'
  action: string
  targetType: string
  targetId: string
  metadata?: Record<string, unknown>
}): Promise<void> {
  await prisma.auditLog.create({
    data: {
      organizationId: entry.organizationId,
      actorMemberId: entry.actorMemberId ?? null,
      actorUserId: entry.actorUserId ?? null,
      actorType: entry.actorType ?? 'member',
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      metadata: (entry.metadata as Prisma.InputJsonValue | undefined) ?? undefined,
    },
  })
}

export async function operatorAudit(entry: {
  organizationId: string
  actorUserId: string
  action: string
  targetType: string
  targetId: string
  metadata?: Record<string, unknown>
}): Promise<void> {
  await audit({ ...entry, actorType: 'operator', actorMemberId: null })
}
