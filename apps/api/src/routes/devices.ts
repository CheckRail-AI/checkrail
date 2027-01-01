import { Hono } from 'hono'
import { z } from 'zod'
import { parseDeviceInventorySnapshot } from '@checkrail-ai/inventory-schema'
import { getUserDetail, loadOrgRetentionDays, parseAnalyticsWindow } from '../analytics/index.js'
import { prisma } from '../db.js'
import { env } from '../env.js'
import { driftCountFromPayload } from '../inventory/helpers.js'
import { assertCanRegisterDevice, assertSyncAllowed, CommercialError } from '../lib/commercial.js'
import { isOlder } from '../lib/updates.js'
import { apiVersion } from '../lib/version.js'
import { policyStore } from '@checkrail-ai/database/governance'
import { memberToolPolicy } from '@checkrail-ai/mcp-governance/policy-store'
import { serversWithDenyRules } from '@checkrail-ai/mcp-governance'
import { loadMemberSyncState } from '../sync/member-sync.js'
import { resolveSkillPackDownloads } from '../sync/skill-packs.js'
import { requireDevice } from '../middleware/device.js'
import { rateLimit } from '../middleware/rate-limit.js'
import { DEVICE_HOSTNAME_PATTERN } from '../lib/safe-download.js'
import { requireMember, requireProductRole } from '../middleware/session.js'

export const devices = new Hono()

devices.get('/v1/devices', requireMember(), requireProductRole('admin'), async (c) => {
  const ctx = c.get('member')
  const rows = await prisma.device.findMany({
    where: { organizationId: ctx.organizationId },
    orderBy: { lastSeenAt: 'desc' },
  })
  const memberIds = [...new Set(rows.map((d) => d.memberId))]
  const members = await prisma.member.findMany({
    where: { id: { in: memberIds }, organizationId: ctx.organizationId },
    include: { user: { select: { email: true, name: true } } },
  })
  const memberById = new Map(members.map((m) => [m.id, m]))

  // Each Device's latest snapshot in one query, not one query per Device.
  const snapshots = await prisma.$queryRaw<{ deviceId: string; payload: unknown; capturedAt: Date }[]>`
    SELECT d.id AS "deviceId", s.payload, s."capturedAt"
    FROM device d
    CROSS JOIN LATERAL (
      SELECT payload, "capturedAt" FROM "deviceInventorySnapshot"
      WHERE "deviceId" = d.id ORDER BY "capturedAt" DESC LIMIT 1
    ) s
    WHERE d."organizationId" = ${ctx.organizationId}
  `
  const snapshotBy = new Map(snapshots.map((s) => [s.deviceId, s]))

  const devices = rows.map((d) => {
    const latestSnapshot = snapshotBy.get(d.id)
    return {
      id: d.id,
      hostname: d.hostname,
      os: d.os,
      agentVersion: d.agentVersion,
      agentOutdated: isOlder(d.agentVersion, apiVersion.version),
      lastSeenAt: d.lastSeenAt,
      consentAt: d.consentAt,
      revokedAt: d.revokedAt,
      createdAt: d.createdAt,
      driftCount: latestSnapshot?.payload ? driftCountFromPayload(latestSnapshot.payload) : 0,
      inventoryCapturedAt: latestSnapshot?.capturedAt ?? null,
      member: memberById.get(d.memberId)
        ? {
            id: d.memberId,
            email: memberById.get(d.memberId)!.user.email,
            name: memberById.get(d.memberId)!.user.name,
          }
        : { id: d.memberId, email: null, name: null },
    }
  })

  return c.json({ devices, serverVersion: apiVersion.version })
})

devices.get('/v1/devices/:id', requireMember(), requireProductRole('admin'), async (c) => {
  const ctx = c.get('member')
  const device = await prisma.device.findFirst({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
  })
  if (!device) return c.json({ error: 'not_found' }, 404)
  const member = await prisma.member.findFirst({
    where: { id: device.memberId, organizationId: ctx.organizationId },
    include: { user: { select: { email: true, name: true } } },
  })
  const latestSnapshot = await prisma.deviceInventorySnapshot.findFirst({
    where: { deviceId: device.id },
    orderBy: { capturedAt: 'desc' },
  })
  return c.json({
    device: {
      ...device,
      agentOutdated: isOlder(device.agentVersion, apiVersion.version),
      member: member
        ? { id: member.id, email: member.user.email, name: member.user.name }
        : null,
      latestInventory: latestSnapshot,
    },
  })
})

