import { createMcpHandler } from '@modelcontextprotocol/server'
import { apiKeyStore, policyStore } from '@checkrail-ai/database/governance'
import { calledToolName } from '@checkrail-ai/mcp-governance'
import { API_KEY_CLIENT_ID, authenticateMemberApiKey, isMemberApiKey } from '@checkrail-ai/mcp-governance/api-key'
import { loadToolPolicy } from '@checkrail-ai/mcp-governance/policy-store'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { decodeJwt } from 'jose'
import { prisma } from '../db.js'
import { env } from '../env.js'
import { assertSyncAllowed, CommercialError } from '../lib/commercial.js'
import {
  buildProtectedResourceMetadata,
  CONTROL_PLANE_MCP_PATH,
  CONTROL_PLANE_SCOPES,
  resolveMcpResource,
  verifyMcpAccessToken,
} from '../lib/mcp-oauth.js'
import { getMcpSigningKey } from '../lib/mcp-signing.js'
import { createCheckRailMcpFactory, CHECKRAIL_MCP_SERVER_ID, type McpPrincipal } from '../mcp/server.js'
import { clientIp, rateLimitByKey, rateLimitFullFor } from '../middleware/rate-limit.js'
import { loadProductRoles } from '../middleware/session.js'

/** CheckRail MCP Server (ADR-0014): the admin plane for Agent Clients. */
export const checkrailMcp = new Hono()

const resource = `${env.betterAuthUrl}${CONTROL_PLANE_MCP_PATH}`
const metadataUrl = `${env.betterAuthUrl}/.well-known/oauth-protected-resource${CONTROL_PLANE_MCP_PATH}`

function callerFromPrincipal(principal: McpPrincipal) {
  return {
    clientId: principal.clientId,
    clientTarget: principal.clientTarget ?? null,
    redirectUri: principal.redirectUri ?? null,
  }
}

const handler = createMcpHandler(
  createCheckRailMcpFactory({
    loadPolicy: (principal) =>
      loadToolPolicy(policyStore, {
        organizationId: principal.organizationId,
        memberId: principal.memberId,
        caller: callerFromPrincipal(principal),
      }),
    onToolCall: (principal, call) => {
      // Recorded here, once: the gateway does not record the calls it forwards from the Org endpoint (ADR-0023).
      void prisma.invocationEvent
        .create({
          data: {
            organizationId: principal.organizationId,
            memberId: principal.memberId,
            deviceId: null,
            mcpServerId: CHECKRAIL_MCP_SERVER_ID,
            toolName: call.toolName,
            startedAt: call.startedAt,
            durationMs: call.durationMs,
            status: call.status,
            errorClass: call.errorClass ?? null,
            protocolEra: call.protocolEra,
            protocolVersion: call.protocolVersion,
            route: principal.viaOrgEndpoint ? 'hosted' : 'api',
            oauthClientId: principal.clientId,
            grantId: principal.apiKeyId ? null : principal.grantId,
            apiKeyId: principal.apiKeyId ?? null,
          },
        })
        .catch((error) => console.error('[checkrail-mcp] invocation event failed:', error))
    },
  }),
  {
    legacy: 'stateless',
    responseMode: 'json',
    onerror: (error) => console.warn('[checkrail-mcp] handler error:', error),
  },
)

function unauthorized(error?: string) {
  const params = [`resource_metadata="${metadataUrl}"`]
  if (error) params.push(`error="${error}"`)
  return new Response(JSON.stringify({ error: error ?? 'unauthorized' }), {
    status: 401,
    headers: {
      'content-type': 'application/json',
      'www-authenticate': `Bearer ${params.join(', ')}`,
    },
  })
}

/**
 * ADR-0023: the gateway forwards the Org endpoint's own token, whose audience
 * is that org's aggregated endpoint or its `checkrail` route. Anything else
 * (another server's route, a loopback resource) is not accepted here.
 */
export function orgEndpointAudience(token: string): string | null {
  if (!env.gatewayUrl) return null
  let aud: unknown
  try {
    aud = decodeJwt(token).aud
  } catch {
    return null
  }
  if (typeof aud !== 'string') return null
  const parsed = resolveMcpResource(aud, env.betterAuthUrl, env.gatewayUrl)
  if (parsed?.kind !== 'gateway' || (parsed.serverId !== null && parsed.serverId !== CHECKRAIL_MCP_SERVER_ID)) return null
  return aud
}

/**
 * Verify the bearer token, then re-check the live grant and member on every
 * request so revoking in /v1/mcp-client-grants (or deactivating the member)
 * stops the agent immediately — not at token expiry.
 */
export async function authenticateAgent(authorization: string | undefined): Promise<McpPrincipal | null> {
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]
  if (!token) return null
  const principal = isMemberApiKey(token)
    ? await authenticateApiKeyAgent(token)
    : await authenticateOAuthAgent(token)
  if (!principal) return null
  try {
    await assertSyncAllowed(prisma, principal.organizationId)
  } catch (err) {
    if (err instanceof CommercialError) return null
    throw err
  }
  return principal
}

/**
 * The same check for SkillPack files (ADR-0032), which only the aggregated Org endpoint serves: a token
 * for `/v1/mcp` or for one server's route is refused. Member API keys work on the aggregated endpoint.
 */
export async function authenticateOrgEndpointMember(authorization: string | undefined): Promise<McpPrincipal | null> {
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]
  if (!token) return null
  if (!isMemberApiKey(token)) {
    const audience = orgEndpointAudience(token)
    const parsed = audience && resolveMcpResource(audience, env.betterAuthUrl, env.gatewayUrl)
    if (!parsed || parsed.kind !== 'gateway' || parsed.serverId !== null) return null
  }
  return authenticateAgent(authorization)
}

