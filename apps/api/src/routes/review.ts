import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { prisma } from '../db.js'
import type { ReviewRequest } from '../generated/client.js'
import { memberActor, publishBundleVersion, submitBundleForReview, withAuthoring } from '../catalog/authoring.js'
import { audit } from '../lib/audit.js'
import { revokeUnassignedLinkedAccounts } from '../lib/linked-accounts.js'
import { requireMember, requireProductRole } from '../middleware/session.js'
import { getRiskReport, ReviewArtifactMissingError } from '../review/review-assistant.js'
import { countReviewers, listReviewQueue } from '../review/queue.js'
import { refreshAiRisk, storedAiRisk } from '../review/ai-risk.js'

export const review = new Hono()

review.use('/v1/review-requests', requireMember())
review.use('/v1/review-requests/*', requireMember())
review.use('/v1/bundle-versions/*', requireMember())

// Editor submits a draft (or rejected) bundle version for security review.
review.post('/v1/review-requests', requireProductRole('editor'), async (c) => {
  const parsed = z
    .object({ bundleVersionId: z.string().min(1) })
    .safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const result = await withAuthoring(() =>
    submitBundleForReview(memberActor(c.get('member')), parsed.data.bundleVersionId),
  )
  if ('error' in result) return c.json(result.error, result.status)
  return c.json(result.value, 201)
})

const queueQuery = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'all']).default('pending'),
  type: z.enum(['bundle', 'skill_pack', 'connector', 'all']).default('all'),
  includeChildren: z.literal('1').optional(),
})

// Security queue.
review.get('/v1/review-requests', requireProductRole('security'), async (c) => {
  const parsed = queueQuery.safeParse(c.req.query())
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const { status, type, includeChildren } = parsed.data
  const ctx = c.get('member')
  return c.json(
    await listReviewQueue(ctx.organizationId, {
      status,
      type,
      includeChildren: includeChildren === '1',
      memberId: ctx.memberId,
    }),
  )
})

// --- Task 16: deterministic risk report + advisory TypeSafe signals -----------
// None of these handlers touch status or decision fields. Approval stays below.

async function loadRequest(c: Context) {
  const ctx = c.get('member')
  return prisma.reviewRequest.findFirst({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
  })
}

function artifactMissing(c: Context, err: unknown) {
  if (err instanceof ReviewArtifactMissingError) {
    return c.json({ error: 'not_found', detail: err.message }, 404)
  }
  throw err
}

review.get(
  '/v1/review-requests/:id/risk-report',
  requireProductRole('security'),
  async (c) => {
    const request = await loadRequest(c)
    if (!request) return c.json({ error: 'not_found' }, 404)
    try {
      const { report, frozen } = await getRiskReport(request)
      // Advisory TypeSafe signals (SkillPacks): shown beside the report, never merged into it.
      const aiRisk = await refreshAiRisk(request, c.get('member').memberId).catch((err) => {
        console.warn(`[review] AI risk failed for ${request.id}:`, err instanceof Error ? err.message : err)
        return storedAiRisk(request)
      })
      return c.json({ riskReport: report, frozen, aiRisk })
    } catch (err) {
      return artifactMissing(c, err)
    }
  },
)

/** Persist the current risk report on the request and describe it for the decision audit row. */
async function snapshotShownToReviewer(request: ReviewRequest) {
  try {
    const { report } = await getRiskReport(request)
    return { riskReportContentHash: report.contentHash, riskSeverity: report.severity }
  } catch (err) {
    console.warn(`[review] snapshot failed for ${request.id}:`, err instanceof Error ? err.message : err)
    return null
  }
}

/**
 * Four-eyes contributor check: true if `memberId` submitted, authored, or edited
 * this review's artifact (or any child SkillPack reviewed with it). Checks both
 * persisted contributor columns and AuditLog so legacy rows and connector edits
 * are covered alike.
 */