const registerSchema = z.object({
  hostname: z
    .string()
    .min(1)
    .max(255)
    .regex(DEVICE_HOSTNAME_PATTERN, 'hostname must contain only letters, numbers, dots, hyphens, and underscores'),
  os: z.enum(['macos', 'windows']),
  agentVersion: z.string().min(1).max(64),
  consentVersion: z.string().min(1).max(64),
  consentAccepted: z.literal(true),
})

devices.post(
  '/v1/devices/register',
  rateLimit({ windowMs: 60_000, max: 10 }),
  requireDevice({ registered: false }),
  async (c) => {
    const parsed = registerSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
    }
    const ctx = c.get('device')
    if (ctx.deviceId) return c.json({ error: 'already_registered', deviceId: ctx.deviceId }, 409)

    try {
      await assertCanRegisterDevice(prisma, ctx.organizationId)
    } catch (err) {
      if (err instanceof CommercialError) {
        return c.json({ error: err.code, detail: err.message }, err.status)
      }
      throw err
    }

    const device = await prisma.device.create({
      data: {
        organizationId: ctx.organizationId,
        memberId: ctx.memberId,
        hostname: parsed.data.hostname,
        os: parsed.data.os,
        agentVersion: parsed.data.agentVersion,
        consentAt: new Date(),
        consentVersion: parsed.data.consentVersion,
        lastSeenAt: new Date(),
      },
    })
    // Bind the refresh chain to the device; future access tokens carry did.
    await prisma.deviceToken.update({
      where: { id: ctx.tokenId },
      data: { deviceId: device.id },
    })
    return c.json({ deviceId: device.id }, 201)
  },
)

/**
 * Org context for the agent's consent screen (task 03). Available before
 * registration — the device token proves membership but no Device row exists
 * until consent is accepted.
 */
devices.get('/v1/devices/me/org', requireDevice({ registered: false }), async (c) => {
  const ctx = c.get('device')
  const [org, settings, member] = await Promise.all([
    prisma.organization.findUnique({ where: { id: ctx.organizationId } }),
    prisma.organizationSettings.findUnique({ where: { organizationId: ctx.organizationId } }),
    prisma.member.findUnique({
      where: { id: ctx.memberId },
      include: { user: { select: { email: true, name: true } } },
    }),
  ])
  if (!org) return c.json({ error: 'unknown_organization' }, 404)
  return c.json({
    organizationId: org.id,
    name: org.name,
    slug: org.slug,
    privacyPolicyUrl: settings?.privacyPolicyUrl ?? null,
    user: member
      ? { name: member.user.name, email: member.user.email }
      : null,
  })
})

const heartbeatSchema = z.object({
  agentVersion: z.string().max(64).optional(),
})

devices.post('/v1/devices/me/heartbeat', requireDevice(), async (c) => {
  const ctx = c.get('device')
  const parsed = heartbeatSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  await prisma.device.update({
    where: { id: ctx.deviceId! },
    data: {
      lastSeenAt: new Date(),
      ...(parsed.data.agentVersion ? { agentVersion: parsed.data.agentVersion } : {}),
    },
  })
  // The agent shares the server's release number, so this is how it learns that it is outdated.
  return c.json({ ok: true, serverVersion: apiVersion.version })
})

const inventorySchema = z.object({
  capturedAt: z.string().datetime().optional(),
  payload: z.unknown(),
})

devices.post('/v1/devices/me/inventory', requireDevice(), async (c) => {
  const parsed = inventorySchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const snapshotParsed = parseDeviceInventorySnapshot(parsed.data.payload)
  if (!snapshotParsed.success) {
    return c.json(
      { error: 'invalid_inventory', issues: snapshotParsed.error.issues },
      400,
    )
  }
  const ctx = c.get('device')
  if (snapshotParsed.data.deviceId !== ctx.deviceId) {
    return c.json({ error: 'device_id_mismatch' }, 400)
  }
  const snapshot = await prisma.deviceInventorySnapshot.create({
    data: {
      organizationId: ctx.organizationId,
      deviceId: ctx.deviceId!,
      capturedAt: parsed.data.capturedAt ? new Date(parsed.data.capturedAt) : new Date(),
      payload: snapshotParsed.data as object,
    },
  })
  return c.json({ snapshotId: snapshot.id, driftCount: snapshotParsed.data.drift.length }, 201)
})

/**
 * Published manifests for the member's teams + org-wide assignments.
 * Returns ordered bundle list plus merged manifest for desktop apply (task 07).
 */
