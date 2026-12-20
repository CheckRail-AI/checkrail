import { Hono } from 'hono'
import { z } from 'zod'
import { createCatalogRecorder } from '@checkrail-ai/mcp-governance/catalog-store'
import { prisma } from '../db.js'
import { env } from '../env.js'
import { audit } from '../lib/audit.js'
import { requireDevice } from '../middleware/device.js'
import { rateLimit } from '../middleware/rate-limit.js'
import { requireAnyProductRole, requireMember, requireProductRole } from '../middleware/session.js'
import { loadMemberSyncState } from '../sync/member-sync.js'

/** Tool catalog (ADR-0015): capability metadata servers advertise. Never prompts, arguments or responses. */
export const toolCatalog = new Hono()

const recorder = createCatalogRecorder(prisma)

const toolSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(20_000).optional(),
  inputSchema: z
    .record(z.string(), z.unknown())
    .refine((v) => JSON.stringify(v).length <= 65_536, 'inputSchema over 64 KB')
    .optional(),
  annotations: z.object({ readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional() }).passthrough().optional(),
})

const ingestSchema = z.object({
  listings: z
    .array(z.object({ mcpServerId: z.string().min(1).max(255), tools: z.array(toolSchema).max(500) }))
    .min(1)
    .max(50),
})

/**
 * The device loopback RS in local_proxy mode reports what its upstreams advertise.
 * A device may only report servers its Member is assigned; anything else is dropped.
 */
toolCatalog.post(
  '/v1/events/tool-catalog',
  requireDevice(),
  rateLimit({ windowMs: 60_000, max: 30 }),
  async (c) => {
    const parsed = ingestSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
    const ctx = c.get('device')
    const sync = await loadMemberSyncState(ctx.organizationId, ctx.memberId)
    const assigned = new Set((sync?.mergedManifest.spec.mcpServers ?? []).map((s) => s.id))
    const accepted = parsed.data.listings.filter((l) => assigned.has(l.mcpServerId))
    await Promise.all(
      accepted.map((l) =>
        recorder.record({ organizationId: ctx.organizationId, mcpServerId: l.mcpServerId, proxyMode: 'local_proxy', tools: l.tools }),
      ),
    )
    return c.json({ accepted: accepted.length }, 202)
  },
)

toolCatalog.use('/v1/mcp-servers/:id/tool-catalog', requireMember(), requireAnyProductRole('editor', 'security'))

/** What a server advertises now (the versions not retired). */
toolCatalog.get('/v1/mcp-servers/:id/tool-catalog', async (c) => {
  const { organizationId } = c.get('member')
  const mcpServerId = c.req.param('id')
  const tools = await prisma.mcpToolCatalogEntry.findMany({
    where: { organizationId, mcpServerId, retiredAt: null },
    orderBy: { toolName: 'asc' },
    select: {
      toolName: true,
      description: true,
      inputSchema: true,
      readOnlyHint: true,
      destructiveHint: true,
      firstSeenAt: true,
      lastSeenAt: true,
    },
  })
  return c.json({
    mcpServerId,
    tools: tools.map((t) => ({ ...t, unannotated: t.readOnlyHint === null && t.destructiveHint === null })),
  })
})

for (const path of ['/v1/tool-catalog-changes', '/v1/tool-catalog-changes/*']) {
  toolCatalog.use(path, requireMember(), requireProductRole('security'))
}

/** Changes under already-seen servers, newest first; unacknowledged only unless `all=1`. */
toolCatalog.get('/v1/tool-catalog-changes', async (c) => {
  const { organizationId } = c.get('member')
  const all = c.req.query('all') === '1'
  const mcpServerId = c.req.query('mcpServerId')
  const changes = await prisma.mcpToolCatalogChange.findMany({
    where: { organizationId, ...(all ? {} : { acknowledgedAt: null }), ...(mcpServerId ? { mcpServerId } : {}) },
    orderBy: { detectedAt: 'desc' },
    take: 200,
  })
  const ids = [...new Set(changes.flatMap((ch) => [ch.beforeEntryId, ch.afterEntryId]).filter((id): id is string => !!id))]
  const entries = await prisma.mcpToolCatalogEntry.findMany({
    where: { id: { in: ids }, organizationId },
    select: { id: true, description: true, inputSchema: true, readOnlyHint: true, destructiveHint: true },
  })
  const byId = new Map(entries.map((e) => [e.id, e]))
  return c.json({
    changes: changes.map((ch) => ({
      id: ch.id,
      mcpServerId: ch.mcpServerId,
      toolName: ch.toolName,
      changeType: ch.changeType,
      detectedAt: ch.detectedAt,
      acknowledgedAt: ch.acknowledgedAt,
      before: ch.beforeEntryId ? (byId.get(ch.beforeEntryId) ?? null) : null,
      after: ch.afterEntryId ? (byId.get(ch.afterEntryId) ?? null) : null,
    })),
  })
})

toolCatalog.post('/v1/tool-catalog-changes/:id/acknowledge', async (c) => {
  if (c.req.header('origin') !== env.adminOrigin) {
    return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
  }
  const member = c.get('member')
  const id = c.req.param('id')
  const { count } = await prisma.mcpToolCatalogChange.updateMany({
    where: { id, organizationId: member.organizationId, acknowledgedAt: null },
    data: { acknowledgedAt: new Date(), acknowledgedByMemberId: member.memberId },
  })
  if (count === 0) return c.json({ error: 'not_found' }, 404)
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: 'tool_catalog_change.acknowledge',
    targetType: 'mcpToolCatalogChange',
    targetId: id,
  })
  return c.json({ acknowledged: true })
})
