import { prisma } from '../db.js'
import { env } from '../env.js'
import { getRiskReport, ReviewArtifactMissingError, severityOf } from './review-assistant.js'
import type { ReviewRequest } from '../generated/client.js'
import { refreshAiRisk, storedAiRisk, type AiRisk } from './ai-risk.js'
import type { RiskSeverity } from './risk-report.js'

// The security review queue, shared by GET /v1/review-requests and the CheckRail MCP
// Server's list_review_requests (ADR-0014): an agent triages exactly what the UI shows.

const QUEUE_BACKFILL_LIMIT = 10
/** TypeSafe calls per list load; each also spends the lister's AI rate-limit budget. */
const AI_RISK_BACKFILL_LIMIT = 3

const SEVERITY_RANK: Record<RiskSeverity, number> = { high: 0, medium: 1, low: 2, info: 3 }

/**
 * Triage order for pending rows: the most severe of the deterministic report and the
 * advisory TypeSafe signals (the request's own and its dependencies'), then the highest
 * signal, then oldest. Signals can pull a request up a band, never push it below its report.
 */
export function triageKey(
  severity: RiskSeverity | null,
  aiRisks: (AiRisk | null)[],
): [rank: number, score: number] {
  // Not assessed yet is not the same as safe: sort it with medium until its report lands.
  let rank = SEVERITY_RANK[severity ?? 'medium']
  let score = 0
  for (const risk of aiRisks) {
    if (!risk) continue
    if (risk.severity) rank = Math.min(rank, SEVERITY_RANK[risk.severity])
    score = Math.max(score, risk.score)
  }
  return [rank, score]
}

function aiRiskView(row: Pick<ReviewRequest, 'aiRisk'>) {
  const risk = storedAiRisk(row)
  return risk
    ? {
        severity: risk.severity,
        score: risk.score,
        signals: risk.signals,
        evidence: risk.evidence,
        coverage: risk.coverage,
        model: risk.model,
      }
    : null
}

/**
 * Members who can review at all: active, with `security` or `admin` (an org
 * owner/admin is a product admin, see resolveProductRoles).
 */
export async function countReviewers(organizationId: string): Promise<number> {
  const [members, assignments] = await Promise.all([
    prisma.member.findMany({ where: { organizationId, active: true }, select: { id: true, role: true } }),
    prisma.productRoleAssignment.findMany({
      where: { organizationId, role: { in: ['security', 'admin'] } },
      select: { memberId: true },
    }),
  ])
  const assigned = new Set(assignments.map((a) => a.memberId))
  return members.filter((m) => m.role === 'owner' || m.role === 'admin' || assigned.has(m.id)).length
}

