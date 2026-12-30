import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { connectorHeadersAad, open } from '@checkrail-ai/credential-broker'
import { isConnectorRef, readStoredManifest } from '@checkrail-ai/manifest-schema'
import { policyLabel } from '@checkrail-ai/mcp-governance'
import { toPolicyRule } from '@checkrail-ai/mcp-governance/policy-store'
import { memberActor, withAuthoring } from '../catalog/authoring.js'
import { connectorIcon } from '../marketplace/catalog.js'
import { prisma } from '../db.js'
import { env } from '../env.js'
import { audit } from '../lib/audit.js'
import {
  changeConnectorUrl,
  connectorAuth,
  connectorDraftInput,
  connectorRiskReport,
  createConnectorDraft,
  deleteConnectorDraft,
  enableConnectorInline,
  reenableConnector,
  submitConnectorForReview,
  scopesField,
  upstreamUrl,
} from '../lib/connector-review.js'
import { CONNECTOR_TEST_PATH, connectorTestToken } from '../lib/internal-token.js'
import { brokerEnabled, linkPageUrl, orgKey, revokeUnassignedLinkedAccounts, sealForOrg } from '../lib/linked-accounts.js'
import { decisionCount, loadToolChanges } from '../lib/tool-changes.js'
import { rateLimit, rateLimitByKey } from '../middleware/rate-limit.js'
import { hasRole, requireAnyProductRole, requireMember } from '../middleware/session.js'
import type { McpServer, McpServerAccess, UpstreamOAuthApp } from '../generated/client.js'

/**
 * Connectors (ADR-0022): org-level remote MCP servers, outside Bundles.
 * Editors draft; enabling, disabling and access grants are security or admin,
 * human UI only, never a CheckRail MCP Server tool (ADR-0014). Every change is audited.
 */
export const connectors = new Hono()

for (const path of ['/v1/connectors', '/v1/connectors/*']) {
  connectors.use(path, requireMember(), requireAnyProductRole('editor', 'security'))
}

function trustedOrigin(c: Context): boolean {
  return c.req.header('origin') === env.adminOrigin
}
const untrusted = (c: Context) => c.json({ error: 'forbidden', detail: 'trusted Origin header required' }, 403)

export function signInConfigured(
  row: Pick<McpServer, 'authType'> & Partial<Pick<McpServer, 'headersCiphertext'>>,
  app: Pick<UpstreamOAuthApp, 'clientSecretCiphertext'> | null,
): boolean {
  if (row.authType === 'oauth') return Boolean(app)
  if (row.authType === 'client_credentials') return Boolean(app?.clientSecretCiphertext)
  if (row.authType === 'static_headers') return Boolean(row.headersCiphertext)
  return true
}

/**
 * Whether a PATCH points stored credentials somewhere new: a url or
 * sign-in change on a connector holding header values or an app secret is
 * `admin_only`, whatever the current or next auth type (switching auth first,
 * then the url, then back must not get around it). `true` = a change with no
 * stored secret; `false` = nothing moves.
 */
export function movesCredentials(
  row: Pick<McpServer, 'url' | 'authType' | 'headersCiphertext'>,
  app: Pick<UpstreamOAuthApp, 'clientSecretCiphertext'> | null,
  patch: { url?: string; authType?: McpServer['authType'] },
): 'admin_only' | boolean {
  const moves = (patch.url !== undefined && patch.url !== row.url) || (patch.authType !== undefined && patch.authType !== row.authType)
  if (!moves) return false
  return row.headersCiphertext || app?.clientSecretCiphertext ? 'admin_only' : true
}

/** Lifecycle as the UI shows it: a connector whose sign-in/credentials are not set up yet returns `needs_sign_in_setup`. */
export function lifecycle(
  row: Pick<McpServer, 'status' | 'authType'> & Partial<Pick<McpServer, 'headersCiphertext'>>,
  app: Pick<UpstreamOAuthApp, 'clientSecretCiphertext'> | null,
) {
  if (row.status === 'draft' && row.authType !== 'none' && !signInConfigured(row, app)) return 'needs_sign_in_setup' as const
  return row.status
}

