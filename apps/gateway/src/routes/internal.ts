import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { recordToolCatalog } from '@checkrail-ai/mcp-governance/catalog-store'
import { CONNECTOR_FIELDS, orm } from '@checkrail-ai/database'
import { catalogStore } from '@checkrail-ai/database/governance'
import { env } from '../env.js'
import { mcpJwks } from '../lib/mcp-token.js'
import { verifyConnectorTestToken } from '../lib/internal-token.js'
import { testConnector } from '../mcp/connector-test.js'
import { catalogTools, connectUpstream } from '../mcp/proxy-factory.js'
import { brokeredToken } from '../upstream/broker.js'
import { clientIp, gatewayRateLimits } from './org.js'

/**
 * API → gateway calls. The gateway is the only service that reads brokered
 * tokens to call an upstream (ADR-0020 §3), so "Test with your account"
 * runs here, authorized by a short-lived token the API signs.
 */
export const internal = new Hono()

export const CONNECTOR_TEST_PATH = '/internal/connectors/test'

internal.post(CONNECTOR_TEST_PATH, bodyLimit({ maxSize: 1024 }), async (c) => {
  if (!env.gatewayUrl || !env.mcpOauthIssuer) return c.json({ error: 'not_found' }, 404)
  const rateLimited = (retryAfterSec: number) => c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retryAfterSec) })
  // Every valid call comes from the API's one address, so only failures are counted per IP.
  const ip = clientIp(c)
  const failures = gatewayRateLimits.internalTestIp.peek(ip)
  if (!failures.allowed) return rateLimited(failures.retryAfterSec)
  const header = c.req.header('authorization') ?? ''
  const claims = header.startsWith('Bearer ')
    ? await verifyConnectorTestToken(header.slice(7), mcpJwks(env.apiUrl), {
        issuer: env.mcpOauthIssuer,
        audience: `${env.gatewayUrl}${CONNECTOR_TEST_PATH}`,
      })
    : null
  if (!claims) {
    const verdict = gatewayRateLimits.internalTestIp.check(ip)
    return verdict.allowed ? c.json({ error: 'unauthorized' }, 401) : rateLimited(verdict.retryAfterSec)
  }
  const orgVerdict = gatewayRateLimits.internalTestOrg.check(claims.org)
  if (!orgVerdict.allowed) return rateLimited(orgVerdict.retryAfterSec)
  const row = await orm.McpServer.where({ organizationId: claims.org, slug: claims.cid }).select(...CONNECTOR_FIELDS).first()
  if (!row || row.status === 'disabled') return c.json({ error: 'not_found' }, 404)
  const result = await testConnector(row, {
    token: (upstream) => brokeredToken(claims.org, claims.sub, upstream),
    connect: async (upstream) => (await connectUpstream(upstream, '', false)).client,
    record: async (tools, baseline) => {
      await recordToolCatalog(
        catalogStore,
        { organizationId: claims.org, mcpServerId: row.slug, proxyMode: 'cloud_gateway', tools: catalogTools(row.slug, tools) },
        { baseline },
      )
    },
  })
  return c.json(result)
})
