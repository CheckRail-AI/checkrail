import {
  connectorServer,
  entryId,
  isConnectorRef,
  readStoredManifest,
  type ConnectorDefinition,
  type ConnectorStatus,
  type McpServer as ManifestServer,
} from '@checkrail-ai/manifest-schema'
import { prisma } from '../db.js'
import type { McpServer, Prisma } from '../generated/client.js'

/** Connectors (ADR-0022): org-level remote MCP servers outside the manifest. */

export function connectorDefinition(row: Pick<McpServer, 'slug' | 'name' | 'transport' | 'url' | 'authType' | 'scopes'>): ConnectorDefinition {
  const scopes = row.scopes.length > 0 ? { scopes: row.scopes } : {}
  const auth: ConnectorDefinition['auth'] =
    row.authType === 'oauth'
      ? { type: 'oauth', ...scopes }
      : row.authType === 'client_credentials'
        ? { type: 'client_credentials', ...scopes }
        : row.authType === 'static_headers'
          ? { type: 'static_headers' }
          : { type: 'none' }
  return {
    slug: row.slug,
    name: row.name,
    transport: row.transport,
    url: row.url,
    auth,
  }
}

/** The definition a manifest renders for a connector: remote, proxied, never device-only. */
export function connectorAsManifestServer(row: Parameters<typeof connectorDefinition>[0]): ManifestServer {
  return connectorServer(connectorDefinition(row))
}

/**
 * What `connectorRef` resolves to at sync time: enabled connectors by slug, and
 * the slugs of disabled ones, which switch off same-slug inline servers too.
 */
export async function connectorsForSync(
  organizationId: string,
): Promise<{ enabled: Map<string, ConnectorDefinition>; disabled: Set<string> }> {
  const rows = await prisma.mcpServer.findMany({ where: { organizationId, status: { in: ['enabled', 'disabled'] } } })
  return {
    enabled: new Map(rows.filter((r) => r.status === 'enabled').map((r) => [r.slug, connectorDefinition(r)])),
    disabled: new Set(rows.filter((r) => r.status === 'disabled').map((r) => r.slug)),
  }
}

/** For validateBundle: a connector's status by slug, or null when the org has none. */
export function makeConnectorResolver(organizationId: string): (slug: string) => Promise<ConnectorStatus | null> {
  let cache: Map<string, ConnectorStatus> | null = null
  return async (slug) => {
    cache ??= new Map(
      (await prisma.mcpServer.findMany({ where: { organizationId }, select: { slug: true, status: true } })).map((r) => [r.slug, r.status]),
    )
    return cache.get(slug) ?? null
  }
}

/** Enabled connectors granted to the Member directly (a Team of theirs, or every Member). */
export async function grantedConnectors(organizationId: string, teamIds: string[]): Promise<McpServer[]> {
  return prisma.mcpServer.findMany({
    where: {
      organizationId,
      status: 'enabled',
      access: {
        some: {
          OR: [{ targetType: 'all_members' }, ...(teamIds.length > 0 ? [{ targetType: 'team' as const, targetId: { in: teamIds } }] : [])],
        },
      },
    },
    orderBy: { slug: 'asc' },
  })
}

/**
 * Union of the Member's Bundle-assigned servers and their directly granted
 * connectors, one entry per slug (ADR-0022 §2). A connector's definition wins
 * over an inline server with the same slug.
 */
export function unionServers(bundleServers: ManifestServer[], granted: McpServer[]): ManifestServer[] {
  const connectors = new Map(granted.map((g) => [g.slug, connectorAsManifestServer(g)]))
  const out: ManifestServer[] = []
  const seen = new Set<string>()
  for (const server of bundleServers) {
    if (seen.has(server.id)) continue
    seen.add(server.id)
    out.push(connectors.get(server.id) ?? server)
  }
  for (const [slug, server] of connectors) {
    if (!seen.has(slug)) out.push(server)
  }
  return out
}

/** Remote servers only: what a hosted Agent Client could ever reach (ADR-0019 §3). */
function isRemoteCandidate(server: ManifestServer): boolean {
  if ((server.transport ?? 'stdio') === 'stdio' || server.proxy === false) return false
  if (server.auth?.type === 'static_headers') return false
  return !Object.values(server.env ?? {}).some((v) => v.startsWith('${KEYCHAIN:'))
}

