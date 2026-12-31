import { UnsupportedManifestVersionError } from '@checkrail-ai/manifest-schema'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { auth } from './auth.js'
import { env } from './env.js'
import { analytics } from './routes/analytics.js'
import { admin } from './routes/admin.js'
import { aiSettings } from './routes/ai-settings.js'
import { billing } from './routes/billing.js'
import { bootstrap } from './routes/bootstrap.js'
import { bundles } from './routes/bundles.js'
import { connectors } from './routes/connectors.js'
import { deviceOauth } from './routes/device-oauth.js'
import { devices } from './routes/devices.js'
import { events } from './routes/events.js'
import { inventory } from './routes/inventory.js'
import { invitations } from './routes/invitations.js'
import { mcpGrants } from './routes/mcp-grants.js'
import { mcpOauthClients } from './routes/mcp-oauth-clients.js'
import { agentClients } from './routes/agent-clients.js'
import { apiKeys } from './routes/api-keys.js'
import { linkedAccounts } from './routes/linked-accounts.js'
import { mcpOauth } from './routes/mcp-oauth.js'
import { marketplace } from './routes/marketplace.js'
import { me } from './routes/me.js'
import { operator } from './routes/operator.js'
import { operatorInsights } from './routes/operator-insights.js'
import { review } from './routes/review.js'
import { checkrailMcp } from './routes/checkrail-mcp.js'
import { skillPacks } from './routes/skill-packs.js'
import { stripeWebhook } from './routes/stripe-webhook.js'
import { teams } from './routes/teams.js'
import { toolCatalog } from './routes/tool-catalog.js'
import { toolPolicy } from './routes/tool-policy.js'
import { home } from './routes/home.js'
import { publicRoutes } from './routes/public.js'
import { signup } from './routes/signup.js'
import { updates } from './routes/updates.js'
import { version } from './routes/version.js'
import { CLIENT_IP_HEADER, clientIp } from './middleware/rate-limit.js'

const ALLOWED_BA_ORG_PATHS = new Set([
  '/api/auth/organization/set-active',
  '/api/auth/organization/get-invitation',
  '/api/auth/organization/list-user-invitations',
  '/api/auth/organization/accept-invitation',
])

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024 // 1 MiB
const SKILL_PACK_UPLOAD_PATH_RE = /^\/v1\/skill-packs\/[^/]+\/versions\/upload\/?$/
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * HTML security headers for API-served OAuth / sign-in pages.
 * `form-action` is intentionally omitted so Chromium allows OAuth 302 redirects
 * to client `redirect_uri`s; `connect-src 'self'` allows `/api/auth/*` fetches.
 */
const API_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"

/** Non-cookie /v1/* mutating routes authenticated by bearer JWT, webhook HMAC, bootstrap header, or public flow. */
function isCsrfExemptV1Path(path: string): boolean {
  const normalized = path.replace(/\/+$/, '')
  return (
    normalized === '/v1/stripe/webhook' ||
    normalized === '/v1/mcp' ||
    normalized.startsWith('/v1/mcp/') ||
    normalized === '/v1/devices/register' ||
    normalized.startsWith('/v1/devices/me/') ||
    normalized === '/v1/events/invocations' ||
    normalized === '/v1/events/tool-catalog' ||
    normalized.startsWith('/v1/bootstrap/') ||
    normalized.startsWith('/v1/public/')
  )
}

