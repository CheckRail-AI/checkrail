import { readStoredManifest } from '@checkrail-ai/manifest-schema'
import { prisma } from '../db.js'
import type { Prisma, ReviewRequest } from '../generated/client.js'
import { audit } from '../lib/audit.js'
import { AiRedactionError, assertAiInputSafe } from '../lib/ai/index.js'
import { readBlob } from '../lib/blob-store.js'
import { listZipFileInfo, parseSkillMeta, readZipTextEntries, SKILL_MD } from '../skill-pack-ingest/index.js'
import { loadDependencyLookup, planDependencyReviews } from '../catalog/skill-pack-review.js'
import { dependencyList } from '../catalog/skill-pack-resolver.js'
import { connectorRiskReport } from '../lib/connector-review.js'
import { curatedSkillPin } from '../marketplace/catalog.js'
import {
  type DependencyReviewState,
  buildBundleRiskReport,
  buildSkillPackRiskReport,
  canonicalJson,
  isScriptLike,
  type BlastRadius,
  type RiskReport,
  type RiskSeverity,
} from './risk-report.js'

/** Per-file cap when reading SKILL.md / scripts for the report. */
const TEXT_READ_MAX_BYTES = 256 * 1024
const KEYCHAIN_REF = /\$\{KEYCHAIN:[^}]+\}/g

export class ReviewArtifactMissingError extends Error {}

// ---------------------------------------------------------------------------
// Risk report
// ---------------------------------------------------------------------------

/** Devices that would receive a new version of this bundle: its current assignments, else its planned audience. */
export async function countBundleBlastRadius(
  organizationId: string,
  bundleId: string,
): Promise<BlastRadius> {
  const bundle = await prisma.bundle.findFirst({
    where: { id: bundleId, organizationId },
    select: { audience: true, versions: { select: { id: true } } },
  })
  const assignments = await prisma.syncAssignment.findMany({
    where: { organizationId, bundleVersionId: { in: (bundle?.versions ?? []).map((v) => v.id) } },
    select: { targetType: true, targetId: true },
  })
  // Not live yet: report who it is planned for, so the reviewer sees the reach before anyone has it.
  if (assignments.length === 0) {
    const plan = bundle?.audience as { allMembers?: boolean; teamIds?: string[] } | null | undefined
    if (plan?.allMembers) assignments.push({ targetType: 'all_members', targetId: null })
    else for (const targetId of plan?.teamIds ?? []) assignments.push({ targetType: 'team', targetId })
  }
  if (assignments.length === 0) return { assignmentCount: 0, memberCount: 0, deviceCount: 0 }

  const allMembers = assignments.some((a) => a.targetType === 'all_members')
  const teamIds = [
    ...new Set(assignments.filter((a) => a.targetType === 'team' && a.targetId).map((a) => a.targetId!)),
  ]

  let memberWhere: Prisma.MemberWhereInput
  if (allMembers) {
    memberWhere = { organizationId, active: true }
  } else {
    const teamUsers = await prisma.teamMember.findMany({
      where: { teamId: { in: teamIds }, team: { organizationId } },
      select: { userId: true },
    })
    memberWhere = {
      organizationId,
      active: true,
      userId: { in: [...new Set(teamUsers.map((t) => t.userId))] },
    }
  }

  const members = await prisma.member.findMany({ where: memberWhere, select: { id: true } })
  const deviceCount =
    members.length === 0
      ? 0
      : await prisma.device.count({
          where: { organizationId, revokedAt: null, memberId: { in: members.map((m) => m.id) } },
        })
  return { assignmentCount: assignments.length, memberCount: members.length, deviceCount }
}

async function readPackForReport(blobKey: string, label: string) {
  let bytes: Buffer
  try {
    bytes = await readBlob(blobKey)
  } catch {
    throw new ReviewArtifactMissingError(`${label} skill pack archive missing`)
  }
  const files = await listZipFileInfo(bytes)
  const textPaths = files.filter((f) => f.path === SKILL_MD || isScriptLike(f)).map((f) => f.path)
  const texts = await readZipTextEntries(bytes, textPaths, TEXT_READ_MAX_BYTES)
  return { files, texts }
}

export interface PackText {
  path: string
  text: string
  /** Only the first part fit (file larger than the per-file read cap). */
  truncated: boolean
}

export interface PackTexts {
  files: PackText[]
  /** Files the AI did not see, and why — shown to the reviewer as unreviewed. */
  skipped: { path: string; reason: 'binary' | 'secret' | 'over_budget' }[]
}

