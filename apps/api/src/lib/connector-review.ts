import { isLoopbackAllowed } from '@checkrail-ai/credential-broker'
import { isConnectorRef, readStoredManifest, SKILL_PACKS_SERVER_ID } from '@checkrail-ai/manifest-schema'
import { presetOf } from '@checkrail-ai/mcp-governance'
import { toPolicyRule } from '@checkrail-ai/mcp-governance/policy-store'
import { z } from 'zod'
import { AuthoringError, actorAudit, type Actor } from '../catalog/authoring.js'
import { prisma } from '../db.js'
import { revokeLinkedAccounts } from './linked-accounts.js'
import { CHECKRAIL_MCP_SERVER_ID } from './mcp-oauth.js'
import type { McpServer, Prisma } from '../generated/client.js'
import { buildConnectorRiskReport, type ConnectorReportInput, type RiskReport } from '../review/risk-report.js'
import { env } from '../env.js'
import { curatedPin } from '../marketplace/catalog.js'

/**
 * Connector authoring and review, shared by the REST routes and the
 * CheckRail MCP Server. ADR-0014 (2026-10-21 amendment): a human with `security`
 * may enable a connector inline, which is a review decided at once; everyone else,
 * and every connector an Agent Client drafted, goes through the review queue.
 * Nothing here is reachable by an Agent Client except draft and submit.
 */

/** The Org endpoint's tool cap (ADR-0019), mirrored from the gateway for the risk report. */
export const ORG_TOOL_CAP = 100

const upstreamUrl = z
  .string()
  .url()
  .max(2048)
  .refine(
    (v) => v.startsWith('https://') || isLoopbackAllowed(),
    'connector URLs must be https',
  )

export const scopesField = z.array(z.string().trim().min(1).max(200)).max(50).optional()

export const connectorAuth = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({ type: z.literal('oauth'), scopes: scopesField }),
  z.object({ type: z.literal('static_headers') }),
  z.object({ type: z.literal('client_credentials'), scopes: scopesField }),
])

export const connectorDraftInput = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'slug: lowercase letters, digits and dashes'),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).optional(),
  url: upstreamUrl,
  transport: z.enum(['http', 'sse']).default('http'),
  auth: connectorAuth.default({ type: 'none' }),
})
export type ConnectorDraftInput = z.infer<typeof connectorDraftInput>
export { upstreamUrl }

/**
 * Slugs an inline remote server in an assigned, published Bundle uses: a connector
 * there would silently replace it. Same scope as the backfill; an old version
 * nobody is assigned serves nothing, so it blocks nothing.
 */
async function inlineBundleSlugs(organizationId: string): Promise<Set<string>> {
  const assigned = await prisma.syncAssignment.findMany({ where: { organizationId }, select: { bundleVersionId: true } })
  const versions = await prisma.bundleVersion.findMany({
    where: { organizationId, status: 'published', id: { in: [...new Set(assigned.map((a) => a.bundleVersionId))] } },
    select: { id: true, manifest: true },
  })
  return new Set(
    versions.flatMap((v) =>
      (readStoredManifest(v.manifest, `bundleVersion ${v.id}`).spec.mcpServers ?? []).flatMap((s) =>
        !isConnectorRef(s) && s.transport !== 'stdio' ? [s.id] : [],
      ),
    ),
  )
}