async function isContributorToReview(
  organizationId: string,
  memberId: string,
  request: ReviewRequest,
  children: ReviewRequest[],
  connector: { id: string; slug: string; createdByMemberId: string | null; contributorMemberIds: string[] } | null,
): Promise<boolean> {
  if (request.submittedByMemberId === memberId) return true
  if (children.some((child) => child.submittedByMemberId === memberId)) return true

  if (request.bundleVersionId) {
    const bundleVersion = await prisma.bundleVersion.findFirst({
      where: { id: request.bundleVersionId, organizationId },
      select: { createdByMemberId: true, contributorMemberIds: true },
    })
    if (
      bundleVersion &&
      (bundleVersion.createdByMemberId === memberId || bundleVersion.contributorMemberIds.includes(memberId))
    ) {
      return true
    }
    const bundleEdit = await prisma.auditLog.findFirst({
      where: {
        organizationId,
        actorMemberId: memberId,
        targetType: 'bundle_version',
        targetId: request.bundleVersionId,
        action: { in: ['bundle_version.create', 'bundle_version.update', 'bundle_version.submit_review'] },
      },
      select: { id: true },
    })
    if (bundleEdit) return true
  }

  const skillPackVersionIds = [
    ...(request.skillPackVersionId ? [request.skillPackVersionId] : []),
    ...children.flatMap((child) => (child.skillPackVersionId ? [child.skillPackVersionId] : [])),
  ]
  if (skillPackVersionIds.length > 0) {
    const skillVersions = await prisma.skillPackVersion.findMany({
      where: { id: { in: skillPackVersionIds }, skillPack: { organizationId } },
      select: { createdByMemberId: true, contributorMemberIds: true },
    })
    if (
      skillVersions.some(
        (v) => v.createdByMemberId === memberId || v.contributorMemberIds.includes(memberId),
      )
    ) {
      return true
    }
    const skillEdit = await prisma.auditLog.findFirst({
      where: {
        organizationId,
        actorMemberId: memberId,
        targetType: 'skill_pack_version',
        targetId: { in: skillPackVersionIds },
        action: {
          in: [
            'skill_pack_version.create',
            'skill_pack_version.update',
            'skill_pack_version.import_dependencies',
            'skill_pack_version.submit_review',
          ],
        },
      },
      select: { id: true },
    })
    if (skillEdit) return true
  }

  if (connector) {
    if (
      connector.createdByMemberId === memberId ||
      connector.contributorMemberIds.includes(memberId)
    ) {
      return true
    }
    const connectorEdit = await prisma.auditLog.findFirst({
      where: {
        organizationId,
        actorMemberId: memberId,
        targetType: 'mcp_server',
        targetId: connector.slug,
        action: {
          in: [
            'connector.create',
            'connector.update',
            'connector.headers.save',
            'connector.headers.delete',
            'review.submit',
          ],
        },
      },
      select: { id: true },
    })
    if (connectorEdit) return true
  }

  return false
}

