import { listingHash, planCatalog, versionKey, type AdvertisedTool, type CatalogVersion, type PlannedChange } from './catalog.js'

export interface CatalogObservation {
  organizationId: string
  mcpServerId: string
  proxyMode: 'cloud_gateway' | 'local_proxy' | null
  tools: AdvertisedTool[]
  /**
   * Record a server's first listing as tool_added changes instead of a silent baseline.
   * The Org endpoint sets it: a connector enabled without a test is first seen when a member
   * uses it, and security reviews those tools. Laptop captures keep the silent baseline.
   */
  firstSeenIsChange?: boolean
}

/** The queries of one recording, all on one transaction. */
export interface CatalogTx {
  entries(): Promise<{ id: string; toolName: string; descriptionHash: string; schemaHash: string; retiredAt: Date | null }[]>
  touch(ids: string[], now: Date): Promise<unknown>
  retire(ids: string[], now: Date): Promise<unknown>
  /** Insert the version, or revive the same one if it was retired. Returns its id. */
  write(version: CatalogVersion, now: Date): Promise<string>
  addChanges(
    changes: { changeType: PlannedChange['changeType']; toolName: string; beforeEntryId: string | null; afterEntryId: string | null }[],
  ): Promise<unknown>
}

/** Runs `fn` in a transaction that holds the advisory lock for this org and server. */
export interface CatalogStore {
  locked<T>(input: Pick<CatalogObservation, 'organizationId' | 'mcpServerId' | 'proxyMode'>, fn: (tx: CatalogTx) => Promise<T>): Promise<T>
}

/**
 * Store one observed tools/list (ADR-0015): new versions are written, known ones
 * touched, vanished ones retired, and every difference under an already-seen
 * server becomes one McpToolCatalogChange. A per-server advisory lock keeps two
 * concurrent requests from recording the same change twice.
 */
export async function recordToolCatalog(
  store: CatalogStore,
  input: CatalogObservation,
  options: { baseline?: boolean } = {},
): Promise<{ changes: number }> {
  return store.locked(input, async (tx) => {
    const stored = await tx.entries()
    const plan = planCatalog(
      stored.filter((s) => !s.retiredAt),
      input.tools,
      { baseline: options.baseline === true || (stored.length === 0 && !input.firstSeenIsChange) },
    )
    const now = new Date()
    if (plan.touch.length > 0) await tx.touch(plan.touch, now)
    if (plan.retire.length > 0) await tx.retire(plan.retire, now)
    const idByKey = new Map<string, string>()
    for (const v of plan.write) idByKey.set(versionKey(v), await tx.write(v, now))
    if (plan.changes.length > 0) {
      await tx.addChanges(
        plan.changes.map((c) => ({
          changeType: c.changeType,
          toolName: c.toolName,
          beforeEntryId: c.beforeId ?? null,
          afterEntryId: c.after ? (idByKey.get(c.after) ?? null) : null,
        })),
      )
    }
    return { changes: plan.changes.length }
  })
}

/**
 * Best-effort capture for proxy paths: never throws, never awaited by the
 * proxied call. An identical listing for the same server is skipped for
 * `ttlMs`, so steady traffic costs one write per server per TTL.
 * ponytail: the skip cache is per process and unbounded by design (one entry per
 * org × server); a multi-replica gateway records each listing once per replica.
 */
export function createCatalogRecorder(store: CatalogStore, options: { ttlMs?: number; log?: (message: string) => void } = {}) {
  const ttlMs = options.ttlMs ?? 60 * 60 * 1000
  const log = options.log ?? ((message: string) => console.warn(message))
  const recent = new Map<string, { hash: string; at: number }>()
  let failures = 0
  return {
    get failures() {
      return failures
    },
    record(input: CatalogObservation): Promise<void> {
      const key = `${input.organizationId}:${input.mcpServerId}`
      const onError = (error: unknown) => {
        failures += 1
        recent.delete(key)
        log(`[tool-catalog] capture failed for ${input.mcpServerId} (${failures} total): ${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        const hash = listingHash(input.tools)
        const last = recent.get(key)
        if (last && last.hash === hash && Date.now() - last.at < ttlMs) return Promise.resolve()
        recent.set(key, { hash, at: Date.now() })
        return recordToolCatalog(store, input).then(() => undefined, onError)
      } catch (error) {
        onError(error)
        return Promise.resolve()
      }
    },
  }
}