export async function listReviewQueue(
  organizationId: string,
  options: {
    status?: 'pending' | 'approved' | 'rejected' | 'all'
    type?: 'bundle' | 'skill_pack' | 'connector' | 'all'
    includeChildren?: boolean
    /** The lister; when set, missing TypeSafe risk signals are backfilled on their behalf. */
    memberId?: string
  } = {},
) {
  const { status = 'pending', type = 'all', includeChildren = false } = options

  // Task 19: dependency reviews are children of the submission that pulled them in and are
  // shown inside it, not as separate queue rows.
  const rows = await prisma.reviewRequest.findMany({
    where: {
      organizationId,
      ...(status === 'all' ? {} : { status }),
      ...(type === 'all' ? {} : { artifactType: type }),
      ...(includeChildren ? {} : { parentReviewRequestId: null }),
    },
    orderBy: { createdAt: 'asc' },
  })

  // Deterministic severity chips: backfill reports for pending rows that have none yet.
  // Capped per request so a large queue can't turn one list call into minutes of zip reads;
  // remaining rows fill in on later loads (or when opened).
  let backfillBudget = QUEUE_BACKFILL_LIMIT
  for (const row of rows) {
    if (row.status === 'pending' && !row.riskReport && backfillBudget-- > 0) {
      await getRiskReport(row).catch((err) => {
        console.warn(`[review] risk report failed for ${row.id}:`, err instanceof Error ? err.message : err)
      })
    }
  }

  const children = await prisma.reviewRequest.findMany({
    where: { parentReviewRequestId: { in: rows.map((r) => r.id) } },
    orderBy: { createdAt: 'asc' },
  })

  // Advisory TypeSafe signals for SkillPack reviews (dependencies too: a risky dependency
  // raises its parent). Best effort; AI off or failing leaves the deterministic order.
  if (options.memberId) {
    const missing = [...rows, ...children]
      .filter((r) => r.status === 'pending' && r.artifactType === 'skill_pack' && !storedAiRisk(r))
      .slice(0, AI_RISK_BACKFILL_LIMIT)
    await Promise.all(
      missing.map((r) =>
        refreshAiRisk(r, options.memberId!).catch((err) => {
          console.warn(`[review] AI risk failed for ${r.id}:`, err instanceof Error ? err.message : err)
        }),
      ),
    )
  }

  const childrenByParent = new Map<string, typeof children>()
  for (const child of children) {
    const list = childrenByParent.get(child.parentReviewRequestId!) ?? []
    list.push(child)
    childrenByParent.set(child.parentReviewRequestId!, list)
  }

  const bundleVersionIds = [...new Set(rows.map((r) => r.bundleVersionId).filter(Boolean) as string[])]
  const skillVersionIds = [
    ...new Set([...rows, ...children].map((r) => r.skillPackVersionId).filter(Boolean) as string[]),
  ]

  const connectorIds = [...new Set(rows.map((r) => r.mcpServerId).filter(Boolean) as string[])]
  const connectors = await prisma.mcpServer.findMany({
    where: { id: { in: connectorIds }, organizationId },
    select: { id: true, slug: true, name: true, status: true, url: true, createdByActorType: true },
  })
  const connectorById = new Map(connectors.map((c) => [c.id, c]))
  const [bundleVersions, skillVersions] = await Promise.all([
    prisma.bundleVersion.findMany({
      where: { id: { in: bundleVersionIds }, organizationId },
      include: { bundle: { select: { slug: true, displayName: true } } },
    }),
    prisma.skillPackVersion.findMany({
      where: { id: { in: skillVersionIds } },
      include: { skillPack: { select: { slug: true, displayName: true } } },
    }),
  ])
  const bundleVersionById = new Map(bundleVersions.map((v) => [v.id, v]))
  const skillVersionById = new Map(skillVersions.map((v) => [v.id, v]))

  const submitterIds = [...new Set(rows.map((r) => r.submittedByMemberId))]
  const submitters = await prisma.member.findMany({
    where: { id: { in: submitterIds } },
    include: { user: { select: { email: true, name: true } } },
  })
  const submitterById = new Map(submitters.map((m) => [m.id, m]))

  const keyOf = new Map(
    rows.map((r) => [r.id, triageKey(severityOf(r), [r, ...(childrenByParent.get(r.id) ?? [])].map(storedAiRisk))]),
  )
  const ordered = [...rows].sort((a, b) => {
    // Pending first, in triage order; decided rows keep submission order after them.
    if (a.status !== 'pending' || b.status !== 'pending') {
      return Number(a.status !== 'pending') - Number(b.status !== 'pending')
    }
    const [ra, sa] = keyOf.get(a.id)!
    const [rb, sb] = keyOf.get(b.id)!
    return ra - rb || sb - sa // Array.sort is stable: equal keys stay oldest first
  })

  return {
    // The solo-reviewer exception applies (ADR-0014 addendum): the UI asks for a note on self-review.
    soloReviewer: (await countReviewers(organizationId)) === 1,
    reviewRequests: ordered.map((r) => {
      const bundleVersion = r.bundleVersionId ? bundleVersionById.get(r.bundleVersionId) : null
      const skillVersion = r.skillPackVersionId ? skillVersionById.get(r.skillPackVersionId) : null
      const submitter = submitterById.get(r.submittedByMemberId)
      const { riskReport: _riskReport, aiSummary: _aiSummary, aiRisk: _aiRisk, ...rest } = r
      return {
        ...rest,
        severity: severityOf(r),
        aiRisk: aiRiskView(r),
        bundle: bundleVersion?.bundle ?? null,
        bundleVersion: bundleVersion
          ? { id: bundleVersion.id, version: bundleVersion.version, status: bundleVersion.status }
          : null,
        skillPack: skillVersion?.skillPack ?? null,
        skillPackVersion: skillVersion
          ? { id: skillVersion.id, version: skillVersion.version, status: skillVersion.status }
          : null,
        connector: r.mcpServerId ? (connectorById.get(r.mcpServerId) ?? null) : null,
        submittedBy: submitter ? { email: submitter.user.email, name: submitter.user.name } : null,
        dependencyReviews: (childrenByParent.get(r.id) ?? []).map((child) => {
          const v = child.skillPackVersionId ? skillVersionById.get(child.skillPackVersionId) : null
          return {
            id: child.id,
            status: child.status,
            severity: severityOf(child),
            aiRisk: aiRiskView(child),
            skillPack: v?.skillPack ?? null,
            skillPackVersion: v ? { id: v.id, version: v.version, status: v.status } : null,
          }
        }),
      }
    }),
  }
}

