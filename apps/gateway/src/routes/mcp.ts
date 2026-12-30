import { Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { bearerToken, requireDevice } from '../middleware/device.js'
import { deviceTokenSignedByUs, pastUnverifiedExp } from '../lib/tokens.js'
import { handleMcpIngress } from '../mcp/ingress.js'
import { tunnelConnectedCount } from '../tunnel/registry.js'
import { gatewayVersion } from '../version.js'
import { checkPrincipalRateLimit, clientIp, gatewayRateLimits, MCP_BODY_LIMIT_BYTES } from './org.js'

export const mcp = new Hono()

const mcpBodyLimit = bodyLimit({ maxSize: MCP_BODY_LIMIT_BYTES })
/**
 * Failed device auth is bucketed per address, counted only for real failures. A full
 * bucket never refuses a token that carries our HMAC: before auth it stops only requests
 * with no token or one that fails that local check; others are refused only if auth fails.
 * Expired device tokens are routine refreshes with their own, larger bucket; once it is
 * full, a token whose own `exp` has passed gets the 401 it would get anyway, unverified
 * (a 401, not a 429, so the agent refreshes at once).
 * ponytail: peek-then-count is not atomic (a concurrent burst can pass the limit by the
 * number in flight). Upgrade path: count before auth and refund on success.
 */
const unauthIpLimit: MiddlewareHandler = async (c, next) => {
  const ip = clientIp(c)
  const token = bearerToken(c)
  const peek = gatewayRateLimits.unauthIp.peek(ip)
  if (!peek.allowed && !(token && deviceTokenSignedByUs(token))) {
    return c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(peek.retryAfterSec) })
  }
  if (token && !gatewayRateLimits.expiredIp.peek(ip).allowed && pastUnverifiedExp(token)) {
    return c.json({ error: 'invalid_token' }, 401)
  }
  await next()
  if (c.res.status !== 401) return
  if (c.get('deviceTokenExpired')) {
    gatewayRateLimits.expiredIp.check(ip)
    return
  }
  const verdict = gatewayRateLimits.unauthIp.check(ip)
  if (!verdict.allowed) {
    c.res = c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(verdict.retryAfterSec) })
  }
}

// One route in every environment: the org is whatever the device token says.
// There used to be a dev-only POST /{orgSlug}/{mcpServerId} that the agent and
// the smoke script assumed everywhere, which is how cloud_gateway mode shipped
// unable to reach a deployed gateway.
mcp.post('/:mcpServerId', mcpBodyLimit, unauthIpLimit, requireDevice(), async (c) => {
  const device = c.get('device')
  const verdict = checkPrincipalRateLimit(device.organizationId, device.memberId)
  if (!verdict.allowed) {
    return c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(verdict.retryAfterSec) })
  }
  return handleMcpIngress(c, c.req.param('mcpServerId')!)
})

mcp.get('/health/detail', (c) =>
  c.json({
    ok: true,
    ...gatewayVersion,
    tunnelConnectedDevices: tunnelConnectedCount(),
  }),
)
