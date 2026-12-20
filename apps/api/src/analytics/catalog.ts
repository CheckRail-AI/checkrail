import { entryId, readStoredManifest, type StoredBundleManifest } from '@checkrail-ai/manifest-schema'
import { prisma } from '../db.js'

export interface ApprovedMcpEntry {
  mcpServerId: string
  bundles: { slug: string; version: number }[]
}

/** Pure helper — extract MCP ids from a bundle manifest (testable without DB). */
export function extractMcpServerIdsFromManifest(manifest: StoredBundleManifest): string[] {
  return (manifest.spec?.mcpServers ?? []).map(entryId)
}

/** Distinct MCP server ids from all published bundle versions and enabled connectors in the org. */
export async function listApprovedMcpServers(organizationId: string): Promise<ApprovedMcpEntry[]> {
  const versions = await prisma.bundleVersion.findMany({
    where: { organizationId, status: 'published' },
    include: { bundle: { select: { slug: true } } },
  })

  const byId = new Map<string, { slug: string; version: number }[]>()

  for (const v of versions) {
    const manifest = readStoredManifest(v.manifest, `bundleVersion ${v.id}`)
    for (const id of extractMcpServerIdsFromManifest(manifest)) {
      const list = byId.get(id) ?? []
      if (!list.some((b) => b.slug === v.bundle.slug && b.version === v.version)) {
        list.push({ slug: v.bundle.slug, version: v.version })
      }
      byId.set(id, list)
    }
  }
  // A connector granted directly is approved without any Bundle (ADR-0022).
  for (const c of await prisma.mcpServer.findMany({ where: { organizationId, status: 'enabled' }, select: { slug: true } })) {
    if (!byId.has(c.slug)) byId.set(c.slug, [])
  }

  return [...byId.entries()]
    .map(([mcpServerId, bundles]) => ({ mcpServerId, bundles }))
    .sort((a, b) => a.mcpServerId.localeCompare(b.mcpServerId))
}