async function decide(c: Context, decision: 'approved' | 'rejected') {
  const ctx = c.get('member')
  const body = await c.req.json().catch(() => ({}))
  const note = typeof body?.note === 'string' && body.note.trim() ? body.note.slice(0, 2000) : null
  if (decision === 'rejected' && !note) {
    return c.json({ error: 'invalid_request', detail: 'rejection requires a note' }, 400)
  }

  const request = await prisma.reviewRequest.findFirst({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
  })
  if (!request) return c.json({ error: 'not_found' }, 404)
  if (request.status !== 'pending') {
    return c.json({ error: 'invalid_state', detail: `already ${request.status}` }, 409)
  }
  // Task 19: a dependency review is decided with the submission that pulled it in.
  if (request.parentReviewRequestId) {
    return c.json(
      {
        error: 'decided_with_parent',
        detail: 'this dependency is reviewed together with its parent request',
        parentReviewRequestId: request.parentReviewRequestId,
      },
      409,
    )
  }

  const [connector, children] = await Promise.all([
    request.mcpServerId
      ? prisma.mcpServer.findFirst({ where: { id: request.mcpServerId, organizationId: ctx.organizationId } })
      : null,
    prisma.reviewRequest.findMany({
      where: { parentReviewRequestId: request.id, status: 'pending' },
    }),
  ])

  // Four-eyes, except while nobody else could review: the solo-reviewer exception
  // (ADR-0014 addendum). It needs a note and is flagged in the audit row; it switches
  // itself off the moment a second security/admin member exists.
  // Four-eyes covers every contributor (author, editor, submitter) across the artifact
  // and any child SkillPack reviews decided with it.
  let selfApproved = false
  if (await isContributorToReview(ctx.organizationId, ctx.memberId, request, children, connector)) {
    const solo = (await countReviewers(ctx.organizationId)) === 1
    if (!solo) {
      return c.json({ error: 'forbidden', detail: 'cannot review your own submission' }, 403)
    }
    if (!note) {
      return c.json(
        { error: 'note_required', detail: 'you are the only reviewer — add a note to decide your own submission' },
        400,
      )
    }
    selfApproved = true
  }

  const target =
    request.artifactType === 'skill_pack' && request.skillPackVersionId
      ? { type: 'skill_pack_version', id: request.skillPackVersionId }
      : request.artifactType === 'connector' && connector
        ? { type: 'mcp_server', id: connector.id }
        : request.bundleVersionId
          ? { type: 'bundle_version', id: request.bundleVersionId }
          : null
  if (!target) return c.json({ error: 'invalid_state', detail: 'missing artifact' }, 409)

  // Freeze what the reviewer was shown (task 16). Never blocks the decision.
  const shown = await snapshotShownToReviewer(request)
  // "Send back" (Review) is a rejection the submitter is expected to fix and resubmit.
  const sendBack = decision === 'rejected' && body?.sendBack === true
  const auditMetadata = { ...(note ? { note } : {}), shown, ...(selfApproved ? { selfApproved: true } : {}), ...(sendBack ? { sendBack: true } : {}) }

  // One decision covers the whole group: the artifact plus every SkillPack reviewed
  // with it (SkillPack dependencies, or the unpublished SkillPacks a bundle references).
  const childrenShown = []
  for (const child of children) childrenShown.push({ id: child.id, shown: await snapshotShownToReviewer(child) })
  const decisionData = {
    status: decision,
    decidedByMemberId: ctx.memberId,
    decisionNote: note,
    decidedAt: new Date(),
  }
  // Every write is guarded on the state the reviewer saw: a version that moved on
  // (e.g. approved + published through another review) is never flipped back.
  // Only the winning concurrent decision updates the artifact and writes AuditLog.
  const decidedChildren = await prisma.$transaction(async (tx) => {
    const reviewUpdate = await tx.reviewRequest.updateMany({
      where: { id: request.id, status: 'pending' },
      data: decisionData,
    })
    if (reviewUpdate.count !== 1) return null

    if (target.type === 'skill_pack_version') {
      await tx.skillPackVersion.updateMany({
        where: { id: target.id, status: 'pending_security' },
        data: { status: decision },
      })
    } else if (target.type === 'mcp_server') {
      // Approving a connector enables it; rejecting sends it back to draft.
      await tx.mcpServer.updateMany({
        where: { id: target.id, status: 'in_review' },
        data: decision === 'approved' ? { status: 'enabled', enabledAt: new Date() } : { status: 'draft' },
      })
    } else {
      await tx.bundleVersion.updateMany({
        where: { id: target.id, status: 'pending_security' },
        data: { status: decision },
      })
    }

    const updatedChildren: typeof children = []
    for (const child of children) {
      const childUpdate = await tx.reviewRequest.updateMany({
        where: { id: child.id, status: 'pending' },
        data: decisionData,
      })
      if (childUpdate.count !== 1) continue
      updatedChildren.push(child)
      if (child.skillPackVersionId) {
        await tx.skillPackVersion.updateMany({
          where: { id: child.skillPackVersionId, status: 'pending_security' },
          data: { status: decision },
        })
      }
    }
    return updatedChildren
  })
  if (!decidedChildren) {
    return c.json({ error: 'invalid_state', detail: 'review request already decided' }, 409)
  }
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: `review.${decision}`,
    targetType: target.type,
    targetId: connector?.slug ?? target.id,
    metadata: { ...auditMetadata, dependencyReviews: childrenShown },
  })
  if (connector && decision === 'approved') {
    await audit({ organizationId: ctx.organizationId, actorMemberId: ctx.memberId, action: 'connector.enable', targetType: 'mcp_server', targetId: connector.slug })
    // Testers who linked only to try the draft lose that link unless enabling granted them access.
    void revokeUnassignedLinkedAccounts(ctx.organizationId).catch((error) =>
      console.error('[connectors] linked-account sweep failed:', error instanceof Error ? error.message : error),
    )
  }
  for (const child of decidedChildren) {
    if (!child.skillPackVersionId) continue
    await audit({
      organizationId: ctx.organizationId,
      actorMemberId: ctx.memberId,
      action: `review.${decision}`,
      targetType: 'skill_pack_version',
      targetId: child.skillPackVersionId,
      metadata: { ...(note ? { note } : {}), decidedWith: request.id, ...(selfApproved ? { selfApproved: true } : {}) },
    })
  }
  return c.json({ ok: true, status: decision, selfApproved, dependencyReviews: decidedChildren.map((child) => child.id) })
}

review.post('/v1/review-requests/:id/approve', requireProductRole('security'), (c) =>
  decide(c, 'approved'),
)
review.post('/v1/review-requests/:id/reject', requireProductRole('security'), (c) =>
  decide(c, 'rejected'),
)

// Admin publishes an approved bundle version. Published versions are immutable.
review.post('/v1/bundle-versions/:id/publish', requireProductRole('admin'), async (c) => {
  const result = await withAuthoring(() =>
    publishBundleVersion(memberActor(c.get('member')), c.req.param('id')),
  )
  if ('error' in result) return c.json(result.error, result.status)
  return c.json({ bundleVersion: result.value })
})