function view(row: McpServer & { access?: McpServerAccess[] }, app: Pick<UpstreamOAuthApp, 'source' | 'clientSecretCiphertext'> | null) {
  const configured = signInConfigured(row, app)
  const auth =
    row.authType === 'oauth'
      ? { type: 'oauth' as const, scopes: row.scopes }
      : row.authType === 'client_credentials'
        ? { type: 'client_credentials' as const, scopes: row.scopes }
        : row.authType === 'static_headers'
          ? { type: 'static_headers' as const, headerNames: row.headerNames }
          : { type: 'none' as const }
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    url: row.url,
    icon: connectorIcon(row, env.connectorHostUrl),
    transport: row.transport,
    auth,
    status: lifecycle(row, app),
    availability: 'remote' as const,
    signIn:
      row.authType === 'none'
        ? null
        : {
            configured,
            source: row.authType === 'static_headers' ? (configured ? 'admin' : null) : (app?.source ?? null),
          },
    createdBy: { actorType: row.createdByActorType, memberId: row.createdByMemberId, oauthClientId: row.createdByOauthClientId },
    enabledAt: row.enabledAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.access
      ? {
          access: {
            allMembers: row.access.some((a) => a.targetType === 'all_members'),
            teamIds: row.access.filter((a) => a.targetType === 'team').map((a) => a.targetId),
          },
        }
      : {}),
  }
}

/**
 * Laptop-only servers from published Bundles: shown read-only, so the catalog
 * can say "Runs on laptops — CheckRail Agent" (ADR-0019 scope, ADR-0003).
 */
async function deviceOnlyServers(organizationId: string, connectorSlugs: Set<string>) {
  const versions = await prisma.bundleVersion.findMany({
    where: { organizationId, status: 'published' },
    orderBy: { createdAt: 'desc' },
    include: { bundle: { select: { slug: true, displayName: true } } },
  })
  const rows = new Map<string, { slug: string; name: string; transport: string; reason: string; bundles: string[] }>()
  for (const v of versions) {
    for (const s of readStoredManifest(v.manifest, `bundleVersion ${v.id}`).spec.mcpServers ?? []) {
      if (isConnectorRef(s) || connectorSlugs.has(s.id)) continue
      const keychain =
        Object.values(s.env ?? {}).some((value) => value.startsWith('${KEYCHAIN:')) ||
        (s.auth?.type === 'static_headers' && Object.values(s.auth.headers).some((value) => value.startsWith('${KEYCHAIN:')))
      const reason = s.transport === 'stdio' ? 'runs_locally' : keychain ? 'laptop_credentials' : s.proxy === false ? 'direct' : null
      if (!reason) continue
      const row = rows.get(s.id) ?? { slug: s.id, name: s.displayName ?? s.id, transport: s.transport, reason, bundles: [] }
      if (!row.bundles.includes(v.bundle.slug)) row.bundles.push(v.bundle.slug)
      rows.set(s.id, row)
    }
  }
  return [...rows.values()].sort((a, b) => a.slug.localeCompare(b.slug))
}

connectors.get('/v1/connectors', async (c) => {
  const { organizationId, productRoles } = c.get('member')
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
  const [rows, apps, rules, linked, calls, devices, members, toolChanges] = await Promise.all([
    prisma.mcpServer.findMany({ where: { organizationId }, include: { access: true }, orderBy: { name: 'asc' } }),
    prisma.upstreamOAuthApp.findMany({
      where: { organizationId },
      select: { id: true, mcpServerId: true, source: true, clientSecretCiphertext: true },
    }),
    prisma.toolPolicyRule.findMany({ where: { organizationId } }).then((r) => r.map(toPolicyRule)),
    prisma.linkedAccount.groupBy({ by: ['appId'], where: { organizationId, revokedAt: null }, _count: { _all: true } }),
    prisma.invocationEvent.groupBy({ by: ['mcpServerId'], where: { organizationId, startedAt: { gte: weekAgo } }, _count: { _all: true } }),
    // Laptop-only servers: how many Devices called each this week.
    prisma.invocationEvent.groupBy({ by: ['mcpServerId', 'deviceId'], where: { organizationId, startedAt: { gte: weekAgo }, deviceId: { not: null } } }),
    prisma.member.count({ where: { organizationId, active: true } }),
    // Reviewing tool changes is the security role's job, as on the routes behind it.
    hasRole(productRoles, 'security') ? loadToolChanges(organizationId) : null,
  ])
  const appBy = new Map(apps.map((a) => [a.mcpServerId, a]))
  const callsBy = (slug: string) => calls.find((r) => r.mcpServerId === slug)?._count._all ?? 0
  // Lists show the rules as one phrase and the week's volume; details live on each connector.
  const stats = (slug: string) => ({
    policy: policyLabel(rules, slug),
    calls7d: callsBy(slug),
  })
  return c.json({
    members,
    connectors: rows.map((row) => {
      const app = appBy.get(row.slug) ?? null
      return {
        ...view(row, app),
        ...stats(row.slug),
        linkedAccounts: app ? (linked.find((l) => l.appId === app.id)?._count._all ?? 0) : 0,
        toolChanges: row.status === 'disabled' ? 0 : decisionCount(toolChanges?.get(row.slug) ?? []),
      }
    }),
    deviceOnly: (await deviceOnlyServers(organizationId, new Set(rows.map((r) => r.slug)))).map((d) => ({
      ...d,
      ...stats(d.slug),
      toolChanges: decisionCount(toolChanges?.get(d.slug) ?? []),
      devices: devices.filter((r) => r.mcpServerId === d.slug).length,
      availability: 'device_only' as const,
    })),
  })
})

