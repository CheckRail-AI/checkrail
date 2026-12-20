import { Hono } from 'hono'
import { csvRow } from '@checkrail-ai/inventory-schema'
import { z } from 'zod'
import {
  getActivity,
  getActivityViews,
  getAuditTrail,
  getUnusedMcp,
  getUsageByTeam,
  getUsageByTool,
  getUsageByUser,
  getUsageSummary,
  getUserDetail,
  loadOrgRetentionDays,
  parseAnalyticsWindow,
  usageByToolRow,
  usageByUserRow,
} from '../analytics/index.js'
import { prisma } from '../db.js'
import { contentDispositionAttachment } from '../lib/safe-download.js'
import { requireMember, requireProductRole } from '../middleware/session.js'

export const analytics = new Hono()

analytics.use('/v1/analytics/*', requireMember(), requireProductRole('admin'))

const querySchema = z.object({
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  preset: z.string().optional(),
  mcpServerId: z.string().min(1).max(255).optional(),
  toolName: z.string().min(1).max(255).optional(),
  client: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  expand: z.enum(['users']).optional(),
})

async function resolveWindow(c: {
  get: (k: 'member') => { organizationId: string }
  req: { query: (k: string) => string | undefined }
  json: (body: unknown, status?: number) => Response
}) {
  const ctx = c.get('member')
  const parsed = querySchema.safeParse({
    from: c.req.query('from'),
    to: c.req.query('to'),
    preset: c.req.query('preset'),
    mcpServerId: c.req.query('mcpServerId'),
    toolName: c.req.query('toolName'),
    client: c.req.query('client'),
    limit: c.req.query('limit'),
    offset: c.req.query('offset'),
    expand: c.req.query('expand'),
  })
  if (!parsed.success) {
    return { ok: false as const, response: c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400) }
  }
  const retentionDays = await loadOrgRetentionDays(prisma, ctx.organizationId)
  const window = parseAnalyticsWindow(parsed.data, retentionDays)
  const filters = {
    mcpServerId: parsed.data.mcpServerId,
    toolName: parsed.data.toolName,
    client: parsed.data.client,
  }
  return { ok: true as const, data: parsed.data, window, filters }
}

analytics.get('/v1/analytics/usage/summary', async (c) => {
  const ctx = c.get('member')
  const resolved = await resolveWindow(c)
  if (!resolved.ok) return resolved.response
  const result = await getUsageSummary(ctx.organizationId, resolved.window, resolved.filters)
  return c.json(result)
})

analytics.get('/v1/analytics/usage/by-user', async (c) => {
  const ctx = c.get('member')
  const resolved = await resolveWindow(c)
  if (!resolved.ok) return resolved.response
  const result = await getUsageByUser(ctx.organizationId, resolved.window, resolved.filters, {
    limit: resolved.data.limit ?? 50,
    offset: resolved.data.offset ?? 0,
  })
  return c.json(result)
})

analytics.get('/v1/analytics/usage/by-user/:memberId', async (c) => {
  const ctx = c.get('member')
  const resolved = await resolveWindow(c)
  if (!resolved.ok) return resolved.response
  const result = await getUserDetail(
    ctx.organizationId,
    c.req.param('memberId'),
    resolved.window,
    resolved.filters,
  )
  if (!result) return c.json({ error: 'not_found' }, 404)
  return c.json(result)
})

analytics.get('/v1/analytics/usage/by-tool', async (c) => {
  const ctx = c.get('member')
  const resolved = await resolveWindow(c)
  if (!resolved.ok) return resolved.response
  const expandUsers =
    resolved.data.expand === 'users' &&
    Boolean(resolved.filters.mcpServerId && resolved.filters.toolName)
  const result = await getUsageByTool(
    ctx.organizationId,
    resolved.window,
    resolved.filters,
    expandUsers,
  )
  return c.json(result)
})

analytics.get('/v1/analytics/usage/unused-mcp', async (c) => {
  const ctx = c.get('member')
  const resolved = await resolveWindow(c)
  if (!resolved.ok) return resolved.response
  const result = await getUnusedMcp(ctx.organizationId, resolved.window)
  return c.json(result)
})