export function buildApp(): Hono {
  const app = new Hono()

  app.use(
    logger((line, ...rest) => {
      // Query-string secrets: upstream OAuth callbacks carry `code` and `state`.
      const redacted = line.replace(/([?&](?:token|access_token|refresh_token|id_token|code|state)=)[^&\s]+/gi, '$1[REDACTED]')
      console.log(redacted, ...rest)
    }),
  )
  app.use(
    '*',
    cors({
      origin: env.adminOrigin,
      credentials: true,
      allowHeaders: ['Content-Type', 'Authorization'],
      // Every admin call is preflighted; without this browsers ask again after 5 s. 2 h is Chrome's cap.
      maxAge: 7200,
    }),
  )

  // Security headers on every text/html response served by the API (OAuth authorize & sign-in pages).
  app.use('*', async (c, next) => {
    await next()
    const contentType = c.res.headers.get('content-type') ?? ''
    if (contentType.toLowerCase().includes('text/html')) {
      if (!c.res.headers.has('X-Frame-Options')) c.res.headers.set('X-Frame-Options', 'DENY')
      if (!c.res.headers.has('X-Content-Type-Options')) c.res.headers.set('X-Content-Type-Options', 'nosniff')
      if (!c.res.headers.has('Referrer-Policy')) c.res.headers.set('Referrer-Policy', 'same-origin')
      if (!c.res.headers.has('Cache-Control')) c.res.headers.set('Cache-Control', 'no-store')
      if (!c.res.headers.has('Content-Security-Policy')) c.res.headers.set('Content-Security-Policy', API_HTML_CSP)
    }
  })

  // Global 1 MiB body limit across all routes except SkillPack zip uploads (which enforce their own higher cap).
  const defaultBodyLimit = bodyLimit({
    maxSize: DEFAULT_MAX_BODY_BYTES,
    onError: (c) => c.json({ error: 'payload_too_large' }, 413),
  })
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST' && SKILL_PACK_UPLOAD_PATH_RE.test(c.req.path)) {
      return next()
    }
    return defaultBodyLimit(c, next)
  })

  // Centralized CSRF protection for all cookie-authenticated mutating /v1/* routes:
  // requires Origin === env.adminOrigin and an expected non-simple Content-Type.
  app.use('/v1/*', async (c, next) => {
    const method = c.req.method.toUpperCase()
    if (!MUTATING_METHODS.has(method) || isCsrfExemptV1Path(c.req.path)) {
      return next()
    }
    if (c.req.header('origin') !== env.adminOrigin) {
      return c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)
    }
    const rawContentType = c.req.header('content-type')
    const mediaType = rawContentType ? rawContentType.split(';')[0]!.trim().toLowerCase() : ''
    if (method === 'POST' && SKILL_PACK_UPLOAD_PATH_RE.test(c.req.path)) {
      if (mediaType !== 'multipart/form-data') {
        return c.json({ error: 'unsupported_media_type', detail: 'multipart/form-data Content-Type required' }, 415)
      }
      return next()
    }
    const contentLength = c.req.header('content-length')
    const emptyDelete =
      method === 'DELETE' &&
      !rawContentType &&
      (!contentLength || contentLength === '0') &&
      !c.req.header('transfer-encoding')
    if (!emptyDelete && mediaType !== 'application/json') {
      return c.json({ error: 'unsupported_media_type', detail: 'application/json Content-Type required' }, 415)
    }
    return next()
  })

  app.get('/health', (c) => c.json({ ok: true }))

  // SSO providers are managed through /v1/sso/* only (admin, audited, OIDC). Better Auth's own
  // /sso/register takes no org, so any signed-in user could claim a domain; only the IdP callback stays.
  app.all('/api/auth/sso/*', (c, next) => (c.req.path.startsWith('/api/auth/sso/callback') ? next() : c.json({ error: 'not_found' }, 404)))
  // Better Auth organization routes do not enforce CheckRail's active-member, product-role,
  // seat-limit, or audit invariants; expose only the session/invitation routes the console uses.
  // Orgs are created through /v1/signup/organization or the operator API, seed and smoke scripts included.
  app.all('/api/auth/organization/*', (c, next) =>
    ALLOWED_BA_ORG_PATHS.has(c.req.path.replace(/\/+$/, '')) ? next() : c.json({ error: 'not_found' }, 404),
  )
  // Better Auth handles /api/auth/* (sessions, org, invitations, SSO sign-in).
  // Its rate limiter keys on CLIENT_IP_HEADER only (auth.ts), which is set here from the trusted
  // proxy chain, replacing anything the client sent.
  app.on(['GET', 'POST'], '/api/auth/*', (c) => {
    const headers = new Headers(c.req.raw.headers)
    const ip = clientIp(c)
    if (ip) headers.set(CLIENT_IP_HEADER, ip)
    else headers.delete(CLIENT_IP_HEADER)
    return auth.handler(new Request(c.req.raw, { headers, duplex: 'half' } as RequestInit))
  })

  app.route('/', deviceOauth)
  app.route('/', mcpOauth)
  app.route('/', mcpGrants)
  app.route('/', mcpOauthClients)
  app.route('/', agentClients)
  app.route('/', apiKeys)
  app.route('/', toolCatalog)
  app.route('/', connectors)
  app.route('/', marketplace)
  app.route('/', toolPolicy)
  app.route('/', home)
  app.route('/', linkedAccounts)
  app.route('/', checkrailMcp)
  app.route('/', me)
  app.route('/', version)
  app.route('/', updates)
  app.route('/', signup)
  app.route('/', teams)
  app.route('/', bundles)
  app.route('/', review)
  app.route('/', invitations)
  app.route('/', admin)
  app.route('/', aiSettings)
  app.route('/', devices)
  app.route('/', inventory)
  app.route('/', analytics)
  app.route('/', events)
  app.route('/', skillPacks)
  app.route('/', publicRoutes)
  app.route('/', bootstrap)
  app.route('/', operator)
  app.route('/', operatorInsights)
  app.route('/', billing)
  app.route('/', stripeWebhook)

  app.onError((err, c) => {
    // Stored manifests with a pre-ADR-0017 schema id: say so, rather than a bare 500.
    if (err instanceof UnsupportedManifestVersionError) {
      console.error(err)
      return c.json({ error: 'unsupported_manifest_version', message: err.message }, 500)
    }
    // Hono's default handler.
    if ('getResponse' in err) return err.getResponse()
    console.error(err)
    return c.text('Internal Server Error', 500)
  })

  return app
}