connectors.post('/v1/connectors', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  const parsed = connectorDraftInput.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', detail: parsed.error.issues[0]?.message, issues: parsed.error.issues }, 400)
  const result = await withAuthoring(() => createConnectorDraft(memberActor(c.get('member')), parsed.data))
  if ('error' in result) return c.json(result.error, result.status)
  return c.json({ connector: view(result.value, null) }, 201)
})

async function loadConnector(organizationId: string, id: string) {
  return prisma.mcpServer.findFirst({ where: { organizationId, OR: [{ id }, { slug: id }] }, include: { access: true } })
}

connectors.get('/v1/connectors/:id', async (c) => {
  const { organizationId } = c.get('member')
  const row = await loadConnector(organizationId, c.req.param('id'))
  if (!row) return c.json({ error: 'not_found' }, 404)
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
  const [app, linkedAccounts, members, calls, enabled, ruleChange] = await Promise.all([
    prisma.upstreamOAuthApp.findUnique({ where: { organizationId_mcpServerId: { organizationId, mcpServerId: row.slug } } }),
    prisma.linkedAccount.count({ where: { organizationId, app: { mcpServerId: row.slug } } }),
    prisma.member.count({ where: { organizationId, active: true } }),
    prisma.invocationEvent.groupBy({ by: ['status'], where: { organizationId, mcpServerId: row.slug, startedAt: { gte: weekAgo } }, _count: { _all: true } }),
    // Who enabled it, for the header line: the latest enable in the audit log.
    prisma.auditLog.findFirst({
      where: { organizationId, action: 'connector.enable', targetId: row.slug },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, actorMemberId: true },
    }),
    prisma.toolPolicyRule.findFirst({
      where: { organizationId, mcpServerId: row.slug },
      orderBy: { updatedAt: 'desc' },
      select: { updatedAt: true, createdByMemberId: true },
    }),
  ])
  const ids = [enabled?.actorMemberId, ruleChange?.createdByMemberId].filter((x): x is string => Boolean(x))
  const people = ids.length
    ? await prisma.member.findMany({ where: { organizationId, id: { in: ids } }, select: { id: true, user: { select: { name: true, email: true } } } })
    : []
  const nameOf = (id: string | null | undefined) => {
    const u = people.find((p) => p.id === id)?.user
    return u ? u.name || u.email : null
  }
  return c.json({
    connector: {
      ...view(row, app),
      linkedAccounts,
      members,
      calls7d: calls.reduce((n, r) => n + r._count._all, 0),
      denied7d: calls.find((r) => r.status === 'denied')?._count._all ?? 0,
      enabledBy: enabled ? { at: enabled.createdAt, name: nameOf(enabled.actorMemberId) } : null,
      policyChanged: ruleChange ? { at: ruleChange.updatedAt, name: nameOf(ruleChange.createdByMemberId) } : null,
      signInDetail:
        row.authType === 'static_headers'
          ? row.headersCiphertext
            ? {
                kind: 'static_headers' as const,
                headerNames: row.headerNames,
                secretSetAt: row.headersSetAt ?? row.updatedAt,
                source: 'admin',
              }
            : null
          : app
            ? {
                clientId: app.clientId,
                tokenEndpoint: app.tokenEndpoint,
                scopes: app.scopes.length ? app.scopes : row.scopes,
                secretSetAt: app.clientSecretCiphertext ? app.updatedAt : null,
                source: app.source,
                lockdownConfirmed: app.lockdownConfirmed,
              }
            : null,
    },
  })
})

