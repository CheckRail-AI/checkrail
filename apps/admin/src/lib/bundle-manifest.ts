export interface ManifestSummary {
  mcpCount: number
  skillPackRefCount: number
  clientTargets: string[]
}

export function summarizeManifest(manifest: unknown): ManifestSummary {
  const spec = (
    manifest as {
      spec?: { mcpServers?: unknown[]; skillPackRefs?: unknown[]; clientTargets?: string[] }
    }
  )?.spec
  return {
    mcpCount: spec?.mcpServers?.length ?? 0,
    skillPackRefCount: spec?.skillPackRefs?.length ?? 0,
    clientTargets: spec?.clientTargets ?? [],
  }
}

export function formatManifestSummary(summary: ManifestSummary): string {
  const parts = [`${summary.mcpCount} MCP`, `${summary.skillPackRefCount} skill pack${summary.skillPackRefCount === 1 ? '' : 's'}`]
  if (summary.clientTargets.length > 0) parts.push(summary.clientTargets.join(', '))
  return parts.join(' · ')
}
