import type { DeviceInventorySnapshotInput } from '@checkrail-ai/inventory-schema'
import { prisma } from '../db.js'
import {
  countDriftFlags,
  parseDeviceInventorySnapshot,
  summarizeDriftByType,
} from '@checkrail-ai/inventory-schema'

export function parseSnapshotPayload(payload: unknown): DeviceInventorySnapshotInput | null {
  const parsed = parseDeviceInventorySnapshot(payload)
  return parsed.success ? parsed.data : null
}

export function driftCountFromPayload(payload: unknown): number {
  const snapshot = parseSnapshotPayload(payload)
  return snapshot ? countDriftFlags(snapshot) : 0
}

export function driftSummaryFromPayloads(
  payloads: unknown[],
): Record<string, number> {
  const totals: Record<string, number> = {}
  for (const payload of payloads) {
    const snapshot = parseSnapshotPayload(payload)
    if (!snapshot) continue
    for (const [type, count] of Object.entries(summarizeDriftByType(snapshot))) {
      totals[type] = (totals[type] ?? 0) + count
    }
  }
  return totals
}

/** Device counts, drift by type, and per-device latest snapshot for an org. */
export async function inventorySummary(organizationId: string) {
  const devices = await prisma.device.findMany({
    where: { organizationId: organizationId },
    select: { id: true, hostname: true, lastSeenAt: true },
  })

  const snapshots = await Promise.all(
    devices.map(async (device) => {
      const latest = await prisma.deviceInventorySnapshot.findFirst({
        where: { deviceId: device.id },
        orderBy: { capturedAt: 'desc' },
      })
      const payload = latest?.payload
      const driftCount = payload ? driftCountFromPayload(payload) : 0
      return { device, latest, driftCount }
    }),
  )

  const payloads = snapshots.map((s) => s.latest?.payload).filter(Boolean)
  const driftByType = driftSummaryFromPayloads(payloads as unknown[])
  const devicesWithDrift = snapshots.filter((s) => s.driftCount > 0).length

  return {
    deviceCount: devices.length,
    devicesWithDrift,
    driftByType,
    devices: snapshots.map(({ device, latest, driftCount }) => ({
      id: device.id,
      hostname: device.hostname,
      lastSeenAt: device.lastSeenAt,
      driftCount,
      capturedAt: latest?.capturedAt ?? null,
    })),
  }
}

/**
 * Every drift flag on each Device's latest snapshot, optionally narrowed to one flag type.
 * Devices without drift (or without a parseable snapshot) are left out.
 */
export async function listDrift(organizationId: string, type?: string) {
  const devices = await prisma.device.findMany({
    where: { organizationId, revokedAt: null },
    select: {
      id: true,
      hostname: true,
      os: true,
      lastSeenAt: true,
      memberId: true,
    },
    orderBy: { hostname: 'asc' },
  })
  // Device has no Prisma relation to Member; join by hand.
  const members = await prisma.member.findMany({
    where: { id: { in: [...new Set(devices.map((d) => d.memberId))] } },
    select: { id: true, user: { select: { name: true, email: true } } },
  })
  const memberById = new Map(members.map((m) => [m.id, m.user]))
  const rows = await Promise.all(
    devices.map(async (device) => {
      const latest = await prisma.deviceInventorySnapshot.findFirst({
        where: { deviceId: device.id },
        orderBy: { capturedAt: 'desc' },
      })
      const snapshot = latest ? parseSnapshotPayload(latest.payload) : null
      const drift = (snapshot?.drift ?? []).filter((flag) => !type || flag.type === type)
      return {
        id: device.id,
        hostname: device.hostname,
        os: device.os,
        member: memberById.get(device.memberId) ?? null,
        lastSeenAt: device.lastSeenAt,
        capturedAt: latest?.capturedAt ?? null,
        drift,
      }
    }),
  )
  const drifting = rows.filter((row) => row.drift.length > 0)
  const byType: Record<string, number> = {}
  for (const flag of drifting.flatMap((row) => row.drift)) byType[flag.type] = (byType[flag.type] ?? 0) + 1
  return { deviceCount: devices.length, devicesWithDrift: drifting.length, byType, devices: drifting }
}