/** The risk report as it would be recorded now (Add connector step 6). Read-only. */
connectors.get('/v1/connectors/:id/risk-report', async (c) => {
  const { organizationId } = c.get('member')
  const row = await loadConnector(organizationId, c.req.param('id'))
  if (!row) return c.json({ error: 'not_found' }, 404)
  return c.json({ report: await connectorRiskReport(row) })
})

function mergeContributors(
  row: Pick<McpServer, 'createdByMemberId' | 'contributorMemberIds'>,
  memberId: string,
): string[] {
  return [
    ...new Set([
      ...(row.createdByMemberId ? [row.createdByMemberId] : []),
      ...row.contributorMemberIds,
      memberId,
    ]),
  ]
}

const patchBody = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    url: upstreamUrl.optional(),
    transport: z.enum(['http', 'sse']).optional(),
    auth: connectorAuth.optional(),
  })
  .strict()

connectors.patch('/v1/connectors/:id', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  const member = c.get('member')
  const row = await loadConnector(member.organizationId, c.req.param('id'))
  if (!row) return c.json({ error: 'not_found' }, 404)
  const parsed = patchBody.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', detail: parsed.error.issues[0]?.message }, 400)
  const { url, transport, auth: nextAuth, ...labels } = parsed.data
  // ADR-0022 §4: what was reviewed is what is served. Only a draft's definition is edited freely.
  if ((url !== undefined || transport !== undefined || nextAuth !== undefined) && row.status !== 'draft') {
    return c.json(
      {
        error: 'connector_frozen',
        detail: `the transport and sign-in of a ${row.status.replace('_', ' ')} connector cannot change, and once reviewed its url changes only through Change URL; create a new connector for anything else`,
      },
      400,
    )
  }
  const storedApp = await prisma.upstreamOAuthApp.findUnique({
    where: { organizationId_mcpServerId: { organizationId: member.organizationId, mcpServerId: row.slug } },
    select: { id: true, clientSecretCiphertext: true, accessTokenCiphertext: true },
  })
  const moving = movesCredentials(row, storedApp, { url, authType: nextAuth?.type })
  if (moving === 'admin_only' && !hasRole(member.productRoles, 'admin')) {
    return c.json(
      { error: 'forbidden', required: 'admin', detail: 'an admin changes the url or sign-in of a connector with stored credentials' },
      403,
    )
  }
  // A cached org token was minted for the old url and sign-in: never replay it to a new one.
  if (moving && storedApp?.accessTokenCiphertext) {
    await prisma.upstreamOAuthApp.update({ where: { id: storedApp.id }, data: { accessTokenCiphertext: null, accessTokenExpiresAt: null } })
  }
  const updated = await prisma.mcpServer.update({
    where: { id: row.id },
    data: {
      ...labels,
      ...(row.status === 'draft' ? { contributorMemberIds: mergeContributors(row, member.memberId) } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(transport !== undefined ? { transport } : {}),
      ...(nextAuth !== undefined
        ? {
            authType: nextAuth.type,
            scopes: nextAuth.type === 'oauth' || nextAuth.type === 'client_credentials' ? (nextAuth.scopes ?? []) : [],
            // Leaving shared headers drops their values: no orphaned secret on a connector that no longer sends it.
            ...(nextAuth.type !== 'static_headers' ? { headersCiphertext: null, headerNames: [], headersSetAt: null } : {}),
          }
        : {}),
    },
    include: { access: true },
  })
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: 'connector.update',
    targetType: 'mcp_server',
    targetId: row.slug,
    metadata: { fields: Object.keys(parsed.data) },
  })
  const app = await prisma.upstreamOAuthApp.findUnique({
    where: { organizationId_mcpServerId: { organizationId: member.organizationId, mcpServerId: row.slug } },
  })
  return c.json({ connector: view(updated, app) })
})

