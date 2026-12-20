import { Hono } from 'hono'
import { z } from 'zod'
import { prisma } from '../db.js'
import { rateLimit } from '../middleware/rate-limit.js'
import { requireDevice } from '../middleware/device.js'

export const events = new Hono()

// Metadata only — no args, prompts, or response bodies (ADR-0004 / PLAN telemetry).
const invocationSchema = z.object({
  mcpServerId: z.string().min(1).max(255),
  toolName: z.string().min(1).max(255),
  startedAt: z.string().datetime(),
  durationMs: z.number().int().min(0),
  status: z.enum(['ok', 'error', 'denied']),
  errorClass: z.string().max(255).optional(),
  proxyMode: z.enum(['cloud_gateway', 'local_proxy']),
  clientTarget: z.string().max(64).optional(),
  protocolEra: z.string().max(64).optional(),
  protocolVersion: z.string().max(64).optional(),
  route: z.string().max(64).optional(),
  fallbackReason: z.string().max(255).optional(),
  // Loopback-verified client (ADR-0019 §5); kept only if it matches a grant of this device.
  oauthClientId: z.string().max(200).optional(),
  grantId: z.string().max(64).optional(),
})

const batchSchema = z.object({
  events: z.array(invocationSchema).min(1).max(500),
})

events.post(
  '/v1/events/invocations',
  requireDevice(),
  rateLimit({ windowMs: 60_000, max: 60 }),
  async (c) => {
  const parsed = batchSchema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('device')
  // A device can only attribute calls to its own grants: anything else is dropped, never recorded.
  const grantIds = [...new Set(parsed.data.events.flatMap((e) => (e.grantId ? [e.grantId] : [])))]
  const grants = grantIds.length
    ? await prisma.mcpClientGrant.findMany({
        where: { id: { in: grantIds }, deviceId: ctx.deviceId, memberId: ctx.memberId, organizationId: ctx.organizationId },
        select: { id: true, oauthClientId: true },
      })
    : []
  const clientByGrant = new Map(grants.map((g) => [g.id, g.oauthClientId]))
  const attributed = (e: { grantId?: string; oauthClientId?: string }) =>
    e.grantId && e.oauthClientId && clientByGrant.get(e.grantId) === e.oauthClientId
  // org/device/member always come from the token, never the payload.
  await prisma.invocationEvent.createMany({
    data: parsed.data.events.map((e) => ({
      organizationId: ctx.organizationId,
      deviceId: ctx.deviceId!,
      memberId: ctx.memberId,
      mcpServerId: e.mcpServerId,
      toolName: e.toolName,
      startedAt: new Date(e.startedAt),
      durationMs: e.durationMs,
      status: e.status,
      errorClass: e.errorClass ?? null,
      proxyMode: e.proxyMode,
      clientTarget: e.clientTarget ?? null,
      protocolEra: e.protocolEra ?? null,
      protocolVersion: e.protocolVersion ?? null,
      route: e.route ?? null,
      fallbackReason: e.fallbackReason ?? null,
      oauthClientId: attributed(e) ? e.oauthClientId! : null,
      grantId: attributed(e) ? e.grantId! : null,
    })),
  })
  return c.json({ accepted: parsed.data.events.length }, 202)
  },
)