/**
 * Every file in a pack as text for AI review: SKILL.md, then scripts, then the rest by
 * path. Binary files, files holding secret material (they would fail the redaction
 * guard for the whole request), and whatever is past `budgetChars` are listed as skipped.
 * ${KEYCHAIN:…} references are masked.
 */
export async function readPackTexts(blobKey: string, budgetChars: number): Promise<PackTexts> {
  let bytes: Buffer
  try {
    bytes = await readBlob(blobKey)
  } catch {
    throw new ReviewArtifactMissingError('skill pack archive missing')
  }
  const infos = await listZipFileInfo(bytes)
  const rank = (f: (typeof infos)[number]) => (f.path === SKILL_MD ? 0 : isScriptLike(f) ? 1 : 2)
  infos.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path))
  const raw = await readZipTextEntries(bytes, infos.map((f) => f.path), TEXT_READ_MAX_BYTES)

  const out: PackTexts = { files: [], skipped: [] }
  let budget = budgetChars
  for (const info of infos) {
    const rawText = raw.get(info.path)
    if (rawText === undefined || rawText.includes('\u0000')) {
      out.skipped.push({ path: info.path, reason: 'binary' })
      continue
    }
    const text = rawText.replace(KEYCHAIN_REF, '[keychain-ref]')
    try {
      assertAiInputSafe({ text })
    } catch (err) {
      if (!(err instanceof AiRedactionError)) throw err
      out.skipped.push({ path: info.path, reason: 'secret' })
      continue
    }
    if (text.length > budget) {
      out.skipped.push({ path: info.path, reason: 'over_budget' })
      continue
    }
    budget -= text.length
    out.files.push({
      path: info.path,
      text,
      truncated: info.size > TEXT_READ_MAX_BYTES,
    })
  }
  return out
}

/** Child (dependency) reviews of a request with their versions — read-only. */
export async function loadDependencyReviews(request: Pick<ReviewRequest, 'id'>) {
  return prisma.reviewRequest.findMany({
    where: { parentReviewRequestId: request.id },
    include: {
      skillPackVersion: {
        include: { skillPack: { select: { id: true, slug: true, displayName: true } } },
      },
    },
    orderBy: { createdAt: 'asc' },
  })
}

/**
 * Dependency coverage for a top-level SkillPack review (task 19): children reviewed
 * together (with their own report severity), plus live catalog state for the rest.
 * Child requests get no dependency findings — their parent's closure already covers them.
 */
async function dependencyStates(
  request: ReviewRequest,
  version: { id: string; dependencies: unknown; skillName: string | null; skillPack: { slug: string } },
  skillMd: string,
): Promise<DependencyReviewState[] | undefined> {
  if (request.parentReviewRequestId) return undefined
  const names = dependencyList(version.dependencies)
  const selfNames = new Set([version.skillPack.slug, ...(version.skillName ? [version.skillName] : [])])
  const mentions = parseSkillMeta(skillMd, version.skillName ?? version.skillPack.slug).mentions.filter(
    (m) => !selfNames.has(m),
  )
  const children = await loadDependencyReviews(request)
  if (names.length === 0 && children.length === 0 && mentions.length === 0) return undefined

  const states: DependencyReviewState[] = []
  const coveredNames = new Set<string>()
  for (const child of children) {
    const v = child.skillPackVersion
    if (!v) continue
    const name = v.skillName ?? v.skillPack.slug
    coveredNames.add(name)
    coveredNames.add(v.skillPack.slug)
    // Children have no children: this recursion is one level deep.
    const { report } = await getRiskReport(child)
    states.push({ name, slug: v.skillPack.slug, version: v.version, state: 'reviewed_together', severity: report.severity })
  }
  const lookup = await loadDependencyLookup(request.organizationId, { excludeVersionId: version.id })
  const plan = planDependencyReviews(names.filter((n) => !coveredNames.has(n)), lookup, selfNames)
  for (const c of plan.covered) {
    states.push({ name: c.name, slug: c.slug, version: c.version, state: c.status === 'published' ? 'published' : 'approved' })
  }
  for (const c of plan.pendingElsewhere) {
    states.push({ name: c.name, slug: c.slug, version: c.version, state: 'pending_elsewhere' })
  }
  // In the catalog but a draft/rejected outside this review (e.g. rejected via another
  // parent after this submission): the reviewer cannot see it here.
  for (const c of plan.toReview) states.push({ name: c.name, slug: c.slug, version: c.version, state: 'unreviewed' })
  for (const n of plan.missing) states.push({ name: n, slug: null, version: null, state: 'missing' })
  // Mentions the editor did not keep as dependencies stay visible in the frozen report.
  for (const m of mentions) {
    if (!names.includes(m)) states.push({ name: m, slug: null, version: null, state: 'untracked_mention' })
  }
  return states
}

