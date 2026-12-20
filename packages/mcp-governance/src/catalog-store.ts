// Type-only: erased at runtime, so the API and gateway each pass their own client.
import type { Prisma, PrismaClient } from '../../../apps/api/src/generated/client.js'
import { listingHash, planCatalog, versionKey, type AdvertisedTool } from './catalog.js'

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

/**
 * Store one observed tools/list (ADR-0015): new versions are written, known ones
 * touched, vanished ones retired, and every difference under an already-seen
 * server becomes one McpToolCatalogChange. A per-server advisory lock keeps two
 * concurrent requests from recording the same change twice.
 */
export async function recordToolCatalog(
  db: PrismaClient,
  input: CatalogObservation,
  options: { baseline?: boolean } = {},
): Promise<{ changes: number }> {
  const { organizationId, mcpServerId } = input
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${organizationId}:${mcpServerId}`}))`
    const stored = await tx.mcpToolCatalogEntry.findMany({
      where: { organizationId, mcpServerId },
      select: { id: true, toolName: true, descriptionHash: true, schemaHash: true, retiredAt: true },
    })
    const plan = planCatalog(
      stored.filter((s) => !s.retiredAt),
      input.tools,
      { baseline: options.baseline === true || (stored.length === 0 && !input.firstSeenIsChange) },
    )
    const now = new Date()
    if (plan.touch.length > 0) {
      await tx.mcpToolCatalogEntry.updateMany({ where: { id: { in: plan.touch } }, data: { lastSeenAt: now } })
    }
    if (plan.retire.length > 0) {
      await tx.mcpToolCatalogEntry.updateMany({ where: { id: { in: plan.retire } }, data: { retiredAt: now } })
    }
    const idByKey = new Map<string, string>()
    for (const v of plan.write) {
      // A retired version seen again is revived, not duplicated.
      const row = await tx.mcpToolCatalogEntry.upsert({
        where: {
          organizationId_mcpServerId_toolName_descriptionHash_schemaHash: {
            organizationId,
            mcpServerId,
            toolName: v.toolName,
            descriptionHash: v.descriptionHash,
            schemaHash: v.schemaHash,
          },
        },
        create: {
          organizationId,
          mcpServerId,
          toolName: v.toolName,
          descriptionHash: v.descriptionHash,
          schemaHash: v.schemaHash,
          description: v.description,
          inputSchema: v.inputSchema as Prisma.InputJsonValue,
          readOnlyHint: v.readOnlyHint,
          destructiveHint: v.destructiveHint,
          proxyMode: input.proxyMode,
        },
        update: { retiredAt: null, lastSeenAt: now },
        select: { id: true },
      })
      idByKey.set(versionKey(v), row.id)
    }
    if (plan.changes.length > 0) {
      await tx.mcpToolCatalogChange.createMany({
        data: plan.changes.map((c) => ({
          organizationId,
          mcpServerId,
          changeType: c.changeType,
          toolName: c.toolName,
          beforeEntryId: c.beforeId ?? null,
          afterEntryId: c.after ? (idByKey.get(c.after) ?? null) : null,
        })),
      })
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
export function createCatalogRecorder(db: PrismaClient, options: { ttlMs?: number; log?: (message: string) => void } = {}) {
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
        return recordToolCatalog(db, input).then(() => undefined, onError)
      } catch (error) {
        onError(error)
        return Promise.resolve()
      }
    },
  }
}