/** Drafts only, by whoever may edit them (editor or security); human UI only, like every connector write. */
connectors.delete('/v1/connectors/:id', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  const member = c.get('member')
  const row = await loadConnector(member.organizationId, c.req.param('id'))
  if (!row) return c.json({ error: 'not_found' }, 404)
  const app = await prisma.upstreamOAuthApp.findUnique({
    where: { organizationId_mcpServerId: { organizationId: member.organizationId, mcpServerId: row.slug } },
  })
  if ((app || row.headersCiphertext) && !hasRole(member.productRoles, 'admin')) {
    return c.json({ error: 'forbidden', required: 'admin', detail: 'an admin removes a connector with stored credentials' }, 403)
  }
  const result = await withAuthoring(() => deleteConnectorDraft(memberActor(member), row.id))
  if ('error' in result) return c.json(result.error, result.status)
  return c.body(null, 204)
})

/** Grant changes, team changes and disabling are all "a Member may lose a server": revoke their linked accounts (ADR-0020 §5). */
export function sweepLinkedAccounts(organizationId: string): void {
  void revokeUnassignedLinkedAccounts(organizationId).catch((error) =>
    console.error('[broker] linked-account sweep failed:', error instanceof Error ? error.message : error),
  )
}

function requireSecurity(c: Context): boolean {
  return hasRole(c.get('member').productRoles, 'security')
}

const accessBody = z.object({
  allMembers: z.boolean(),
  teamIds: z.array(z.string().min(1).max(100)).max(500),
})

connectors.put('/v1/connectors/:id/access', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  if (!requireSecurity(c)) return c.json({ error: 'forbidden', required: 'security' }, 403)
  const member = c.get('member')
  const row = await loadConnector(member.organizationId, c.req.param('id'))
  if (!row) return c.json({ error: 'not_found' }, 404)
  const parsed = accessBody.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', detail: parsed.error.issues[0]?.message }, 400)
  const teamIds = [...new Set(parsed.data.teamIds)]
  const teams = await prisma.team.count({ where: { organizationId: member.organizationId, id: { in: teamIds } } })
  if (teams !== teamIds.length) return c.json({ error: 'invalid_request', detail: 'unknown team' }, 400)
  const access = [
    ...(parsed.data.allMembers ? [{ targetType: 'all_members' as const, targetId: '' }] : []),
    ...teamIds.map((targetId) => ({ targetType: 'team' as const, targetId })),
  ]
  await prisma.$transaction([
    prisma.mcpServerAccess.deleteMany({ where: { mcpServerId: row.id } }),
    prisma.mcpServerAccess.createMany({ data: access.map((a) => ({ ...a, organizationId: member.organizationId, mcpServerId: row.id })) }),
  ])
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: 'connector.access.update',
    targetType: 'mcp_server',
    targetId: row.slug,
    metadata: { allMembers: parsed.data.allMembers, teamIds },
  })
  sweepLinkedAccounts(member.organizationId)
  const updated = await loadConnector(member.organizationId, row.id)
  return c.json({ connector: view(updated!, null).access })
})

/** Editors (and Agent Clients, through the CheckRail MCP Server) submit a draft to the review inbox. */
connectors.post('/v1/connectors/:id/submit', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  const member = c.get('member')
  const result = await withAuthoring(() => submitConnectorForReview(memberActor(member), c.req.param('id')))
  if ('error' in result) return c.json(result.error, result.status)
  return c.json({ connector: { id: result.value.connector.id, slug: result.value.connector.slug, status: 'in_review' }, reviewRequestId: result.value.reviewRequest.id }, 201)
})

/**
 * Inline enable: a human with `security` (or `admin`) enables a draft in one
 * sitting, which is a review decided at once (ADR-0014 amendment). Editors get
 * `submit` instead; AI-drafted connectors always go to the inbox.
 */
connectors.post('/v1/connectors/:id/enable', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  if (!requireSecurity(c)) return c.json({ error: 'forbidden', required: 'security', detail: 'submit it for review instead' }, 403)
  const member = c.get('member')
  const result = await withAuthoring(() => enableConnectorInline(memberActor(member), c.req.param('id')))
  if ('error' in result) return c.json(result.error, result.status)
  const row = await loadConnector(member.organizationId, result.value.connector.id)
  const app = await prisma.upstreamOAuthApp.findUnique({
    where: { organizationId_mcpServerId: { organizationId: member.organizationId, mcpServerId: row!.slug } },
  })
  // Testers who linked only to try the draft lose that link unless enabling granted them access.
  sweepLinkedAccounts(member.organizationId)
  return c.json({ connector: view(row!, app), reviewRequestId: result.value.reviewRequest.id })
})