/** Compute the report from the artifact as it exists right now. Pure given DB + blob state. */
export async function computeRiskReport(request: ReviewRequest): Promise<RiskReport> {
  if (request.artifactType === 'connector') {
    const connector = request.mcpServerId
      ? await prisma.mcpServer.findFirst({ where: { id: request.mcpServerId, organizationId: request.organizationId } })
      : null
    if (!connector) throw new ReviewArtifactMissingError('connector missing')
    return connectorRiskReport(connector)
  }
  if (request.artifactType === 'skill_pack' && request.skillPackVersionId) {
    const version = await prisma.skillPackVersion.findUnique({
      where: { id: request.skillPackVersionId },
      include: { skillPack: { select: { slug: true } } },
    })
    if (!version) throw new ReviewArtifactMissingError('skill pack version missing')
    const previous = await prisma.skillPackVersion.findFirst({
      where: { skillPackId: version.skillPackId, version: { lt: version.version }, status: 'published' },
      orderBy: { version: 'desc' },
    })
    const current = await readPackForReport(version.blobKey, 'current')
    const prev = previous ? await readPackForReport(previous.blobKey, 'previous published') : null
    return buildSkillPackRiskReport({
      contentHash: version.contentHash,
      files: current.files,
      texts: current.texts,
      previous:
        previous && prev
          ? { version: previous.version, contentHash: previous.contentHash, ...prev }
          : null,
      dependencies: await dependencyStates(request, version, current.texts.get(SKILL_MD) ?? ''),
      ...curatedSkillPin(version.source, version.sourceRef),
    })
  }

  if (!request.bundleVersionId) throw new ReviewArtifactMissingError('bundle version missing')
  const version = await prisma.bundleVersion.findFirst({
    where: { id: request.bundleVersionId, organizationId: request.organizationId },
  })
  if (!version) throw new ReviewArtifactMissingError('bundle version missing')
  const [previous, blastRadius] = await Promise.all([
    prisma.bundleVersion.findFirst({
      where: { bundleId: version.bundleId, version: { lt: version.version }, status: 'published' },
      orderBy: { version: 'desc' },
    }),
    countBundleBlastRadius(request.organizationId, version.bundleId),
  ])
  const connectors = await prisma.mcpServer.findMany({
    where: { organizationId: request.organizationId },
    select: { slug: true, status: true },
  })
  return buildBundleRiskReport({
    manifest: readStoredManifest(version.manifest, `bundleVersion ${version.id}`),
    previous: previous
      ? { version: previous.version, manifest: readStoredManifest(previous.manifest, `bundleVersion ${previous.id}`) }
      : null,
    blastRadius,
    connectorStatus: Object.fromEntries(connectors.map((c) => [c.slug, c.status])),
  })
}

/**
 * Pending requests: recompute and persist when the result changed (content edit,
 * new baseline, assignment churn). The decision path persists one last time, so
 * decided requests keep a frozen snapshot of what the reviewer saw.
 */
export async function getRiskReport(
  request: ReviewRequest,
): Promise<{ report: RiskReport; frozen: boolean }> {
  const stored = request.riskReport as unknown as RiskReport | null
  if (request.status !== 'pending') {
    if (stored) return { report: stored, frozen: true }
    // Decided before task 16: nothing was shown, so compute live and don't pass it off as a snapshot.
    return { report: await computeRiskReport(request), frozen: false }
  }

  const report = await computeRiskReport(request)
  if (!stored || canonicalJson(stored) !== canonicalJson(report)) {
    // Guarded on pending so a concurrent decision's frozen snapshot is never overwritten.
    const { count } = await prisma.reviewRequest.updateMany({
      where: { id: request.id, status: 'pending' },
      data: { riskReport: report as unknown as Prisma.InputJsonValue },
    })
    if (count > 0) request.riskReport = report as unknown as Prisma.JsonValue
  }
  return { report, frozen: false }
}

export function severityOf(request: Pick<ReviewRequest, 'riskReport'>): RiskSeverity | null {
  const report = request.riskReport as { severity?: RiskSeverity } | null
  return report?.severity ?? null
}
