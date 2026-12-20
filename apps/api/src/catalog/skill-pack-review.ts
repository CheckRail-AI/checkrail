import { prisma } from '../db.js'
import { dependencyList } from './skill-pack-resolver.js'

type ArtifactStatus = 'draft' | 'pending_security' | 'approved' | 'published' | 'rejected'

/** The version that represents a dependency skill for review purposes. */
export interface DependencyCandidate {
  name: string
  packId: string
  slug: string
  versionId: string
  version: number
  status: ArtifactStatus
  /** Top-level pending review of that version, if one exists. */
  pendingReviewId: string | null
  /** Its own dependencies (skill names) — walked transitively. */
  dependencies: string[]
}

export interface DependencyReviewPlan {
  /** draft / rejected versions → become child review requests of the submission */
  toReview: DependencyCandidate[]
  /** already published or approved — nothing to review */
  covered: DependencyCandidate[]
  /** pending_security in a separate (top-level) review */
  pendingElsewhere: DependencyCandidate[]
  /** skill names with no catalog pack at all */
  missing: string[]
}

const STATUS_PREFERENCE: ArtifactStatus[] = ['published', 'approved', 'pending_security', 'draft', 'rejected']

/**
 * Pick the version that represents a pack for a dependency: the latest published,
 * else latest approved, else latest pending, else latest draft/rejected.
 * ponytail: a dependent cannot pin a dependency version; "latest usable" is the rule.
 */
export function chooseRepresentative<T extends { version: number; status: ArtifactStatus }>(
  versions: T[],
): T | null {
  for (const status of STATUS_PREFERENCE) {
    const matches = versions.filter((v) => v.status === status)
    if (matches.length > 0) return matches.reduce((a, b) => (a.version >= b.version ? a : b))
  }
  return null
}

/**
 * Pure transitive walk over dependency names (cycle-safe). `selfNames` are the names the
 * submitting version itself provides (its skill name and pack slug): a cycle back to the
 * submitter is not a missing dependency.
 */
export function planDependencyReviews(
  rootDependencies: string[],
  lookup: (name: string) => DependencyCandidate | null,
  selfNames: Iterable<string> = [],
): DependencyReviewPlan {
  const plan: DependencyReviewPlan = { toReview: [], covered: [], pendingElsewhere: [], missing: [] }
  const seen = new Set<string>(selfNames)
  const seenVersions = new Set<string>()
  const visit = (name: string) => {
    if (seen.has(name)) return
    seen.add(name)
    const c = lookup(name)
    if (!c) {
      plan.missing.push(name)
      return
    }
    // Two names (slug + skillName) can map to one version.
    if (seenVersions.has(c.versionId)) return
    seenVersions.add(c.versionId)
    if (c.status === 'published' || c.status === 'approved') plan.covered.push(c)
    else if (c.status === 'pending_security') plan.pendingElsewhere.push(c)
    else plan.toReview.push(c)
    // Covered versions were already reviewed with their own closure (or are published);
    // only walk into versions that still need a decision.
    if (c.status !== 'published' && c.status !== 'approved') {
      for (const dep of c.dependencies) visit(dep)
    }
  }
  for (const name of rootDependencies) visit(name)
  return plan
}

/** Build the name → candidate lookup from the org catalog (read-only). */
export async function loadDependencyLookup(
  organizationId: string,
  opts?: { excludeVersionId?: string },
): Promise<(name: string) => DependencyCandidate | null> {
  const packs = await prisma.skillPack.findMany({
    where: { organizationId, archivedAt: null },
    select: {
      id: true,
      slug: true,
      versions: {
        select: { id: true, version: true, status: true, skillName: true, dependencies: true },
      },
    },
    orderBy: { slug: 'asc' },
  })
  const pendingReviews = await prisma.reviewRequest.findMany({
    where: {
      organizationId,
      artifactType: 'skill_pack',
      status: 'pending',
      parentReviewRequestId: null,
      skillPackVersionId: { not: null },
    },
    select: { id: true, skillPackVersionId: true },
  })
  const pendingByVersion = new Map(pendingReviews.map((r) => [r.skillPackVersionId!, r.id]))

  // Two passes so resolution is deterministic: a pack's slug (the directory devices install
  // under) always wins over another pack's skillName alias.
  const bySlug = new Map<string, DependencyCandidate>()
  const byAlias = new Map<string, DependencyCandidate>()
  for (const pack of packs) {
    const versions = pack.versions.filter((v) => v.id !== opts?.excludeVersionId)
    const rep = chooseRepresentative(versions)
    if (!rep) continue
    const candidate: DependencyCandidate = {
      name: pack.slug,
      packId: pack.id,
      slug: pack.slug,
      versionId: rep.id,
      version: rep.version,
      status: rep.status,
      pendingReviewId: pendingByVersion.get(rep.id) ?? null,
      dependencies: dependencyList(rep.dependencies),
    }
    bySlug.set(pack.slug, candidate)
    for (const v of versions) {
      if (v.skillName && !byAlias.has(v.skillName)) byAlias.set(v.skillName, { ...candidate, name: v.skillName })
    }
  }
  return (name) => bySlug.get(name) ?? byAlias.get(name) ?? null
}
