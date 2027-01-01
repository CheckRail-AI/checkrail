// Type-only: erased at runtime. The API passes its Prisma 7 client, the gateway (Prisma 8) a PolicyStore.
import type { PrismaClient } from '../../../apps/api/src/generated/client.js'
import {
  hasCallerAttribution,
  matchingAgentClientIds,
  serversWithDenyRules,
  type AgentClientEntryRef,
  type CallingClient,
  type PinnedToolAnnotations,
  type PolicyRule,
  type PolicySubject,
} from './policy.js'

type Db = Pick<PrismaClient, 'toolPolicyRule' | 'member' | 'teamMember' | 'agentClientAllowlistEntry'>
type CatalogPinDb = Pick<PrismaClient, 'mcpToolCatalogEntry' | 'mcpToolCatalogChange'>

interface PolicyRuleRow {
  id: string
  mcpServerId: string
  selectorKind: PolicyRule['selectorKind']
  toolName: string
  subjectKind: PolicyRule['subjectKind']
  subjectId: string
  effect: PolicyRule['effect']
}

/** The queries behind a policy decision. */
export interface PolicyStore {
  /** The Member's Team ids in this org; none when the Member is not in it. */
  teamIds(organizationId: string, memberId: string): Promise<string[]>
  /** Rules for all Members, for these Teams, and for any agent client, by id. */
  rules(organizationId: string, teamIds: string[]): Promise<PolicyRuleRow[]>
  /** Allowlist entries by id, in id order. */
  agentClients(organizationId: string, ids: string[]): Promise<AgentClientEntryRef[]>
}

/** The queries behind the pinned annotations. */
export interface CatalogPinStore {
  activeEntries(organizationId: string, mcpServerIds: string[]): Promise<({ mcpServerId: string; toolName: string } & PinnedToolAnnotations)[]>
  /** Unacknowledged changes that name an entry, oldest first. */
  unacknowledgedChanges(
    organizationId: string,
    mcpServerIds: string[],
  ): Promise<{ mcpServerId: string; toolName: string; beforeEntryId: string | null; afterEntryId: string | null }[]>
  entriesById(organizationId: string, ids: string[]): Promise<({ id: string } & PinnedToolAnnotations)[]>
}

const prisma7Policy = (db: Db): PolicyStore => ({
  async teamIds(organizationId, memberId) {
    const member = await db.member.findFirst({ where: { id: memberId, organizationId }, select: { userId: true } })
    if (!member) return []
    const rows = await db.teamMember.findMany({
      where: { userId: member.userId, team: { organizationId } },
      select: { teamId: true },
    })
    return rows.map((r) => r.teamId)
  },
  rules: (organizationId, teamIds) =>
    db.toolPolicyRule.findMany({
      where: {
        organizationId,
        OR: [{ subjectKind: 'all_members' }, { subjectKind: 'team', subjectId: { in: teamIds } }, { subjectKind: 'agent_client' }],
      },
      orderBy: { id: 'asc' },
    }),
  agentClients: (organizationId, ids) =>
    db.agentClientAllowlistEntry.findMany({
      where: { organizationId, id: { in: ids } },
      select: { id: true, kind: true, value: true },
      orderBy: { id: 'asc' },
    }),
})

const prisma7Pins = (db: CatalogPinDb): CatalogPinStore => ({
  activeEntries: (organizationId, mcpServerIds) =>
    db.mcpToolCatalogEntry.findMany({
      where: { organizationId, mcpServerId: { in: mcpServerIds }, retiredAt: null },
      select: { mcpServerId: true, toolName: true, readOnlyHint: true, destructiveHint: true },
    }),
  unacknowledgedChanges: (organizationId, mcpServerIds) =>
    db.mcpToolCatalogChange.findMany({
      where: {
        organizationId,
        mcpServerId: { in: mcpServerIds },
        acknowledgedAt: null,
        OR: [{ beforeEntryId: { not: null } }, { afterEntryId: { not: null } }],
      },
      select: { mcpServerId: true, toolName: true, beforeEntryId: true, afterEntryId: true },
      orderBy: { detectedAt: 'asc' },
    }),
  entriesById: (organizationId, ids) =>
    db.mcpToolCatalogEntry.findMany({
      where: { organizationId, id: { in: ids } },
      select: { id: true, readOnlyHint: true, destructiveHint: true },
    }),
})

const policyStore = (db: Db | PolicyStore): PolicyStore => ('teamIds' in db ? db : prisma7Policy(db))

export function toPolicyRule(row: PolicyRuleRow): PolicyRule {
  return {
    id: row.id,
    mcpServerId: row.mcpServerId,
    selectorKind: row.selectorKind,
    toolName: row.selectorKind === 'name' ? row.toolName : null,
    subjectKind: row.subjectKind,
    subjectId: row.subjectId,
    effect: row.effect,
  }
}

/** The Member's Team ids in this org. */
export async function memberTeamIds(db: Db | PolicyStore, organizationId: string, memberId: string): Promise<string[]> {
  return policyStore(db).teamIds(organizationId, memberId)
}

