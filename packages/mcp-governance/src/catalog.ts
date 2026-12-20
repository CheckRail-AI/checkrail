import { createHash } from 'node:crypto'

/** One tool as an MCP server advertises it in tools/list. Never arguments or results. */
export interface AdvertisedTool {
  name: string
  description?: string
  inputSchema?: unknown
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } & Record<string, unknown>
}

export interface CatalogVersion {
  toolName: string
  description: string
  descriptionHash: string
  schemaHash: string
  inputSchema: unknown
  readOnlyHint: boolean | null
  destructiveHint: boolean | null
}

/** A version already stored and still advertised (not retired). */
export interface KnownVersion {
  id: string
  toolName: string
  descriptionHash: string
  schemaHash: string
}

export type CatalogChangeType = 'tool_added' | 'tool_removed' | 'description_changed' | 'schema_changed'

export interface PlannedChange {
  changeType: CatalogChangeType
  toolName: string
  beforeId?: string
  /** The observed version by key; its id is only known once it is written. */
  after?: string
}

export interface CatalogPlan {
  /** Versions never stored before, or stored and retired (`revive`). */
  write: CatalogVersion[]
  /** Known versions observed again: touch lastSeenAt. */
  touch: string[]
  /** Known versions no longer advertised. */
  retire: string[]
  changes: PlannedChange[]
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

export const MAX_STABLE_JSON_DEPTH = 64

/** JSON with sorted object keys, so key order never reads as a schema change. */
export function stableJson(value: unknown, depth = 0): string {
  if (depth >= MAX_STABLE_JSON_DEPTH) return '"[max-depth]"'
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item, depth + 1)).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v, depth + 1)}`).join(',')}}`
  }
  return JSON.stringify(value ?? null) ?? 'null'
}

const hint = (value: unknown) => (typeof value === 'boolean' ? value : null)

/**
 * Normalize one advertised tool. The schema hash covers the input schema and the
 * readOnly/destructive hints, because tool policy acts on those hints (ADR-0021).
 */
export function catalogVersion(tool: AdvertisedTool): CatalogVersion {
  const description = (typeof tool.description === 'string' ? tool.description : '').replace(/\r\n?/g, '\n').trim()
  const inputSchema = tool.inputSchema ?? {}
  const readOnlyHint = hint(tool.annotations?.readOnlyHint)
  const destructiveHint = hint(tool.annotations?.destructiveHint)
  return {
    toolName: tool.name,
    description,
    descriptionHash: sha256(description),
    schemaHash: sha256(stableJson({ inputSchema, readOnlyHint, destructiveHint })),
    inputSchema,
    readOnlyHint,
    destructiveHint,
  }
}

export const versionKey = (v: { toolName: string; descriptionHash: string; schemaHash: string }) =>
  `${v.toolName}\u0000${v.descriptionHash}\u0000${v.schemaHash}`

/** Hash of a whole listing, for skipping repeat work on identical lists. */
export function listingHash(tools: AdvertisedTool[]): string {
  return sha256(
    tools
      .map(catalogVersion)
      .map(versionKey)
      .sort()
      .join('\n'),
  )
}

/**
 * Compare one observed tools/list with the versions currently advertised.
 * `baseline`: record silently, without changes: nothing was stored for this
 * server yet, or the listing comes from testing a connector before it is
 * enabled. Superseded versions are retired either way.
 * Deterministic and pure: no clock, no I/O.
 */
export function planCatalog(known: KnownVersion[], observed: AdvertisedTool[], options: { baseline: boolean }): CatalogPlan {
  const seen = new Map<string, CatalogVersion>()
  // A server listing a name twice is malformed; the first wins.
  for (const tool of observed) {
    if (!seen.has(tool.name)) seen.set(tool.name, catalogVersion(tool))
  }
  const knownByKey = new Map(known.map((k) => [versionKey(k), k]))
  const knownByTool = new Map(known.map((k) => [k.toolName, k]))
  const plan: CatalogPlan = { write: [], touch: [], retire: [], changes: [] }

  for (const version of seen.values()) {
    const key = versionKey(version)
    const same = knownByKey.get(key)
    if (same) {
      plan.touch.push(same.id)
      continue
    }
    plan.write.push(version)
    const before = knownByTool.get(version.toolName)
    if (before) plan.retire.push(before.id)
    if (options.baseline) continue
    if (!before) {
      plan.changes.push({ changeType: 'tool_added', toolName: version.toolName, after: key })
      continue
    }
    // A description edit under an unchanged schema is the shape of an instruction
    // injection, so it gets its own type; any schema or hint change is schema_changed.
    const changeType = before.schemaHash === version.schemaHash ? 'description_changed' : 'schema_changed'
    plan.changes.push({ changeType, toolName: version.toolName, beforeId: before.id, after: key })
  }

  for (const k of known) {
    if (seen.has(k.toolName)) continue
    plan.retire.push(k.id)
    if (!options.baseline) plan.changes.push({ changeType: 'tool_removed', toolName: k.toolName, beforeId: k.id })
  }
  return plan
}