/**
 * "Test with your account": the gateway runs initialize + tools/list as
 * the calling Member (their own linked account for `oauth`) and stores the
 * catalog: a silent baseline until the connector is enabled, change detection
 * after. Never tools/call; the response is tool names, descriptions and hints.
 */
connectors.post('/v1/connectors/:id/test', rateLimit({ windowMs: 60_000, max: 20 }), async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  const member = c.get('member')
  const orgLimit = rateLimitByKey({ windowMs: 60_000, max: 20, key: `connector-test:${member.organizationId}` })
  if (!orgLimit.allowed) {
    return c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(orgLimit.retryAfterSec) })
  }
  const row = await loadConnector(member.organizationId, c.req.param('id'))
  if (!row) return c.json({ error: 'not_found' }, 404)
  if (row.status === 'disabled') return c.json({ error: 'invalid_state', detail: 'a disabled connector cannot be tested' }, 409)
  if (!env.gatewayInternalUrl || !env.gatewayUrl) {
    return c.json({ error: 'gateway_not_configured', detail: 'set GATEWAY_URL so the API can reach the gateway' }, 503)
  }
  if (row.authType === 'static_headers') {
    if (!row.headersCiphertext) {
      return c.json({ error: 'needs_sign_in_setup', detail: 'set up the request headers this connector authenticates with first' }, 409)
    }
  } else if (row.authType === 'oauth' || row.authType === 'client_credentials') {
    const app = await prisma.upstreamOAuthApp.findUnique({
      where: { organizationId_mcpServerId: { organizationId: member.organizationId, mcpServerId: row.slug } },
    })
    if (!app || (row.authType === 'client_credentials' && !app.clientSecretCiphertext)) {
      return c.json(
        {
          error: 'needs_sign_in_setup',
          detail:
            row.authType === 'client_credentials'
              ? 'set up the OAuth client credentials this connector authenticates with first'
              : 'set up the OAuth app this connector signs in with first',
        },
        409,
      )
    }
  }
  const token = await connectorTestToken({ organizationId: member.organizationId, memberId: member.memberId, slug: row.slug })
  let result: { status: string; tools?: unknown[]; reason?: string; code?: string }
  try {
    const res = await fetch(`${env.gatewayInternalUrl}${CONNECTOR_TEST_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      // Past the gateway's connect + a slow tools/list page (20s each), so its own timeout message comes back.
      signal: AbortSignal.timeout(60_000),
    })
    // 503, not 502: Cloudflare and some proxies replace a 502/504 body with their own page, dropping CORS and this detail.
    if (!res.ok) return c.json({ error: 'gateway_error', detail: `the gateway answered HTTP ${res.status}` }, 503)
    result = (await res.json()) as typeof result
  } catch (error) {
    console.warn('[connectors] gateway test call failed:', error instanceof Error ? error.message : error)
    return c.json({ error: 'gateway_unreachable', detail: 'could not reach the gateway — is it running?' }, 503)
  }
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: 'connector.test',
    targetType: 'mcp_server',
    targetId: row.slug,
    // Tool count only (ADR-0015): never names, descriptions or anything the upstream said.
    metadata: { status: result.status, toolCount: result.tools?.length ?? 0, ...(result.code ? { code: result.code } : {}) },
  })
  if (result.status === 'not_linked') {
    return c.json({ ...result, linkUrl: linkPageUrl(row.slug) })
  }
  return c.json(result)
})

/**
 * "Change URL" (ADR-0022 §4): security decides it as a review, at once. An admin
 * too when stored headers or a client secret would go to the new url.
 */
connectors.post('/v1/connectors/:id/url', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  if (!requireSecurity(c)) return c.json({ error: 'forbidden', required: 'security' }, 403)
  const member = c.get('member')
  const row = await loadConnector(member.organizationId, c.req.param('id'))
  if (!row) return c.json({ error: 'not_found' }, 404)
  const parsed = z.object({ url: upstreamUrl, scopes: scopesField }).strict().safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', detail: parsed.error.issues[0]?.message }, 400)
  const stored = await prisma.upstreamOAuthApp.findUnique({
    where: { organizationId_mcpServerId: { organizationId: member.organizationId, mcpServerId: row.slug } },
    select: { clientSecretCiphertext: true },
  })
  if (movesCredentials(row, stored, { url: parsed.data.url }) === 'admin_only' && !hasRole(member.productRoles, 'admin')) {
    return c.json({ error: 'forbidden', required: 'admin', detail: 'an admin changes the url of a connector with stored credentials' }, 403)
  }
  const result = await withAuthoring(() => changeConnectorUrl(memberActor(member), row.id, parsed.data.url, parsed.data.scopes))
  if ('error' in result) return c.json(result.error, result.status)
  const { linkedAccountsRevoked, oauthAppRemoved, inlineInBundle, reviewRequest } = result.value
  const updated = await loadConnector(member.organizationId, row.id)
  const app = await prisma.upstreamOAuthApp.findUnique({
    where: { organizationId_mcpServerId: { organizationId: member.organizationId, mcpServerId: row.slug } },
  })
  return c.json({ connector: view(updated!, app), reviewRequestId: reviewRequest.id, linkedAccountsRevoked, oauthAppRemoved, inlineInBundle })
})

/** Off for the Org endpoint at once, and for Devices at their next sync; linked accounts nobody can use any more are revoked. */
connectors.post('/v1/connectors/:id/disable', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  if (!requireSecurity(c)) return c.json({ error: 'forbidden', required: 'security' }, 403)
  const member = c.get('member')
  const row = await loadConnector(member.organizationId, c.req.param('id'))
  if (!row) return c.json({ error: 'not_found' }, 404)
  // Enabled only: a disabled connector re-enables without review, so a draft must never get here.
  if (row.status !== 'enabled') return c.json({ error: 'invalid_state', detail: `connector is ${row.status.replace('_', ' ')}` }, 409)
  const updated = await prisma.mcpServer.update({ where: { id: row.id }, data: { status: 'disabled' }, include: { access: true } })
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: 'connector.disable',
    targetType: 'mcp_server',
    targetId: row.slug,
  })
  sweepLinkedAccounts(member.organizationId)
  return c.json({ connector: view(updated, null) })
})

/** Back on for the Org endpoint at once, and for Devices at their next sync, with the same grants and policy. */
connectors.post('/v1/connectors/:id/reenable', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  if (!requireSecurity(c)) return c.json({ error: 'forbidden', required: 'security' }, 403)
  const member = c.get('member')
  const result = await withAuthoring(() => reenableConnector(memberActor(member), c.req.param('id')))
  if ('error' in result) return c.json(result.error, result.status)
  const row = await loadConnector(member.organizationId, result.value.id)
  const app = await prisma.upstreamOAuthApp.findUnique({
    where: { organizationId_mcpServerId: { organizationId: member.organizationId, mcpServerId: row!.slug } },
  })
  return c.json({ connector: view(row!, app) })
})

// The gateway sets these itself; a stored value would override the MCP transport.
const RESERVED_HEADERS = new Set(['host', 'content-type', 'content-length', 'accept', 'connection', 'transfer-encoding', 'mcp-session-id', 'mcp-protocol-version'])
const headerNameSchema = z
  .string()
  .trim()
  .regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,100}$/, 'header names must be valid HTTP header tokens (e.g. Authorization, X-API-Key)')
  .refine((n) => !RESERVED_HEADERS.has(n.toLowerCase()), 'Host, Content-Type, Accept and Mcp-* headers are set by the gateway and cannot be stored')
const headerValueSchema = z
  .string()
  .min(1, 'header values must not be empty')
  .max(4096)
  .refine((v) => !/[\r\n]/.test(v), 'header values must not contain newlines')
const headersBody = z
  .object({
    headers: z.record(headerNameSchema, headerValueSchema).optional(),
    remove: z.array(headerNameSchema).max(20).optional(),
  })
  .strict()
  .refine((b) => Object.keys(b.headers ?? {}).length + (b.remove?.length ?? 0) > 0, 'set or remove at least one header')

/** Stored headers after setting and removing some; names match case-insensitively, as HTTP header names do. */
export function mergeHeaders(existing: Record<string, string>, set: Record<string, string> = {}, remove: string[] = []) {
  const out = new Map(Object.entries(existing).map(([n, v]) => [n.toLowerCase(), [n, v] as const]))
  for (const n of remove) out.delete(n.toLowerCase())
  // Later entries win, so `{ 'X-Key': a, 'x-key': b }` stores one header.
  for (const [n, v] of Object.entries(set)) out.set(n.toLowerCase(), [n, v])
  return Object.fromEntries(out.values())
}

/**
 * Org-shared request headers (ADR-0020): an admin adds, replaces or
 * removes the header(s) the gateway injects at egress (e.g. `Authorization:
 * Bearer …`, `X-API-Key: …`), one at a time; removing the last one clears the
 * credential. Values are sealed under the org data key; only header names and
 * timestamps are ever returned or audited.
 */
connectors.patch('/v1/connectors/:id/headers', async (c) => {
  if (!brokerEnabled()) return c.json({ error: 'broker_disabled', detail: 'CHECKRAIL_CREDENTIAL_KEK is not set on this deployment' }, 503)
  if (!trustedOrigin(c)) return untrusted(c)
  const member = c.get('member')
  if (!hasRole(member.productRoles, 'admin')) return c.json({ error: 'forbidden', required: 'admin' }, 403)
  const row = await loadConnector(member.organizationId, c.req.param('id'))
  if (!row) return c.json({ error: 'not_found' }, 404)
  if (row.authType !== 'static_headers') {
    return c.json({ error: 'invalid_state', detail: 'this connector does not use request headers' }, 409)
  }
  const parsed = headersBody.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', detail: parsed.error.issues[0]?.message }, 400)
  const aad = connectorHeadersAad({ organizationId: member.organizationId, mcpServerId: row.slug })
  const existing: Record<string, string> = row.headersCiphertext
    ? JSON.parse(open(await orgKey(member.organizationId), row.headersCiphertext, aad).toString('utf8'))
    : {}
  const headers = mergeHeaders(existing, parsed.data.headers, parsed.data.remove)
  const headerNames = Object.keys(headers).sort()
  // ADR-0022: a reviewed connector's definition is frozen. Values rotate; which headers it sends does not.
  const sameNames = (a: string[], b: string[]) => a.map((n) => n.toLowerCase()).sort().join() === b.map((n) => n.toLowerCase()).sort().join()
  if (row.status !== 'draft' && !sameNames(headerNames, row.headerNames)) {
    return c.json({ error: 'connector_frozen', detail: 'a reviewed connector keeps its header names; replace a value instead, or create a new connector' }, 409)
  }
  if (headerNames.length > 20) return c.json({ error: 'invalid_request', detail: 'a connector takes at most 20 request headers' }, 400)
  const now = new Date()
  await prisma.mcpServer.update({
    where: { id: row.id },
    data: {
      ...(row.status === 'draft' ? { contributorMemberIds: mergeContributors(row, member.memberId) } : {}),
      ...(headerNames.length
        ? { headersCiphertext: await sealForOrg(member.organizationId, JSON.stringify(headers), aad), headerNames, headersSetAt: now }
        : { headersCiphertext: null, headerNames: [], headersSetAt: null }),
    },
  })
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: headerNames.length ? 'connector.headers.save' : 'connector.headers.delete',
    targetType: 'mcp_server',
    targetId: row.slug,
    // Header names only — never values (ADR-0020).
    metadata: { headerNames },
  })
  return c.json({ ok: true, serverId: row.slug, headerNames, headersSetAt: headerNames.length ? now : null })
})

connectors.delete('/v1/connectors/:id/headers', async (c) => {
  if (!trustedOrigin(c)) return untrusted(c)
  const member = c.get('member')
  if (!hasRole(member.productRoles, 'admin')) return c.json({ error: 'forbidden', required: 'admin' }, 403)
  const row = await loadConnector(member.organizationId, c.req.param('id'))
  if (!row) return c.json({ error: 'not_found' }, 404)
  if (row.status !== 'draft') {
    return c.json({ error: 'connector_frozen', detail: 'a reviewed connector keeps its headers; replace a value instead, or disable the connector' }, 409)
  }
  await prisma.mcpServer.update({
    where: { id: row.id },
    data: {
      contributorMemberIds: mergeContributors(row, member.memberId),
      headersCiphertext: null,
      headerNames: [],
      headersSetAt: null,
    },
  })
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: 'connector.headers.delete',
    targetType: 'mcp_server',
    targetId: row.slug,
  })
  return c.json({ ok: true })
})