/**
 * The rules that can apply to one Member, and the allowlist entries their
 * agent_client rules name. This is what a device receives with sync (ADR-0021 §4):
 * other Teams' rules are left out, and the device matches its own calling client
 * against the entries.
 */
export async function memberToolPolicy(
  db: Db | PolicyStore,
  organizationId: string,
  memberId: string,
): Promise<{ rules: PolicyRule[]; agentClients: AgentClientEntryRef[]; teamIds: string[]; serversWithDenyRules: string[] }> {
  const store = policyStore(db)
  const teamIds = await store.teamIds(organizationId, memberId)
  const rows = await store.rules(organizationId, teamIds)
  const rules = rows.map(toPolicyRule)
  const entryIds = [...new Set(rules.filter((r) => r.subjectKind === 'agent_client').map((r) => r.subjectId))]
  const agentClients = entryIds.length ? await store.agentClients(organizationId, entryIds) : []
  return { rules, agentClients, teamIds, serversWithDenyRules: serversWithDenyRules(rules) }
}

/** Rules plus the resolved subject for one call: what a chokepoint evaluates. */
export async function loadToolPolicy(
  db: Db | PolicyStore,
  input: { organizationId: string; memberId: string; caller: CallingClient | null },
): Promise<{ rules: PolicyRule[]; subject: PolicySubject }> {
  const policy = await memberToolPolicy(db, input.organizationId, input.memberId)
  const attributed = hasCallerAttribution(input.caller)
  return {
    rules: policy.rules,
    subject: {
      teamIds: policy.teamIds,
      agentClientIds: attributed ? matchingAgentClientIds(policy.agentClients, input.caller) : [],
      ...(attributed ? {} : { unattributedCaller: true }),
    },
  }
}

export function mergePinned(a: PinnedToolAnnotations, b: PinnedToolAnnotations): PinnedToolAnnotations {
  const destructiveHint =
    a.destructiveHint === true || b.destructiveHint === true
      ? true
      : a.destructiveHint === false && b.destructiveHint === false
        ? false
        : null
  const readOnlyHint =
    destructiveHint === true
      ? false
      : a.readOnlyHint === true && b.readOnlyHint === true
        ? true
        : a.readOnlyHint === false || b.readOnlyHint === false || a.readOnlyHint === true || b.readOnlyHint === true
          ? false
          : null
  return { readOnlyHint, destructiveHint }
}

/**
 * Load catalog-pinned annotations per (mcpServerId, toolName) so live upstream
 * servers cannot rug-pull readOnly/destructive hints at runtime (ADR-0021).
 * Merges the active catalog entry with every version referenced by an unacknowledged
 * catalog change (both `beforeEntryId` and `afterEntryId`) so oscillating changes
 * (e.g. readOnly -> destructive -> readOnly) retain the most restrictive hints
 * until security acknowledges them.
 */
export async function loadPinnedToolAnnotations(
  db: CatalogPinDb | CatalogPinStore,
  organizationId: string,
  mcpServerIds: readonly string[],
): Promise<Record<string, Record<string, PinnedToolAnnotations>>> {
  const ids = [...new Set(mcpServerIds)].filter(Boolean)
  if (ids.length === 0) return Object.create(null) as Record<string, Record<string, PinnedToolAnnotations>>
  const store = 'activeEntries' in db ? db : prisma7Pins(db)
  const [activeEntries, unackedChanges] = await Promise.all([
    store.activeEntries(organizationId, ids),
    store.unacknowledgedChanges(organizationId, ids),
  ])
  const pinned: Record<string, Record<string, PinnedToolAnnotations>> = Object.create(null)
  const addPin = (serverId: string, toolName: string, next: PinnedToolAnnotations) => {
    let byTool = Object.hasOwn(pinned, serverId) ? pinned[serverId] : undefined
    if (!byTool) {
      byTool = Object.create(null) as Record<string, PinnedToolAnnotations>
      pinned[serverId] = byTool
    }
    byTool[toolName] = Object.hasOwn(byTool, toolName) ? mergePinned(byTool[toolName]!, next) : next
  }
  for (const entry of activeEntries) {
    addPin(entry.mcpServerId, entry.toolName, {
      readOnlyHint: entry.readOnlyHint,
      destructiveHint: entry.destructiveHint,
    })
  }
  const changeEntryIds = [
    ...new Set(
      unackedChanges.flatMap((c) => [c.beforeEntryId, c.afterEntryId].filter((id): id is string => Boolean(id))),
    ),
  ]
  if (changeEntryIds.length > 0) {
    const changeEntries = await store.entriesById(organizationId, changeEntryIds)
    const byId = new Map(changeEntries.map((e) => [e.id, e]))
    for (const change of unackedChanges) {
      for (const entryId of [change.beforeEntryId, change.afterEntryId]) {
        if (!entryId) continue
        const entry = byId.get(entryId)
        if (!entry) continue
        addPin(change.mcpServerId, change.toolName, {
          readOnlyHint: entry.readOnlyHint,
          destructiveHint: entry.destructiveHint,
        })
      }
    }
  }
  return pinned
}
