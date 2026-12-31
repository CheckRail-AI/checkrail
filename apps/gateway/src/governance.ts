import type { ApiKeyStore } from '@checkrail-ai/mcp-governance/api-key'
import type { CatalogStore } from '@checkrail-ai/mcp-governance/catalog-store'
import type { CatalogPinStore, PolicyStore } from '@checkrail-ai/mcp-governance/policy-store'
import { and, or } from '@prisma/orm-postgres/orm-client'
import { db, orm, prepared, text, texts } from './db.js'
import type { Models } from './generated/contract.js'

// The Prisma 8 queries behind the governance rules shared with the API, which passes its Prisma 7 client.
const keyByHash = prepared(
  db.prepare({ keyHash: text }, (p) =>
    orm.MemberApiKey.where((k) => k.keyHash.eq(p.keyHash))
      .select('id', 'organizationId', 'memberId', 'expiresAt', 'revokedAt', 'lastUsedAt')
      .include('member', (m) => m.select('active', 'organizationId'))
      .prepared.first(),
  ),
)
const keySetting = prepared(
  db.prepare({ organizationId: text }, (p) =>
    orm.OrganizationSettings.where((s) => s.organizationId.eq(p.organizationId)).select('memberApiKeysEnabled').prepared.first(),
  ),
)

export const apiKeyStore: ApiKeyStore = {
  findKey: (keyHash) => keyByHash({ keyHash }),
  keysEnabled: async (organizationId) => (await keySetting({ organizationId }))?.memberApiKeysEnabled ?? false,
  touch: (id, now) => orm.MemberApiKey.where({ id }).select('id').updateFirst({ lastUsedAt: now }),
}

const memberRow = prepared(
  db.prepare({ id: text, organizationId: text }, (p) =>
    orm.Member.where((m) => and(m.id.eq(p.id), m.organizationId.eq(p.organizationId))).select('userId', 'active').prepared.first(),
  ),
)
/** The Member, when they belong to this org. */
export const orgMember = (organizationId: string, id: string): Promise<{ userId: string; active: boolean } | null> =>
  memberRow({ id, organizationId })

const teams = prepared(
  db.prepare({ organizationId: text, userId: text }, (p) =>
    orm.TeamMember.where((t) => and(t.userId.eq(p.userId), t.team.some((team) => team.organizationId.eq(p.organizationId))))
      .select('teamId')
      .prepared.all(),
  ),
)
export const teamIdsOfUser = async (organizationId: string, userId: string): Promise<string[]> =>
  (await teams({ organizationId, userId })).map((t) => t.teamId)

const rules = prepared(
  db.prepare({ organizationId: text, teamIds: texts }, (p) =>
    orm.ToolPolicyRule.where((r) => r.organizationId.eq(p.organizationId))
      .where((r) =>
        or(r.subjectKind.eq('all_members'), and(r.subjectKind.eq('team'), r.subjectId.in(p.teamIds)), r.subjectKind.eq('agent_client')),
      )
      .select('id', 'mcpServerId', 'selectorKind', 'toolName', 'subjectKind', 'subjectId', 'effect')
      .orderBy((r) => r.id.asc())
      .prepared.all(),
  ),
)

export const policyStore: PolicyStore = {
  async teamIds(organizationId, memberId) {
    const member = await orgMember(organizationId, memberId)
    return member ? teamIdsOfUser(organizationId, member.userId) : []
  },
  rules: (organizationId, teamIds) => rules({ organizationId, teamIds }),
  agentClients: async (organizationId, ids) =>
    orm.AgentClientAllowlistEntry.where({ organizationId })
      .where((e) => e.id.in(ids))
      .select('id', 'kind', 'value')
      .orderBy((e) => e.id.asc())
      .all(),
}

const activeEntries = prepared(
  db.prepare({ organizationId: text, mcpServerIds: texts }, (p) =>
    orm.McpToolCatalogEntry.where((e) => and(e.organizationId.eq(p.organizationId), e.mcpServerId.in(p.mcpServerIds), e.retiredAt.isNull()))
      .select('mcpServerId', 'toolName', 'readOnlyHint', 'destructiveHint')
      .prepared.all(),
  ),
)
const unacknowledgedChanges = prepared(
  db.prepare({ organizationId: text, mcpServerIds: texts }, (p) =>
    orm.McpToolCatalogChange.where((c) =>
      and(
        c.organizationId.eq(p.organizationId),
        c.mcpServerId.in(p.mcpServerIds),
        c.acknowledgedAt.isNull(),
        or(c.beforeEntryId.isNotNull(), c.afterEntryId.isNotNull()),
      ),
    )
      .select('mcpServerId', 'toolName', 'beforeEntryId', 'afterEntryId')
      .orderBy((c) => c.detectedAt.asc())
      .prepared.all(),
  ),
)

export const catalogPinStore: CatalogPinStore = {
  activeEntries: (organizationId, mcpServerIds) => activeEntries({ organizationId, mcpServerIds }),
  unacknowledgedChanges: (organizationId, mcpServerIds) => unacknowledgedChanges({ organizationId, mcpServerIds }),
  entriesById: async (organizationId, ids) =>
    orm.McpToolCatalogEntry.where({ organizationId })
      .where((e) => e.id.in(ids))
      .select('id', 'readOnlyHint', 'destructiveHint')
      .all(),
}

export const catalogStore: CatalogStore = {
  locked: ({ organizationId, mcpServerId, proxyMode }, fn) =>
    db.transaction(
      async (tx) => {
        await advisoryLock(tx, `${organizationId}:${mcpServerId}`)
        const entries = tx.orm.public.McpToolCatalogEntry
        return fn({
          entries: async () =>
            entries.where({ organizationId, mcpServerId }).select('id', 'toolName', 'descriptionHash', 'schemaHash', 'retiredAt').all(),
          touch: (ids, now) => entries.where((e) => e.id.in(ids)).updateAndCount({ lastSeenAt: now }),
          retire: (ids, now) => entries.where((e) => e.id.in(ids)).updateAndCount({ retiredAt: now }),
          write: async (version, now) =>
            (
              await entries.select('id').upsert({
                create: { organizationId, mcpServerId, proxyMode, ...version, inputSchema: version.inputSchema as Models.public_McpToolCatalogEntry['inputSchema'] },
                update: { retiredAt: null, lastSeenAt: now },
                conflictOn: ['organizationId', 'mcpServerId', 'toolName', 'descriptionHash', 'schemaHash'],
              })
            ).id,
          addChanges: (changes) =>
            tx.orm.public.McpToolCatalogChange.createAndCount(changes.map((c) => ({ organizationId, mcpServerId, ...c }))),
        })
      },
      { timeout: 5_000 },
    ),
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Held until the transaction ends. Same key as the API's `pg_advisory_xact_lock(hashtext(key))`. */
export async function advisoryLock(tx: Tx, key: string): Promise<void> {
  await tx.execute(tx.raw.sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`.affectedCount().build())
}