/**
 * One-time backfill (ADR-0022 §6): every remote server in a published, assigned
 * BundleVersion becomes an enabled connector (actor `system`) whose grants
 * mirror today's assignments, so no Member gains or loses a tool. Manifests are
 * untouched. Slugs that already exist are left alone, so a re-run adds nothing.
 */
export async function backfillConnectors(
  organizationId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<{ created: string[] }> {
  const assignments = await db.syncAssignment.findMany({
    where: { organizationId, targetType: { in: ['team', 'all_members'] } },
  })
  const versions = await db.bundleVersion.findMany({
    where: { organizationId, status: 'published', id: { in: [...new Set(assignments.map((a) => a.bundleVersionId))] } },
    orderBy: { createdAt: 'desc' },
  })
  // Newest published version wins a slug defined differently in two Bundles.
  const bySlug = new Map<string, { server: ManifestServer; versionIds: Set<string> }>()
  for (const v of versions) {
    for (const entry of readStoredManifest(v.manifest, `bundleVersion ${v.id}`).spec.mcpServers ?? []) {
      if (isConnectorRef(entry) || !isRemoteCandidate(entry)) continue
      const found = bySlug.get(entryId(entry)) ?? { server: entry, versionIds: new Set<string>() }
      found.versionIds.add(v.id)
      bySlug.set(entryId(entry), found)
    }
  }
  const existing = new Set(
    (await db.mcpServer.findMany({ where: { organizationId }, select: { slug: true } })).map((r) => r.slug),
  )
  const created: string[] = []
  for (const [slug, { server, versionIds }] of bySlug) {
    if (existing.has(slug)) continue
    const grants = new Map<string, { organizationId: string; targetType: 'team' | 'all_members'; targetId: string }>()
    for (const a of assignments) {
      if (!versionIds.has(a.bundleVersionId) || a.targetType === 'manual_cohort') continue
      const targetId = a.targetType === 'all_members' ? '' : (a.targetId ?? '')
      grants.set(`${a.targetType}:${targetId}`, { organizationId, targetType: a.targetType, targetId })
    }
    const access = [...grants.values()]
    await db.mcpServer.create({
      data: {
        organizationId,
        slug,
        name: server.displayName ?? slug,
        url: server.url!,
        transport: server.transport === 'sse' ? 'sse' : 'http',
        authType: server.auth?.type === 'oauth' ? 'oauth' : 'none',
        scopes: server.auth?.type === 'oauth' ? (server.auth.scopes ?? []) : [],
        status: 'enabled',
        enabledAt: new Date(),
        createdByActorType: 'system',
        access: { create: access },
      },
    })
    await db.auditLog.create({
      data: { organizationId, actorType: 'system', action: 'connector.backfill', targetType: 'mcp_server', targetId: slug, metadata: { grants: access.length } },
    })
    created.push(slug)
  }
  return { created }
}

/** Run the backfill once for every org that has not had it (API boot). Best effort per org. */
export async function backfillConnectorsOnce(): Promise<void> {
  const orgs = await prisma.organization.findMany({
    where: { OR: [{ settings: null }, { settings: { connectorsBackfilledAt: null } }] },
    select: { id: true },
  })
  for (const { id } of orgs) {
    try {
      // One API replica per org at a time; a second waits, then sees the stamp and skips.
      await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`connectors-backfill:${id}`}))`
          const settings = await tx.organizationSettings.findUnique({ where: { organizationId: id } })
          if (settings?.connectorsBackfilledAt) return
          const { created } = await backfillConnectors(id, tx)
          await tx.organizationSettings.upsert({
            where: { organizationId: id },
            create: { organizationId: id, connectorsBackfilledAt: new Date() },
            update: { connectorsBackfilledAt: new Date() },
          })
          if (created.length > 0) console.log(`[connectors] backfilled ${created.length} connector(s) for org ${id}: ${created.join(', ')}`)
        },
        { timeout: 60_000 },
      )
    } catch (error) {
      console.error(`[connectors] backfill failed for org ${id}:`, error instanceof Error ? error.message : error)
    }
  }
}