async function authenticateOAuthAgent(token: string): Promise<McpPrincipal | null> {
  const orgAudience = orgEndpointAudience(token)
  const claims = await verifyMcpAccessToken(token, await getMcpSigningKey(), {
    issuer: env.mcpOauthIssuer,
    audience: orgAudience ?? resource,
    deviceBound: false,
  }).catch(() => null)
  if (!claims) return null

  const grant = await prisma.mcpClientGrant.findUnique({
    where: { id: claims.gid },
    include: { member: true, organization: { select: { slug: true } } },
  })
  if (
    !grant ||
    grant.kind !== (orgAudience ? 'gateway' : 'control_plane') ||
    grant.revokedAt ||
    grant.expiresAt <= new Date() ||
    grant.memberId !== claims.sub ||
    grant.organizationId !== claims.org ||
    grant.oauthClientId !== claims.azp ||
    !grant.member.active
  ) {
    return null
  }
  if (orgAudience) {
    const parsed = resolveMcpResource(orgAudience, env.betterAuthUrl, env.gatewayUrl)
    if (grant.resource !== orgAudience || parsed?.kind !== 'gateway' || parsed.orgSlug !== grant.organization.slug) return null
  }
  return {
    organizationId: grant.organizationId,
    memberId: grant.memberId,
    productRoles: await loadProductRoles(grant.member),
    // Org endpoint grants carry only `mcp`: the live role is the only cap (ADR-0023).
    // Otherwise the token scope, capped by what the grant still holds.
    scopes: orgAudience
      ? [...CONTROL_PLANE_SCOPES]
      : claims.scope.split(' ').filter((s) => grant.scope.split(' ').includes(s)),
    clientId: grant.oauthClientId,
    grantId: grant.id,
    clientTarget: grant.clientTarget ?? null,
    redirectUri: grant.redirectUri ?? null,
    viaOrgEndpoint: orgAudience !== null,
  }
}

/**
 * ADR-0025: a Member API key reaches the same tools an Org endpoint grant does,
 * capped by the Member's live product role. The key stands in for the grant:
 * confirm tokens bind to it, and audit records `apiKeyId` instead of an OAuth client.
 */
async function authenticateApiKeyAgent(token: string): Promise<McpPrincipal | null> {
  const key = await authenticateMemberApiKey(apiKeyStore, token)
  if (!key) return null
  const member = await prisma.member.findUnique({ where: { id: key.memberId } })
  if (!member) return null
  return {
    organizationId: key.organizationId,
    memberId: key.memberId,
    productRoles: await loadProductRoles(member),
    scopes: [...CONTROL_PLANE_SCOPES],
    clientId: API_KEY_CLIENT_ID,
    grantId: key.apiKeyId,
    clientTarget: null,
    redirectUri: null,
    apiKeyId: key.apiKeyId,
    viaOrgEndpoint: true,
  }
}

// RFC 9728 path-inserted form, plus the root form some clients probe first.
for (const path of [`/.well-known/oauth-protected-resource${CONTROL_PLANE_MCP_PATH}`, '/.well-known/oauth-protected-resource']) {
  checkrailMcp.get(path, (c) => c.json(buildProtectedResourceMetadata(resource, env.mcpOauthIssuer)))
}

// The SDK buffers whole bodies; manifests are capped at 128KB, so 256KB covers any real call.
// The gateway's Org endpoint calls this for every Member from one address (ADR-0023), so a valid
// caller is limited per Member; only failed auth is counted per IP.
export const MCP_MEMBER_RPM = 300
export const MCP_FAILED_AUTH_IP_RPM = 60

checkrailMcp.all(
  CONTROL_PLANE_MCP_PATH,
  bodyLimit({ maxSize: 256 * 1024 }),
  async (c) => {
  const rateLimited = (retryAfterSec: number) => c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(retryAfterSec) })
  // An address whose failed-auth bucket is full is refused before any token work, so a flood of
  // forged tokens costs no verification. The gateway's address only fills it with tokens the gateway
  // itself accepted, so valid Members behind it are not refused.
  const failedKey = `checkrail-mcp:unauth-ip:${clientIp(c) ?? 'unknown'}`
  const fullFor = rateLimitFullFor(failedKey, MCP_FAILED_AUTH_IP_RPM)
  if (fullFor) return rateLimited(fullFor)
  const authorization = c.req.header('authorization')
  const principal = await authenticateAgent(authorization)
  const verdict = principal
    ? rateLimitByKey({ windowMs: 60_000, max: MCP_MEMBER_RPM, key: `checkrail-mcp:member:${principal.memberId}` })
    : rateLimitByKey({ windowMs: 60_000, max: MCP_FAILED_AUTH_IP_RPM, key: failedKey })
  if (!verdict.allowed) return rateLimited(verdict.retryAfterSec)
  if (!principal) return unauthorized(authorization ? 'invalid_token' : undefined)

  const raw = c.req.raw
  const text = raw.method === 'POST' ? await raw.text() : ''
  let parsedBody: unknown
  try {
    parsedBody = text ? JSON.parse(text) : undefined
  } catch {
    parsedBody = undefined
  }
  const request = new Request(raw.url, { method: raw.method, headers: raw.headers, body: text || undefined })
  const calledTool = calledToolName(parsedBody)

  return handler.fetch(request, {
    ...(parsedBody === undefined ? {} : { parsedBody }),
    authInfo: {
      token: authorization!.replace(/^Bearer\s+/i, ''),
      clientId: principal.clientId,
      scopes: principal.scopes,
      resource: new URL(resource),
      extra: { principal, calledTool },
    },
  })
})
