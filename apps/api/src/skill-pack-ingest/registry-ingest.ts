import { ingestFromGit, type GitSourceRef } from './git-clone.js'
import type { PackArchive } from './archive.js'
import { parseRegistryCoord, resolveRegistryGit, searchRegistry } from './registry-resolver.js'

export type { RegistryEntry } from './registry-resolver.js'
export {
  parseRegistryCoord,
  resolveRegistryGit,
  searchRegistry,
} from './registry-resolver.js'

/** Registry coord → clone repo + optional skill subfolder → validated archive. */
export async function ingestFromRegistry(
  coord: string,
  opts?: { organizationId?: string },
): Promise<{
  archive: PackArchive
  sourceRef: GitSourceRef & { coord: string; skill: string }
  siblings: string[]
}> {
  const parsed = parseRegistryCoord(coord)
  const { gitUrl, ref } = await resolveRegistryGit(parsed.repo)

  if (!parsed.skill) {
    const hints = await searchRegistry(parsed.repo)
    const examples = hints
      .slice(0, 5)
      .map((h) => h.coord)
      .join(', ')
    throw new Error(
      examples
        ? `repository "${parsed.repo}" contains multiple skills — use owner/repo@skill (e.g. ${examples})`
        : `repository "${parsed.repo}" requires owner/repo@skill (e.g. ${parsed.repo}@my-skill)`,
    )
  }

  const result = await ingestFromGit(gitUrl, ref, {
    skillName: parsed.skill,
    organizationId: opts?.organizationId,
    sourceKind: 'registry',
  })
  return {
    archive: result.archive,
    siblings: result.siblings,
    sourceRef: {
      ...result.sourceRef,
      coord: `${parsed.repo}@${parsed.skill}`,
      skill: parsed.skill,
    },
  }
}