export async function createConnectorDraft(actor: Actor, input: ConnectorDraftInput): Promise<McpServer> {
  const { organizationId } = actor
  if (input.slug === CHECKRAIL_MCP_SERVER_ID || input.slug === SKILL_PACKS_SERVER_ID) {
    throw new AuthoringError('slug_reserved', 409, `"${input.slug}" is reserved for CheckRail; pick another slug`)
  }
  if (await prisma.mcpServer.findUnique({ where: { organizationId_slug: { organizationId, slug: input.slug } } })) {
    throw new AuthoringError('slug_taken', 409, `a connector "${input.slug}" already exists`)
  }
  if ((await inlineBundleSlugs(organizationId)).has(input.slug)) {
    throw new AuthoringError(
      'slug_in_bundle',
      409,
      `a published Bundle defines "${input.slug}" inline; pick another slug, or change that Bundle to reference this connector once it exists`,
    )
  }
  const connector = await prisma.mcpServer
    .create({
      data: {
        organizationId,
        slug: input.slug,
        name: input.name,
        description: input.description ?? null,
        url: input.url,
        transport: input.transport,
        authType: input.auth.type,
        scopes: input.auth.type === 'oauth' || input.auth.type === 'client_credentials' ? (input.auth.scopes ?? []) : [],
        createdByActorType: actor.agent ? 'agent' : 'member',
        createdByMemberId: actor.memberId,
        contributorMemberIds: [actor.memberId],
        createdByOauthClientId: actor.agent?.clientId ?? null,
      },
    })
    // Two creates racing past the check above: the unique index decides.
    .catch((e: unknown) => ((e as { code?: string }).code === 'P2002' ? null : Promise.reject(e)))
  if (!connector) throw new AuthoringError('slug_taken', 409, `a connector "${input.slug}" already exists`)
  await actorAudit(actor, {
    action: 'connector.create',
    targetType: 'mcp_server',
    targetId: connector.slug,
    metadata: { url: connector.url, transport: connector.transport, auth: connector.authType },
  })
  return connector
}

/** Everything the connector risk report reads, loaded fresh. */
export async function connectorReportInput(connector: McpServer, db: Prisma.TransactionClient = prisma): Promise<ConnectorReportInput> {
  const [app, catalog, access, rules] = await Promise.all([
    db.upstreamOAuthApp.findUnique({
      where: { organizationId_mcpServerId: { organizationId: connector.organizationId, mcpServerId: connector.slug } },
      select: { source: true, lockdownConfirmed: true, clientSecretCiphertext: true },
    }),
    db.mcpToolCatalogEntry.findMany({
      where: { organizationId: connector.organizationId, mcpServerId: connector.slug, retiredAt: null },
      select: { toolName: true, readOnlyHint: true, destructiveHint: true },
      orderBy: { toolName: 'asc' },
    }),
    db.mcpServerAccess.findMany({ where: { mcpServerId: connector.id } }),
    db.toolPolicyRule.findMany({ where: { organizationId: connector.organizationId, mcpServerId: connector.slug } }),
  ])
  const teamIds = access.filter((a) => a.targetType === 'team').map((a) => a.targetId)
  const teams = teamIds.length
    ? await db.team.findMany({ where: { id: { in: teamIds }, organizationId: connector.organizationId }, select: { name: true } })
    : []
  const signIn =
    connector.authType === 'oauth' && app
      ? { source: app.source }
      : connector.authType === 'client_credentials' && app?.clientSecretCiphertext
        ? { source: app.source }
        : connector.authType === 'static_headers' && connector.headersCiphertext
          ? { source: 'admin' }
          : null
  return {
    connector: {
      slug: connector.slug,
      url: connector.url,
      transport: connector.transport,
      authType: connector.authType,
      scopes: connector.scopes,
      ...(connector.authType === 'static_headers' ? { headerNames: connector.headerNames } : {}),
    },
    signIn,
    lockdownConfirmed: connector.authType === 'oauth' && app ? app.lockdownConfirmed : undefined,
    tools: catalog.length > 0 ? catalog.map((t) => ({ name: t.toolName, readOnlyHint: t.readOnlyHint, destructiveHint: t.destructiveHint })) : null,
    access: { allMembers: access.some((a) => a.targetType === 'all_members'), teams: teams.map((t) => t.name) },
    policy: { rules: rules.length, preset: presetOf(rules.map(toPolicyRule), connector.slug) },
    cap: ORG_TOOL_CAP,
    ...curatedPin(connector.url, env.connectorHostUrl),
  }
}

