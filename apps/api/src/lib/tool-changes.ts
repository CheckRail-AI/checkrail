import { effectiveToolAnnotations, evaluateToolPolicy, offByDefault, type PinnedToolAnnotations, type PolicyRule, type PolicySubject } from '@checkrail-ai/mcp-governance'
import { mergePinned, toPolicyRule } from '@checkrail-ai/mcp-governance/policy-store'
import { prisma } from '../db.js'

/**
 * Unreviewed tool changes, one row per tool (ADR-0015). The change log keeps every
 * observation; a reviewer needs the net effect: what they last accepted, what
 * is served now, and who can use it. Pure except for `loadToolChanges`.
 */

export interface ToolVersion extends PinnedToolAnnotations {
  id: string
  descriptionHash: string
  schemaHash: string
}

export interface LoggedChange {
  id: string
  toolName: string
  beforeEntryId: string | null
  afterEntryId: string | null
  detectedAt: Date
}

/** Why a change needs a person. None = listed as information only. */
export type ChangeReason = 'destructive' | 'writes' | 'unlabelled' | 'description' | 'label'
export type Reach = 'everyone' | 'some' | 'nobody'

export interface ToolChange {
  toolName: string
  /** `returned`: it disappeared and came back unchanged. */
  kind: 'added' | 'edited' | 'removed' | 'returned'
  /** Part of the connector's first listing, reviewed as one item. */
  firstSeen: boolean
  reasons: ChangeReason[]
  /** Reasons, on a tool the policy lets someone call. */
  needsDecision: boolean
  /** Who may call it now, with the strictest unreviewed labels, and once reviewed, with today's. */
  reachNow: Reach
  reachAfter: Reach
  /** A Team or AI tool rule names this tool and allows it, so denying it for everyone does not reach them. */
  hasException: boolean
  beforeId: string | null
  afterId: string | null
  detectedAt: Date
  /** Every logged change behind this row: reviewing it acknowledges exactly these. */
  changeIds: string[]
}

const hints = (v: PinnedToolAnnotations): PinnedToolAnnotations => ({ readOnlyHint: v.readOnlyHint, destructiveHint: v.destructiveHint })

/** Everyone, or only a Team or AI tool with an exception. */
function reach(rules: readonly PolicyRule[], mcpServerId: string, name: string, live: PinnedToolAnnotations, pinned: PinnedToolAnnotations, off: boolean): Reach {
  const annotations = effectiveToolAnnotations(
    { readOnlyHint: live.readOnlyHint ?? undefined, destructiveHint: live.destructiveHint ?? undefined },
    pinned,
  )
  const allowed = (subject: PolicySubject) => evaluateToolPolicy(rules, mcpServerId, { name, annotations, offByDefault: off }, subject).effect === 'allow'
  if (allowed({ teamIds: [], agentClientIds: [] })) return 'everyone'
  const exceptions = rules.filter((r) => r.mcpServerId === mcpServerId && r.subjectKind !== 'all_members')
  return exceptions.some((r) =>
    allowed(r.subjectKind === 'team' ? { teamIds: [r.subjectId], agentClientIds: [] } : { teamIds: [], agentClientIds: [r.subjectId] }),
  )
    ? 'some'
    : 'nobody'
}

/** One server's unreviewed changes, oldest first, folded into one row per tool. */
export function foldToolChanges(input: {
  mcpServerId: string
  changes: readonly LoggedChange[]
  versions: ReadonlyMap<string, ToolVersion>
  /** The version served now, by tool name; absent = no longer advertised. */
  live: ReadonlyMap<string, ToolVersion>
  rules: readonly PolicyRule[]
  serverUrl?: string | null
  /** When the server's first listing was logged as changes; null = its baseline was silent. */
  firstSeenAt: Date | null
}): ToolChange[] {
  const { mcpServerId, versions, live, rules, firstSeenAt } = input
  const byTool = new Map<string, LoggedChange[]>()
  for (const change of input.changes) {
    const log = byTool.get(change.toolName)
    if (log) log.push(change)
    else byTool.set(change.toolName, [change])
  }

  return [...byTool].map(([toolName, log]): ToolChange => {
    const current = live.get(toolName) ?? null
    const accepted = log[0]!.beforeEntryId ? (versions.get(log[0]!.beforeEntryId) ?? null) : null
    // Every version since the last review, including ones that came and went: going back does not hide them.
    const seen = [
      ...new Map(
        [...log.flatMap((c) => [c.beforeEntryId, c.afterEntryId]).map((id) => (id ? versions.get(id) : undefined)), current]
          .filter((v): v is ToolVersion => Boolean(v))
          .map((v) => [v.id, v]),
      ).values(),
    ]
    const before = accepted && accepted.id !== current?.id ? accepted : (seen.filter((v) => v.id !== current?.id).at(-1) ?? null)
    const kind = !current ? 'removed' : seen.length > 1 ? 'edited' : accepted ? 'returned' : 'added'

    const reasons: ChangeReason[] = []
    if (current) {
      if (!accepted) {
        if (seen.some((v) => v.destructiveHint === true)) reasons.push('destructive')
        else if (seen.some((v) => v.readOnlyHint === null && v.destructiveHint === null)) reasons.push('unlabelled')
        else if (seen.some((v) => v.readOnlyHint !== true)) reasons.push('writes')
      }
      if (new Set(seen.map((v) => v.descriptionHash)).size > 1) reasons.push('description')
      if (new Set(seen.map((v) => `${v.readOnlyHint}/${v.destructiveHint}`)).size > 1) reasons.push('label')
    }
    const off = offByDefault(input.serverUrl, toolName)
    const reachNow = current ? reach(rules, mcpServerId, toolName, current, seen.map(hints).reduce(mergePinned), off) : 'nobody'
    const reachAfter = current ? reach(rules, mcpServerId, toolName, current, hints(current), off) : 'nobody'
    return {
      toolName,
      kind,
      firstSeen: kind === 'added' && firstSeenAt !== null && log[0]!.detectedAt.getTime() === firstSeenAt.getTime(),
      reasons,
      needsDecision: reasons.length > 0 && (reachNow !== 'nobody' || reachAfter !== 'nobody'),
      reachNow,
      reachAfter,
      hasException: rules.some(
        (r) => r.mcpServerId === mcpServerId && r.selectorKind === 'name' && r.toolName === toolName && r.subjectKind !== 'all_members' && r.effect === 'allow',
      ),
      beforeId: before?.id ?? null,
      afterId: current?.id ?? null,
      detectedAt: log.at(-1)!.detectedAt,
      changeIds: log.map((c) => c.id),
    }
  })
}