analytics.get('/v1/analytics/usage/by-team', async (c) => {
  const ctx = c.get('member')
  const resolved = await resolveWindow(c)
  if (!resolved.ok) return resolved.response
  const result = await getUsageByTeam(ctx.organizationId, resolved.window, resolved.filters)
  return c.json(result)
})

/** Activity's tiles and its By tool, By member and Unused tabs. */
analytics.get('/v1/analytics/activity/views', async (c) => {
  const resolved = await resolveWindow(c)
  if (!resolved.ok) return resolved.response
  return c.json(await getActivityViews(c.get('member').organizationId, resolved.window))
})

/** Activity's Audit log tab: identity changes in the window, newest first. */
analytics.get('/v1/analytics/audit', async (c) => {
  const resolved = await resolveWindow(c)
  if (!resolved.ok) return resolved.response
  return c.json({ entries: await getAuditTrail(c.get('member').organizationId, resolved.window) })
})

const exportSchema = querySchema.extend({
  type: z.enum(['summary', 'by-user', 'by-tool', 'activity']).default('by-user'),
})

analytics.get('/v1/analytics/usage/export.csv', async (c) => {
  const ctx = c.get('member')
  const parsed = exportSchema.safeParse({
    from: c.req.query('from'),
    to: c.req.query('to'),
    preset: c.req.query('preset'),
    mcpServerId: c.req.query('mcpServerId'),
    toolName: c.req.query('toolName'),
    type: c.req.query('type') ?? 'by-user',
  })
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }

  const retentionDays = await loadOrgRetentionDays(prisma, ctx.organizationId)
  const window = parseAnalyticsWindow(parsed.data, retentionDays)
  const filters = {
    mcpServerId: parsed.data.mcpServerId,
    toolName: parsed.data.toolName,
  }

  let csv = ''
  const filename = `usage-${parsed.data.type}`

  if (parsed.data.type === 'summary') {
    const summary = await getUsageSummary(ctx.organizationId, window, filters)
    csv = [
      'date,count,error_rate',
      ...summary.dailyTrend.map((d) => `${d.date},${d.count},${d.errorRate}`),
    ].join('\n')
  } else if (parsed.data.type === 'activity') {
    // The Calls log as shown, metadata only.
    const rows = await getActivity(ctx.organizationId, window, filters, 10_000)
    csv = [
      'time,member,ai_tool,connector,tool,outcome,duration_ms',
      ...rows.map((r) =>
        csvRow([r.at, r.member.email ?? '', r.aiTool ?? '', r.mcpServerId ?? '', r.toolName ?? '', r.outcome, String(r.durationMs ?? '')]),
      ),
    ].join('\n')
  } else if (parsed.data.type === 'by-user') {
    const data = await getUsageByUser(ctx.organizationId, window, filters, {
      limit: 10_000,
      offset: 0,
    })
    csv = [
      'member_id,email,name,invocations,unique_tools,last_active,error_rate',
      ...data.users.map(usageByUserRow),
    ].join('\n')
  } else {
    const data = await getUsageByTool(ctx.organizationId, window, filters)
    csv = [
      'mcp_server_id,tool_name,invocations,unique_users,last_used,avg_latency_ms,error_rate',
      ...data.tools.map(usageByToolRow),
    ].join('\n')
  }

  c.header('Content-Type', 'text/csv; charset=utf-8')
  c.header('Content-Disposition', contentDispositionAttachment(filename))
  return c.body(csv)
})

const outcomeSchema = z.enum(['allowed', 'error', 'denied', 'not_linked', 'not_approved']).optional()

/** Activity rows: member · AI tool · connector · tool · outcome, newest first. */
analytics.get('/v1/analytics/activity', async (c) => {
  const ctx = c.get('member')
  const resolved = await resolveWindow(c)
  if (!resolved.ok) return resolved.response
  const outcome = outcomeSchema.safeParse(c.req.query('outcome'))
  if (!outcome.success) return c.json({ error: 'invalid_request', issues: outcome.error.issues }, 400)
  const memberId = c.req.query('memberId')
  const rows = await getActivity(
    ctx.organizationId,
    resolved.window,
    { ...resolved.filters, outcome: outcome.data, ...(memberId ? { memberId } : {}) },
    resolved.data.limit ?? 50,
  )
  return c.json({ rows, window: { from: resolved.window.from.toISOString(), to: resolved.window.to.toISOString() } })
})
