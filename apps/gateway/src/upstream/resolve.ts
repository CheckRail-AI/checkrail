import {
  connectorServer,
  readStoredManifest,
  resolveConnectorRefs,
  type BundleManifest,
  type ConnectorDefinition,
  type McpServer,
  type UpstreamAuth,
} from '@checkrail-ai/manifest-schema'
import { and, or } from '@prisma/orm-postgres/orm-client'
import { CONNECTOR_FIELDS, db, orm, prepared, text, textList, texts, type ConnectorRow } from '../db.js'
import { orgMember, teamIdsOfUser } from '../governance.js'
import type { SkillPackRef } from '../mcp/skills.js'

export interface UpstreamConfig {
  id: string
  transport: string
  url?: string
  headers: Record<string, string>
  command?: string
  args: string[]
  env: Record<string, string>
  auth?: UpstreamAuth
  /** Declare form elicitation upstream and hand its approval prompts to the caller (see approvals.ts). */
  relayApprovals?: boolean
}

function authHeaders(auth: UpstreamAuth | undefined): Record<string, string> {
  if (!auth || auth.type !== 'static_headers') return {}
  return { ...auth.headers }
}

function envUsesKeychain(env: Record<string, string> | undefined): boolean {
  if (!env) return false
  return Object.values(env).some((value) => value.startsWith('${KEYCHAIN:'))
}

export function headersUseKeychain(auth: UpstreamAuth | undefined): boolean {
  if (auth?.type !== 'static_headers') return false
  return Object.values(auth.headers).some((value) => value.startsWith('${KEYCHAIN:'))
}

/**
 * stdio and device-held credentials execute on the device via tunnel. Brokered
 * upstreams (`oauth`, `client_credentials`, and Connector `static_headers`) are
 * called from the cloud with the brokered credential (ADR-0020 §6).
 */
export function routeViaDevice(upstream: UpstreamConfig): boolean {
  if (upstream.transport === 'stdio') return true
  if (envUsesKeychain(upstream.env)) return true
  return headersUseKeychain(upstream.auth)
}

export function upstreamFromManifest(server: McpServer): UpstreamConfig {
  const transport = server.transport ?? 'stdio'
  const headers = authHeaders(server.auth)
  return {
    id: server.id,
    transport,
    url: server.url,
    headers,
    command: server.command,
    args: server.args ?? [],
    env: (server.env as Record<string, string> | undefined) ?? {},
    auth: server.auth,
  }
}

export function connectorDefinition(row: ConnectorRow): ConnectorDefinition {
  const scopes = textList(row.scopes)
  const auth: ConnectorDefinition['auth'] =
    row.authType === 'oauth'
      ? { type: 'oauth', ...(scopes.length > 0 ? { scopes } : {}) }
      : row.authType === 'client_credentials'
        ? { type: 'client_credentials', ...(scopes.length > 0 ? { scopes } : {}) }
        : row.authType === 'static_headers'
          ? { type: 'static_headers', headerNames: textList(row.headerNames) }
          : { type: 'none' }
  return {
    slug: row.slug,
    name: row.name,
    transport: row.transport,
    url: row.url,
    auth,
  }
}

const syncAssignments = prepared(
  db.prepare({ organizationId: text, teamIds: texts }, (p) =>
    orm.SyncAssignment.where((a) => a.organizationId.eq(p.organizationId))
      .where((a) => or(a.targetType.eq('all_members'), and(a.targetType.eq('team'), a.targetId.in(p.teamIds))))
      .select('bundleVersionId', 'priority')
      .orderBy((a) => a.priority.desc())
      .prepared.all(),
  ),
)
const publishedVersions = prepared(
  db.prepare({ organizationId: text, versionIds: texts }, (p) =>
    orm.BundleVersion.where((v) => and(v.organizationId.eq(p.organizationId), v.status.eq('published'), v.id.in(p.versionIds)))
      .select('id', 'bundleId', 'manifest')
      .include('bundle', (b) => b.select('slug'))
      .prepared.all(),
  ),
)
const liveConnectors = prepared(
  db.prepare({ organizationId: text }, (p) =>
    orm.McpServer.where((s) => and(s.organizationId.eq(p.organizationId), s.status.in(['enabled', 'disabled'])))
      .select(...CONNECTOR_FIELDS)
      .prepared.all(),
  ),
)
const connectorsGranted = prepared(
  db.prepare({ organizationId: text, teamIds: texts }, (p) =>
    orm.McpServer.where((s) => and(s.organizationId.eq(p.organizationId), s.status.eq('enabled')))
      .where((s) => s.access.some((a) => or(a.targetType.eq('all_members'), and(a.targetType.eq('team'), a.targetId.in(p.teamIds)))))
      .select(...CONNECTOR_FIELDS)
      .orderBy((s) => s.slug.asc())
      .prepared.all(),
  ),
)