/** Decisions a server is waiting for: its first listing is one, every other tool its own. */
export function decisionCount(changes: readonly ToolChange[]): number {
  const open = changes.filter((c) => c.needsDecision)
  return open.filter((c) => !c.firstSeen).length + (open.some((c) => c.firstSeen) ? 1 : 0)
}

/**
 * Unreviewed changes per server, for one server or the whole org.
 * ponytail: reads every unreviewed change (ids and labels only) on each call. If orgs
 * keep tens of thousands open, store the fold per tool when a change is written.
 */
export async function loadToolChanges(organizationId: string, mcpServerId?: string): Promise<Map<string, ToolChange[]>> {
  const changes = await prisma.mcpToolCatalogChange.findMany({
    where: { organizationId, acknowledgedAt: null, ...(mcpServerId ? { mcpServerId } : {}) },
    orderBy: [{ detectedAt: 'asc' }, { id: 'asc' }],
    select: { id: true, mcpServerId: true, toolName: true, beforeEntryId: true, afterEntryId: true, detectedAt: true },
  })
  const servers = [...new Set(changes.map((c) => c.mcpServerId))]
  if (servers.length === 0) return new Map()
  const ids = [...new Set(changes.flatMap((c) => [c.beforeEntryId, c.afterEntryId]).filter((id): id is string => Boolean(id)))]
  const [entries, rules, urls, firstSeen] = await Promise.all([
    prisma.mcpToolCatalogEntry.findMany({
      where: { organizationId, mcpServerId: { in: servers }, OR: [{ retiredAt: null }, { id: { in: ids } }] },
      select: { id: true, mcpServerId: true, toolName: true, descriptionHash: true, schemaHash: true, readOnlyHint: true, destructiveHint: true, retiredAt: true },
    }),
    prisma.toolPolicyRule.findMany({ where: { organizationId, mcpServerId: { in: servers } } }).then((rows) => rows.map(toPolicyRule)),
    prisma.mcpServer.findMany({ where: { organizationId, slug: { in: servers } }, select: { slug: true, url: true } }),
    // The server's first logged changes are its first listing when nothing was stored before them.
    prisma.$queryRaw<{ mcpServerId: string; at: Date }[]>`
      SELECT f."mcpServerId", f."at"
      FROM (
        SELECT "mcpServerId", min("detectedAt") AS "at" FROM "mcpToolCatalogChange"
        WHERE "organizationId" = ${organizationId} AND "mcpServerId" = ANY(${servers}) GROUP BY "mcpServerId"
      ) f
      WHERE NOT EXISTS (
        SELECT 1 FROM "mcpToolCatalogEntry" e
        WHERE e."organizationId" = ${organizationId} AND e."mcpServerId" = f."mcpServerId" AND e."firstSeenAt" <= f."at"
          AND NOT EXISTS (
            SELECT 1 FROM "mcpToolCatalogChange" c
            WHERE c."organizationId" = ${organizationId} AND c."mcpServerId" = f."mcpServerId"
              AND c."detectedAt" = f."at" AND c."afterEntryId" = e."id" AND c."changeType" = 'tool_added'
          )
      )`,
  ])
  const versions = new Map(entries.map((e) => [e.id, e]))
  return new Map(
    servers.map((server) => [
      server,
      foldToolChanges({
        mcpServerId: server,
        changes: changes.filter((c) => c.mcpServerId === server),
        versions,
        live: new Map(entries.filter((e) => e.mcpServerId === server && !e.retiredAt).map((e) => [e.toolName, e])),
        rules: rules.filter((r) => r.mcpServerId === server),
        serverUrl: urls.find((u) => u.slug === server)?.url,
        firstSeenAt: firstSeen.find((f) => f.mcpServerId === server)?.at ?? null,
      }),
    ]),
  )
}
