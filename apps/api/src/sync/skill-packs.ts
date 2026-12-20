import type { BundleManifest } from '@checkrail-ai/manifest-schema'
import { findPackByRef } from '../catalog/skill-pack-resolver.js'
import { prisma } from '../db.js'
import { env } from '../env.js'

export interface SkillPackDownload {
  skillPackId: string
  version: number
  contentHash: string
  downloadUrl: string
  byteSize: number
  entrypoint: string
}

/** Build a trusted SkillPack download URL from the configured API origin (never request headers). */
export function buildSkillPackDownloadUrl(versionId: string, baseOrigin: string = env.betterAuthUrl): string {
  const base = new URL(baseOrigin)
  return `${base.origin}/v1/skill-pack-versions/${encodeURIComponent(versionId)}/download`
}

/** Resolve published SkillPackVersion rows referenced by merged manifest. */
export async function resolveSkillPackDownloads(
  organizationId: string,
  mergedManifest: BundleManifest,
): Promise<SkillPackDownload[]> {
  const refs = mergedManifest.spec.skillPackRefs ?? []
  if (refs.length === 0) return []

  const downloads: SkillPackDownload[] = []

  for (const ref of refs) {
    const pack = await findPackByRef(organizationId, ref.skillPackId, { id: true, slug: true })
    if (!pack) continue

    const version = await prisma.skillPackVersion.findFirst({
      where: {
        skillPackId: pack.id,
        version: ref.version,
        status: 'published',
      },
    })
    if (!version) continue

    const downloadUrl = buildSkillPackDownloadUrl(version.id)

    downloads.push({
      skillPackId: pack.slug,
      version: version.version,
      contentHash: version.contentHash,
      downloadUrl,
      byteSize: version.byteSize,
      entrypoint: version.entrypoint,
    })
  }

  return downloads
}