export async function connectorRiskReport(connector: McpServer, db: Prisma.TransactionClient = prisma): Promise<RiskReport> {
  return buildConnectorRiskReport(await connectorReportInput(connector, db))
}

async function loadForActor(actor: Actor, idOrSlug: string): Promise<McpServer> {
  const connector = await prisma.mcpServer.findFirst({
    where: { organizationId: actor.organizationId, OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
  })
  if (!connector) throw new AuthoringError('not_found', 404, 'connector not found')
  return connector
}

async function assertSignInReady(connector: McpServer): Promise<void> {
  if (connector.authType === 'none') return
  if (connector.authType === 'static_headers') {
    if (!connector.headersCiphertext) {
      throw new AuthoringError('needs_sign_in_setup', 409, 'set up the request headers this connector authenticates with first')
    }
    return
  }
  const app = await prisma.upstreamOAuthApp.findUnique({
    where: { organizationId_mcpServerId: { organizationId: connector.organizationId, mcpServerId: connector.slug } },
  })
  if (!app || (connector.authType === 'client_credentials' && !app.clientSecretCiphertext)) {
    throw new AuthoringError(
      'needs_sign_in_setup',
      409,
      connector.authType === 'client_credentials'
        ? 'set up the OAuth client credentials this connector authenticates with first'
        : 'set up the OAuth app this connector signs in with first',
    )
  }
}

/** Draft → in review, with a pending ReviewRequest. Editors and Agent Clients (ADR-0014: up to submit). */
/** The connector if it is a draft in this org with sign-in set up; throws otherwise. */
export async function submittableConnector(actor: Actor, idOrSlug: string): Promise<McpServer> {
  const connector = await loadForActor(actor, idOrSlug)
  if (connector.status !== 'draft') {
    throw new AuthoringError('invalid_state', 409, `connector is ${connector.status.replace('_', ' ')}`)
  }
  await assertSignInReady(connector)
  return connector
}

export async function submitConnectorForReview(actor: Actor, idOrSlug: string) {
  const connector = await submittableConnector(actor, idOrSlug)
  const report = await connectorRiskReport(connector)
  const reviewRequest = await prisma.$transaction(async (tx) => {
    const moved = await tx.mcpServer.updateMany({ where: { id: connector.id, status: 'draft' }, data: { status: 'in_review' } })
    if (moved.count !== 1) throw new AuthoringError('invalid_state', 409, 'connector changed while submitting')
    return tx.reviewRequest.create({
      data: {
        organizationId: actor.organizationId,
        artifactType: 'connector',
        mcpServerId: connector.id,
        submittedByMemberId: actor.memberId,
        riskReport: report as unknown as Prisma.InputJsonValue,
      },
    })
  })
  await actorAudit(actor, {
    action: 'review.submit',
    targetType: 'mcp_server',
    targetId: connector.slug,
    metadata: { reviewRequestId: reviewRequest.id },
  })
  return { connector: { ...connector, status: 'in_review' as const }, reviewRequest }
}

/**
 * Inline enable (ADR-0014 amendment): a human with `security` enables a draft
 * in the browser. It is a review decided at once, by the person who clicked,
 * with the risk report frozen; the audit row says `inline` and, when they also
 * created it, `selfApproved`. A connector an Agent Client drafted never takes
 * this path: it always goes to the queue, whoever its Member is.
 */
export async function enableConnectorInline(actor: Actor, idOrSlug: string) {
  if (actor.agent) throw new AuthoringError('forbidden', 400, 'an AI tool cannot enable a connector')
  const connector = await loadForActor(actor, idOrSlug)
  if (connector.status === 'enabled') throw new AuthoringError('invalid_state', 409, 'already enabled')
  if (connector.status === 'disabled') throw new AuthoringError('invalid_state', 409, 'a disabled connector is re-enabled, not enabled')
  if (connector.status === 'in_review') {
    throw new AuthoringError('in_review', 409, 'this connector is waiting in the review inbox; decide it there')
  }
  if (connector.createdByActorType === 'agent') {
    throw new AuthoringError(
      'review_required',
      409,
      'an AI tool drafted this connector, so it goes through the review inbox: submit it for review',
    )
  }
  await assertSignInReady(connector)
  const report = await connectorRiskReport(connector)
  const now = new Date()
  const selfApproved = connector.createdByMemberId === actor.memberId
  const reviewRequest = await prisma.$transaction(async (tx) => {
    const moved = await tx.mcpServer.updateMany({
      where: { id: connector.id, status: 'draft' },
      data: { status: 'enabled', enabledAt: now },
    })
    if (moved.count !== 1) throw new AuthoringError('invalid_state', 409, 'connector changed while enabling')
    return tx.reviewRequest.create({
      data: {
        organizationId: actor.organizationId,
        artifactType: 'connector',
        mcpServerId: connector.id,
        status: 'approved',
        submittedByMemberId: actor.memberId,
        decidedByMemberId: actor.memberId,
        decidedAt: now,
        riskReport: report as unknown as Prisma.InputJsonValue,
      },
    })
  })
  await actorAudit(actor, {
    action: 'review.approved',
    targetType: 'mcp_server',
    targetId: connector.slug,
    metadata: {
      reviewRequestId: reviewRequest.id,
      inline: true,
      ...(selfApproved ? { selfApproved: true } : {}),
      shown: { riskReportContentHash: report.contentHash, riskSeverity: report.severity },
    },
  })
  await actorAudit(actor, { action: 'connector.enable', targetType: 'mcp_server', targetId: connector.slug })
  return { connector: { ...connector, status: 'enabled' as const, enabledAt: now }, reviewRequest }
}

/** Whether any BundleVersion, whatever its status or transport, defines `slug` inline. */
async function slugInAnyBundle(organizationId: string, slug: string): Promise<boolean> {
  const versions = await prisma.bundleVersion.findMany({ where: { organizationId }, select: { id: true, manifest: true } })
  return versions.some((v) =>
    (readStoredManifest(v.manifest, `bundleVersion ${v.id}`).spec.mcpServers ?? []).some((s) => !isConnectorRef(s) && s.id === slug),
  )
}

/**
 * Delete a draft added by mistake. Everything keyed on its slug goes with it,
 * so a later connector under the same slug does not inherit a stranger's OAuth
 * app, test catalog and policy. Unless a Bundle defines a server under that
 * slug too (a stdio one may share it): then those rows are the Bundle's, and
 * only the draft goes. Enabled or disabled connectors are never deleted:
 * disable turns them off and their usage history keeps its slug.
 */
export async function deleteConnectorDraft(actor: Actor, idOrSlug: string) {
  if (actor.agent) throw new AuthoringError('forbidden', 400, 'an AI tool cannot delete a connector')
  const connector = await loadForActor(actor, idOrSlug)
  if (connector.status !== 'draft') {
    throw new AuthoringError('invalid_state', 409, `only a draft can be deleted; this connector is ${connector.status.replace('_', ' ')}`)
  }
  const bySlug = { organizationId: actor.organizationId, mcpServerId: connector.slug }
  const sharedWithBundle = await slugInAnyBundle(actor.organizationId, connector.slug)
  const app = sharedWithBundle ? null : await prisma.upstreamOAuthApp.findUnique({ where: { organizationId_mcpServerId: bySlug } })
  // Testers' tokens die at the provider too, each audited; the cascade below would only drop the rows.
  if (app) await revokeLinkedAccounts({ organizationId: actor.organizationId, appId: app.id }, 'app_removed', actor)
  await prisma.$transaction(async (tx) => {
    const gone = await tx.mcpServer.deleteMany({ where: { id: connector.id, status: 'draft' } })
    if (gone.count !== 1) throw new AuthoringError('invalid_state', 409, 'connector changed while deleting')
    if (!sharedWithBundle) {
      if (app) {
        await tx.upstreamLinkState.deleteMany({ where: { appId: app.id } })
        await tx.upstreamOAuthApp.delete({ where: { id: app.id } })
      }
      await tx.mcpToolCatalogEntry.deleteMany({ where: bySlug })
      await tx.mcpToolCatalogChange.deleteMany({ where: bySlug })
      await tx.toolPolicyRule.deleteMany({ where: bySlug })
    }
    // Only rejected reviews can point at a draft; the audit log keeps the decision.
    await tx.reviewRequest.deleteMany({ where: { organizationId: actor.organizationId, mcpServerId: connector.id } })
  })
  await actorAudit(actor, {
    action: 'connector.delete',
    targetType: 'mcp_server',
    targetId: connector.slug,
    metadata: { keptForBundle: sharedWithBundle, oauthAppRemoved: Boolean(app) },
  })
}

/** Whether a new url is a different server to trust, rather than a new path on the same one. */
export function movesOrigin(from: string, to: string): boolean {
  try {
    return new URL(from).origin !== new URL(to).origin
  } catch {
    return true
  }
}

/**
 * Point a reviewed connector at its new url (ADR-0022 §4, 2026-11-02 amendment):
 * a review decided at once by the human who clicked, with the report frozen, and
 * never an MCP tool. Slug, access, policy and catalog stay. A new origin is a new
 * server to trust, so nothing that server's predecessor issued goes with it:
 * Members' tokens are revoked and a self-registered OAuth app is removed before
 * the swap. Shared headers and client credentials do follow, which is why the
 * route asks for an admin. A same-origin move keeps linked accounts, unless it
 * also changes the OAuth scopes (2026-12-29 amendment: a vendor's new version, such
 * as Atlassian's /v2/mcp): tokens granted for the old scopes are then as useless as
 * on a new origin, so sign-in starts over the same way.
 */
export async function changeConnectorUrl(actor: Actor, idOrSlug: string, url: string, scopes?: string[]) {
  if (actor.agent) throw new AuthoringError('forbidden', 400, 'an AI tool cannot change a connector')
  const connector = await loadForActor(actor, idOrSlug)
  if (connector.status !== 'enabled' && connector.status !== 'disabled') {
    throw new AuthoringError('invalid_state', 409, `this connector is ${connector.status.replace('_', ' ')}; only a reviewed one changes its URL this way`)
  }
  if (connector.url === url) throw new AuthoringError('unchanged', 409, 'that is already this connector’s URL')
  if (scopes && connector.authType !== 'oauth') throw new AuthoringError('invalid_request', 400, 'only a connector members sign in to has scopes to change')
  const { organizationId } = actor
  const originMoved = movesOrigin(connector.url, url)
  const before = new Set(connector.scopes)
  const after = new Set(scopes ?? connector.scopes)
  const scopesChanged = before.size !== after.size || [...after].some((s) => !before.has(s))
  const nextScopes = scopesChanged ? [...after] : connector.scopes
  const signInMoved = originMoved || scopesChanged
  const app = await prisma.upstreamOAuthApp.findUnique({ where: { organizationId_mcpServerId: { organizationId, mcpServerId: connector.slug } } })
  // Provider calls, so outside the transaction, and before the swap so no token reaches the new url. A lost race below costs a relink, never a leak.
  const linkedAccountsRevoked = signInMoved && app ? await revokeLinkedAccounts({ organizationId, appId: app.id }, 'connector_moved', actor) : 0
  // An automatically registered app belongs to the old provider (a new version may sit behind another authorization server); an admin's own app may still apply.
  const oauthAppRemoved = signInMoved && (app?.source === 'dcr' || app?.source === 'cimd')
  const now = new Date()
  const { reviewRequest, report } = await prisma.$transaction(async (tx) => {
    const moved = await tx.mcpServer.updateMany({ where: { id: connector.id, url: connector.url, status: connector.status }, data: { url, scopes: nextScopes } })
    if (moved.count !== 1) throw new AuthoringError('invalid_state', 409, 'connector changed while changing its URL')
    if (app) {
      if (signInMoved) {
        // A link that began or finished during the revocation above was for the old server.
        await tx.upstreamLinkState.deleteMany({ where: { appId: app.id } })
        await tx.linkedAccount.deleteMany({ where: { appId: app.id } })
      }
      if (oauthAppRemoved) await tx.upstreamOAuthApp.delete({ where: { id: app.id } })
      // A cached org token was minted for the old url: never replay it to a new one.
      else await tx.upstreamOAuthApp.update({ where: { id: app.id }, data: { accessTokenCiphertext: null, accessTokenExpiresAt: null, ...(scopesChanged ? { scopes: nextScopes } : {}), ...(signInMoved ? { lockdownConfirmed: [] } : {}) } })
    }
    // Read inside the transaction, so the frozen record shows the sign-in the new url really has.
    const report = await connectorRiskReport({ ...connector, url, scopes: nextScopes }, tx)
    const reviewRequest = await tx.reviewRequest.create({
      data: {
        organizationId,
        artifactType: 'connector',
        mcpServerId: connector.id,
        status: 'approved',
        submittedByMemberId: actor.memberId,
        decidedByMemberId: actor.memberId,
        decidedAt: now,
        decisionNote: `URL changed from ${connector.url} to ${url}${scopesChanged ? `; scopes from ${connector.scopes.join(' ') || '(provider default)'} to ${nextScopes.join(' ') || '(provider default)'}` : ''}`,
        riskReport: report as unknown as Prisma.InputJsonValue,
      },
    })
    return { reviewRequest, report }
  })
  await actorAudit(actor, {
    action: 'review.approved',
    targetType: 'mcp_server',
    targetId: connector.slug,
    metadata: { reviewRequestId: reviewRequest.id, inline: true, shown: { riskReportContentHash: report.contentHash, riskSeverity: report.severity } },
  })
  await actorAudit(actor, {
    action: 'connector.url_change',
    targetType: 'mcp_server',
    targetId: connector.slug,
    metadata: { from: connector.url, to: url, originMoved, scopesChanged, linkedAccountsRevoked, oauthAppRemoved, reviewRequestId: reviewRequest.id },
  })
  return {
    connector: { ...connector, url, scopes: nextScopes },
    reviewRequest,
    linkedAccountsRevoked,
    oauthAppRemoved,
    // Devices proxy an inline server by its manifest's url: that stays until the Bundle is republished.
    inlineInBundle: (await inlineBundleSlugs(organizationId)).has(connector.slug),
  }
}

/**
 * Re-enable: a disabled connector comes back with no new review, because its
 * url, transport and auth stay what was last reviewed (ADR-0022), so what
 * is served is still what was reviewed. Grants and tool policy were kept;
 * linked accounts were revoked at disable, so Members link again.
 */
export async function reenableConnector(actor: Actor, idOrSlug: string) {
  if (actor.agent) throw new AuthoringError('forbidden', 400, 'an AI tool cannot enable a connector')
  const connector = await loadForActor(actor, idOrSlug)
  // enabledAt: only a connector that was once enabled (so reviewed) skips review.
  if (connector.status !== 'disabled' || !connector.enabledAt) {
    throw new AuthoringError('invalid_state', 409, 'only a disabled connector can be re-enabled')
  }
  const moved = await prisma.mcpServer.updateMany({ where: { id: connector.id, status: 'disabled' }, data: { status: 'enabled' } })
  if (moved.count !== 1) throw new AuthoringError('invalid_state', 409, 'connector changed while re-enabling')
  await actorAudit(actor, { action: 'connector.enable', targetType: 'mcp_server', targetId: connector.slug, metadata: { reenabled: true } })
  return { ...connector, status: 'enabled' as const }
}
