import { Hono } from 'hono'
import { z } from 'zod'
import { auth } from '../auth.js'
import { env } from '../env.js'
import { apiVersion, type ServiceVersion } from '../lib/version.js'

export const version = new Hono()

type GatewayVersion = { status: 'ok' } & ServiceVersion | { status: 'not_configured' | 'unreachable' }

// Gateways older than this field answer without it: reachable, version unknown.
const healthDetailSchema = z.object({
  version: z.string().max(64).nullish().transform((v) => v ?? null),
  commit: z.string().max(64).nullish().transform((v) => v ?? null),
})

async function gatewayVersion(): Promise<GatewayVersion> {
  if (!env.gatewayInternalUrl) return { status: 'not_configured' }
  try {
    const res = await fetch(`${env.gatewayInternalUrl}/health/detail`, { signal: AbortSignal.timeout(3000), redirect: 'error' })
    if (!res.ok) {
      await res.body?.cancel()
      return { status: 'unreachable' }
    }
    return { status: 'ok', ...healthDetailSchema.parse(await res.json()) }
  } catch {
    return { status: 'unreachable' }
  }
}

/** What this install runs, for the console's About dialog. Any signed-in user, with or without an org. */
version.get('/v1/version', async (c) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) return c.json({ error: 'unauthenticated' }, 401)
  return c.json({ api: apiVersion, gateway: await gatewayVersion(), deploymentMode: env.deploymentMode })
})