devices.get('/v1/devices/me/sync', requireDevice(), async (c) => {
  const ctx = c.get('device')

  try {
    await assertSyncAllowed(prisma, ctx.organizationId)
  } catch (err) {
    if (err instanceof CommercialError) {
      return c.json({ error: err.code, detail: err.message }, err.status)
    }
    throw err
  }

  const member = await prisma.member.findUnique({ where: { id: ctx.memberId } })
  if (!member) return c.json({ error: 'access_revoked' }, 401)

  const [org, syncState, settings] = await Promise.all([
    prisma.organization.findUnique({ where: { id: ctx.organizationId } }),
    loadMemberSyncState(ctx.organizationId, ctx.memberId),
    prisma.organizationSettings.findUnique({
      where: { organizationId: ctx.organizationId },
    }),
  ])
  if (!org) return c.json({ error: 'unknown_organization' }, 404)
  if (!syncState) return c.json({ error: 'access_revoked' }, 401)

  const { mergedManifest, bundles: resolved } = syncState

  const bundles = resolved.map((b) => ({
    bundleId: b.bundleId,
    slug: b.slug,
    bundleVersionId: b.bundleVersionId,
    version: b.version,
    manifest: b.manifest,
    priority: b.priority,
  }))

  const skillPackDownloads = await resolveSkillPackDownloads(
    ctx.organizationId,
    mergedManifest,
  )

  // ADR-0021 §4: the device gets its Member's rules with sync, never from the client.
  // The engine loopback evaluates them; the Rust local proxy cannot yet, so it refuses
  // `serversWithDenyRules` (fail closed). Only servers this device serves are sent.
  const served = new Set((mergedManifest.spec.mcpServers ?? []).map((s) => s.id))
  const policy = await memberToolPolicy(policyStore, ctx.organizationId, ctx.memberId)
  const rules = policy.rules.filter((r) => served.has(r.mcpServerId))
  const toolPolicy = {
    rules,
    agentClients: policy.agentClients.filter((e) => rules.some((r) => r.subjectKind === 'agent_client' && r.subjectId === e.id)),
    teamIds: policy.teamIds,
    serversWithDenyRules: serversWithDenyRules(rules),
  }

  const proxyMode = settings?.proxyMode ?? 'cloud_gateway'
  const pollIntervalMinutes = settings?.pollIntervalMinutes ?? 10
  const mcpOfflineGraceHours = Math.min(24, Math.max(0, settings?.mcpOfflineGraceHours ?? 24))

  return c.json({
    organization: { slug: org.slug, name: org.name },
    orgSettings: { proxyMode, pollIntervalMinutes, mcpOfflineGraceHours },
    proxyMode,
    pollIntervalMinutes,
    mcpOauthIssuer: env.mcpOauthIssuer,
    mcpOfflineGraceHours,
    bundles,
    assignments: bundles.map((b) => ({
      bundleVersionId: b.bundleVersionId,
      version: b.version,
      manifest: b.manifest,
    })),
    mergedManifest,
    skillPackDownloads,
    toolPolicy,
  })
})

const usagePresetSchema = z.object({
  preset: z.enum(['7d', '30d', '90d']).optional(),
})

export function buildDeviceUsageResponse(
  detail: NonNullable<Awaited<ReturnType<typeof getUserDetail>>>,
) {
  const lastActive = detail.tools.reduce<string | null>((latest, tool) => {
    if (!tool.lastUsed) return latest
    if (!latest || tool.lastUsed > latest) return tool.lastUsed
    return latest
  }, null)

  return {
    totalInvocations: detail.totalInvocations,
    errorRate: detail.errorRate,
    lastActive,
    topTools: detail.tools.slice(0, 10).map((tool) => ({
      mcpServerId: tool.mcpServerId,
      toolName: tool.toolName,
      invocations: tool.count,
    })),
    series: detail.dailyTrend.map((point) => ({
      date: point.date,
      count: point.count,
    })),
    window: detail.window,
  }
}

/** Personal MCP usage for the signed-in member (device JWT). */
devices.get('/v1/devices/me/usage', requireDevice(), async (c) => {
  const parsed = usagePresetSchema.safeParse({
    preset: c.req.query('preset') ?? undefined,
  })
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }

  const ctx = c.get('device')
  const retentionDays = await loadOrgRetentionDays(prisma, ctx.organizationId)
  const window = parseAnalyticsWindow(
    { preset: parsed.data.preset ?? '7d' },
    retentionDays,
  )
  const detail = await getUserDetail(ctx.organizationId, ctx.memberId, window)
  if (!detail) return c.json({ error: 'not_found' }, 404)

  return c.json(buildDeviceUsageResponse(detail))
})