/** ponytail: inline copy of member sync resolver — upgrade path: shared package. */
async function loadMemberSyncState(organizationId: string, memberId: string) {
  const member = await orgMember(organizationId, memberId)
  if (!member?.active) return null

  const teamIds = await teamIdsOfUser(organizationId, member.userId)

  const assignments = await syncAssignments({ organizationId, teamIds })

  const versionIds = [...new Set(assignments.map((a) => a.bundleVersionId))]
  const versions = versionIds.length > 0 ? await publishedVersions({ organizationId, versionIds }) : []

  // connectorRef resolves to enabled connectors only (ADR-0022): a disabled one drops out at
  // once, and switches off inline servers with its slug too.
  const rows = await liveConnectors({ organizationId })
  const connectors = new Map(rows.filter((r) => r.status === 'enabled').map((r) => [r.slug, connectorDefinition(r)]))
  const disabled = new Set(rows.filter((r) => r.status === 'disabled').map((r) => r.slug))
  const versionById = new Map(versions.map((v) => [v.id, v]))
  const bundles = assignments
    .map((a) => {
      const v = versionById.get(a.bundleVersionId)
      if (!v?.bundle) return null
      return {
        bundleId: v.bundleId,
        slug: v.bundle.slug,
        manifest: resolveConnectorRefs(readStoredManifest(v.manifest, `bundleVersion ${v.id}`), connectors, disabled).manifest,
        priority: a.priority,
      }
    })
    .filter((b): b is NonNullable<typeof b> => b !== null)

  if (bundles.length === 0) {
    return {
      teamIds,
      mergedManifest: {
        apiVersion: 'checkrail/v1',
        kind: 'Bundle',
        metadata: { name: 'merged' },
        spec: { clientTargets: [], mcpServers: [] },
      } satisfies BundleManifest,
    }
  }

  bundles.sort((a, b) => b.priority - a.priority)
  const merged = structuredClone(bundles[0]!.manifest)
  for (let i = 1; i < bundles.length; i++) {
    const m = bundles[i]!.manifest
    merged.spec.clientTargets = [
      ...new Set([...merged.spec.clientTargets, ...m.spec.clientTargets]),
    ]
    merged.spec.mcpServers = [...(merged.spec.mcpServers ?? []), ...(m.spec.mcpServers ?? [])]
    merged.spec.skillPackRefs = [
      ...(merged.spec.skillPackRefs ?? []),
      ...(m.spec.skillPackRefs ?? []),
    ]
  }
  return { teamIds, mergedManifest: merged }
}

/** Enabled connectors granted to the Member directly: a Team of theirs, or every Member (ADR-0022 §2). */
async function grantedConnectors(organizationId: string, teamIds: string[]): Promise<McpServer[]> {
  const rows = await connectorsGranted({ organizationId, teamIds })
  return rows.map((r) => connectorServer(connectorDefinition(r)))
}

export async function resolveUpstream(
  organizationId: string,
  memberId: string,
  mcpServerId: string,
): Promise<UpstreamConfig | null> {
  const sync = await loadMemberSyncState(organizationId, memberId)
  if (!sync) return null

  const servers = sync.mergedManifest.spec.mcpServers ?? []
  const server = servers.find((s) => s.id === mcpServerId)
  if (!server) return null

  return upstreamFromManifest(server)
}

/** How the Org endpoint (ADR-0019 §3) treats one assigned server. */
export type OrgServerAvailability =
  | { kind: 'remote' }
  | { kind: 'not_linked'; reason?: 'not_linked' | 'not_configured' | 'disabled' }
  | { kind: 'unavailable'; reason: string }

/**
 * Remote servers only: there is no Device behind a hosted Agent Client, so
 * stdio and device-held credentials are out, and `proxy: false` servers are
 * meant to be reached directly, never through CheckRail. `oauth` upstreams need
 * a linked account from the credential broker (ADR-0020).
 */
export function orgServerAvailability(server: McpServer): OrgServerAvailability {
  if ((server.transport ?? 'stdio') === 'stdio') {
    return { kind: 'unavailable', reason: 'runs locally — needs the CheckRail Agent on a laptop' }
  }
  if (server.proxy === false) {
    return { kind: 'unavailable', reason: 'connects directly, not through CheckRail' }
  }
  if (envUsesKeychain(server.env as Record<string, string> | undefined) || headersUseKeychain(server.auth)) {
    return { kind: 'unavailable', reason: "uses credentials kept in a laptop's keychain — needs the CheckRail Agent" }
  }
  if (
    server.auth?.type === 'oauth' ||
    server.auth?.type === 'client_credentials' ||
    server.auth?.type === 'static_headers'
  ) {
    return { kind: 'not_linked' }
  }
  return { kind: 'remote' }
}

export interface OrgServer {
  upstream: UpstreamConfig
  availability: OrgServerAvailability
}

/**
 * What the Org endpoint serves a Member: their servers, and the SkillPack refs of their Bundles,
 * highest priority first (ADR-0032). Servers are their Bundles' servers (the same
 * resolver as device sync) unioned with connectors granted to them directly,
 * one per slug (ADR-0022 §2). The highest-priority bundle wins a duplicated
 * server id, like resolveUpstream, and a connector's definition wins over an
 * inline server with its slug. Null when the Member is gone or inactive.
 */
export async function resolveOrgServers(
  organizationId: string,
  memberId: string,
): Promise<{ servers: OrgServer[]; skillPackRefs: SkillPackRef[] } | null> {
  const sync = await loadMemberSyncState(organizationId, memberId)
  if (!sync) return null
  const { mcpServers = [], skillPackRefs = [] }: BundleManifest['spec'] = sync.mergedManifest.spec
  return { servers: unionOrgServers(mcpServers, await grantedConnectors(organizationId, sync.teamIds)), skillPackRefs }
}

/** Pure half of resolveOrgServers, for table tests. */
export function unionOrgServers(bundleServers: McpServer[], granted: McpServer[]): OrgServer[] {
  const connectors = new Map(granted.map((g) => [g.id, g]))
  const seen = new Set<string>()
  const servers: OrgServer[] = []
  for (const candidate of [...bundleServers, ...granted]) {
    if (seen.has(candidate.id)) continue
    seen.add(candidate.id)
    const server = connectors.get(candidate.id) ?? candidate
    servers.push({ upstream: upstreamFromManifest(server), availability: orgServerAvailability(server) })
  }
  return servers
}

export async function resolveOrgSlug(organizationId: string): Promise<string | null> {
  const org = await orm.Organization.where({ id: organizationId }).select('slug').first()
  return org?.slug ?? null
}
