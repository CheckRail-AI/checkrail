import type { SkillPackResolver } from '@checkrail-ai/manifest-schema'
import { prisma } from '../db.js'

/**
 * The SkillPack a `skillPackRefs[].skillPackId` means: an exact id wins, then the
 * slug (unique per org). One deterministic answer for validate, submit, publish
 * and sync — `OR: [id, slug]` + findFirst could pick different packs in each.
 */
export async function findPackByRef<S extends Record<string, boolean>>(
  organizationId: string,
  ref: string,
  select: S,
) {
  return (
    (await prisma.skillPack.findFirst({ where: { organizationId, id: ref }, select })) ??
    (await prisma.skillPack.findFirst({ where: { organizationId, slug: ref }, select }))
  )
}

/**
 * Org-scoped SkillPack resolver; rejects archived packs with `archived` status and
 * returns skillName + dependencies so validateBundle can enforce closure (ADR-0016).
 */
export function makeSkillPackResolver(organizationId: string): SkillPackResolver {
  return async (skillPackId, version) => {
    const pack = await findPackByRef(organizationId, skillPackId, { id: true, slug: true, archivedAt: true })
    if (!pack) return null
    if (pack.archivedAt) return 'archived'
    const packVersion = await prisma.skillPackVersion.findUnique({
      where: { skillPackId_version: { skillPackId: pack.id, version } },
      select: { status: true, skillName: true, dependencies: true },
    })
    if (!packVersion) return null
    return {
      status: packVersion.status,
      slug: pack.slug,
      skillName: packVersion.skillName ?? pack.slug,
      dependencies: dependencyList(packVersion.dependencies),
    }
  }
}

/** Prisma Json → string[] (defensive: column default is `[]`). */
export function dependencyList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}
