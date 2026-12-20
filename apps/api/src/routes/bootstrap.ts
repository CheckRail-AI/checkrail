import { Hono } from 'hono'
import { z } from 'zod'
import { auth } from '../auth.js'
import { env } from '../env.js'
import {
  ensureBootstrapVendorOrg,
  grantFirstPlatformOperator,
  isPlatformBootstrapped,
  validatePlatformBootstrapEnv,
  validatePlatformBootstrapSecret,
} from '../lib/platform-bootstrap.js'
import { rateLimit } from '../middleware/rate-limit.js'
import { prismaBase } from '../db.js'
import { signInLink } from '../lib/onboarding.js'

export const bootstrap = new Hono()

const bootstrapBodySchema = z.object({
  vendorOrgSlug: z.string().min(2).max(64).regex(/^[a-z0-9-]+$/).optional(),
  vendorOrgName: z.string().min(1).max(128).optional(),
})

/**
 * Signs the first operator in without a password: a 10-minute sign-in link for that email,
 * only until a platform operator exists (after that the secret opens no accounts).
 * bootstrap-prod.sh follows it with a cookie jar, then calls the route below.
 */
bootstrap.post('/v1/bootstrap/sign-in-link', rateLimit({ windowMs: 60_000, max: 10 }), async (c) => {
  const envGate = validatePlatformBootstrapEnv({ deploymentMode: env.deploymentMode, configuredSecret: env.platformBootstrapSecret })
  if (!envGate.ok) return c.json({ error: envGate.error, ...(envGate.detail ? { detail: envGate.detail } : {}) }, envGate.status)
  const secretGate = validatePlatformBootstrapSecret({
    configuredSecret: envGate.configuredSecret,
    providedSecret: c.req.header('x-platform-bootstrap-secret'),
  })
  if (!secretGate.ok) return c.json({ error: secretGate.error }, secretGate.status)
  const parsed = z.object({ email: z.string().email() }).safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  if (await isPlatformBootstrapped()) {
    return c.json({ error: 'already_bootstrapped', detail: 'sign in at the admin console instead' }, 409)
  }
  return c.json({ url: await signInLink(parsed.data.email, 600, `${env.adminOrigin}/`, { via: 'bootstrap' }) })
})

/** One-time first platform operator for cloud SaaS. Requires PLATFORM_BOOTSTRAP_SECRET. */
bootstrap.post(
  '/v1/bootstrap/platform-operator',
  rateLimit({ windowMs: 60_000, max: 10 }),
  async (c) => {
    const envGate = validatePlatformBootstrapEnv({
      deploymentMode: env.deploymentMode,
      configuredSecret: env.platformBootstrapSecret,
    })
    if (!envGate.ok) {
      return c.json(
        { error: envGate.error, ...(envGate.detail ? { detail: envGate.detail } : {}) },
        envGate.status,
      )
    }

    const session = await auth.api.getSession({ headers: c.req.raw.headers })
    if (!session) return c.json({ error: 'unauthenticated' }, 401)

    const secretGate = validatePlatformBootstrapSecret({
      configuredSecret: envGate.configuredSecret,
      providedSecret: c.req.header('x-platform-bootstrap-secret'),
    })
    if (!secretGate.ok) return c.json({ error: secretGate.error }, secretGate.status)

    const parsedBody = bootstrapBodySchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsedBody.success) {
      return c.json({ error: 'invalid_request', issues: parsedBody.error.issues }, 400)
    }

    const vendorOrgSlug = parsedBody.data.vendorOrgSlug ?? 'checkrail-platform'
    const vendorOrgName = parsedBody.data.vendorOrgName ?? 'CheckRail Platform'

    const outcome = await grantFirstPlatformOperator(session.user.id, 'bootstrap')
    if (outcome === 'already_bootstrapped') {
      const isOperator = await prismaBase.platformOperator.findUnique({
        where: { userId: session.user.id },
      })
      if (!isOperator) {
        return c.json(
          { error: 'already_bootstrapped', detail: 'another user is platform operator' },
          403,
        )
      }
    }

    let vendorOrg
    try {
      vendorOrg = await ensureBootstrapVendorOrg(
        session.user.id,
        vendorOrgSlug,
        vendorOrgName,
      )
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'vendor_org_setup_failed'
      return c.json({ error: 'vendor_org_setup_failed', detail }, 500)
    }

    const status = outcome === 'granted' ? 201 : 200
    return c.json(
      {
        userId: session.user.id,
        email: session.user.email,
        isPlatformOperator: true,
        alreadyBootstrapped: outcome === 'already_bootstrapped',
        vendorOrg,
      },
      status,
    )
  },
)