/** ADR-0014: a plain deep link into the admin UI — never a credential. Approval happens there. */
export function reviewDeepLink(reviewRequestId: string): string {
  return `${env.adminOrigin}/review/${encodeURIComponent(reviewRequestId)}?from=mcp`
}

/**
 * What a reviewer's Agent Client may read about one request: the deterministic risk
 * report (authoritative), advisory TypeSafe signals for SkillPacks, and the deep link
 * to decide in the browser. Null when the request is not in this org.
 */
export async function getReviewBrief(organizationId: string, reviewRequestId: string, memberId: string) {
  const request = await prisma.reviewRequest.findFirst({ where: { id: reviewRequestId, organizationId } })
  if (!request) return null
  let risk
  try {
    risk = await getRiskReport(request)
  } catch (err) {
    if (err instanceof ReviewArtifactMissingError) return null
    throw err
  }
  const connector = request.mcpServerId
    ? await prisma.mcpServer.findFirst({
        where: { id: request.mcpServerId, organizationId },
        select: { id: true, slug: true, name: true, status: true, url: true, createdByActorType: true },
      })
    : null
  const [bundleVersion, skillPackVersion] = await Promise.all([
    request.bundleVersionId
      ? prisma.bundleVersion.findFirst({
          where: { id: request.bundleVersionId, organizationId },
          select: { id: true, version: true, status: true, bundle: { select: { slug: true, displayName: true } } },
        })
      : null,
    request.skillPackVersionId
      ? prisma.skillPackVersion.findUnique({
          where: { id: request.skillPackVersionId },
          select: { id: true, version: true, status: true, skillPack: { select: { slug: true, displayName: true } } },
        })
      : null,
  ])
  await refreshAiRisk(request, memberId).catch((err) => {
    console.warn(`[review] AI risk failed for ${request.id}:`, err instanceof Error ? err.message : err)
  })
  return {
    reviewRequest: {
      id: request.id,
      status: request.status,
      artifactType: request.artifactType,
      parentReviewRequestId: request.parentReviewRequestId,
      createdAt: request.createdAt,
      decidedAt: request.decidedAt,
    },
    bundleVersion,
    skillPackVersion,
    connector,
    riskReport: risk.report,
    frozen: risk.frozen,
    // Advisory TypeSafe signals (SkillPacks only): never lowers riskReport.
    aiRisk: aiRiskView(request),
    reviewUrl: reviewDeepLink(request.id),
  }
}
