import { Hono } from 'hono'
import { z } from 'zod'
import { env } from '../env.js'
import { audit } from '../lib/audit.js'
import { readInstallConfig, saveUpdateCheck } from '../lib/install-config.js'
import { knownReleases, newerReleases } from '../lib/updates.js'
import { apiVersion } from '../lib/version.js'
import { requireMember, requireProductRole } from '../middleware/session.js'

/** Newer CheckRail releases, for the admins of a self-hosted install. Cloud updates itself. */
export const updates = new Hono()

updates.use('/v1/updates', async (c, next) => {
  if (env.deploymentMode !== 'self_hosted') return c.json({ error: 'not_found' }, 404)
  await next()
})
updates.use('/v1/updates', requireMember(), requireProductRole('admin'))

async function state() {
  const { updateCheck, locked } = await readInstallConfig()
  const known = updateCheck ? await knownReleases() : null
  return {
    enabled: updateCheck,
    locked,
    current: apiVersion.version,
    checkedAt: known ? new Date(known.checkedAt).toISOString() : null,
    releases: known ? newerReleases(known.releases, apiVersion.version) : [],
  }
}

updates.get('/v1/updates', async (c) => c.json(await state()))

updates.patch('/v1/updates', async (c) => {
  const parsed = z.object({ enabled: z.boolean() }).safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const { enabled } = parsed.data
  try {
    await saveUpdateCheck(enabled)
  } catch (error) {
    console.error('[updates] config.yaml was not saved:', error instanceof Error ? error.message : error)
    return c.json({ error: 'config_not_writable', detail: 'config.yaml could not be changed on this server' }, 409)
  }
  const ctx = c.get('member')
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    actorUserId: ctx.userId,
    action: 'install.update_check',
    targetType: 'organization',
    targetId: ctx.organizationId,
    metadata: { enabled },
  })
  return c.json(await state())
})
