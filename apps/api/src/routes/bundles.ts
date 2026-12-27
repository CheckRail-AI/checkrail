import { Hono } from 'hono'
import { z } from 'zod'
import { getBundleVersionDetail, listBundles } from '../catalog/queries.js'
import { getBundleArchiveBlockers, getBundleAssignments, loadBundleAssignmentMap } from '../catalog/usage.js'
import {
  createBundleVersion,
  memberActor,
  updateBundleDraft,
  validateDraftManifest,
  validOrThrow,
  withAuthoring,
} from '../catalog/authoring.js'
import { audienceInput, audienceOptions, bundleRollout, goLive, planAudience, requireTeams, takeOffline } from '../catalog/rollout.js'
import { prisma } from '../db.js'
import { audit } from '../lib/audit.js'
import { requireAnyProductRole, requireMember, requireProductRole } from '../middleware/session.js'
import { sweepLinkedAccounts } from './connectors.js'

export const bundles = new Hono()

bundles.use('/v1/bundles/*', requireMember(), requireProductRole('editor'))
bundles.use('/v1/bundles', requireMember(), requireProductRole('editor'))
bundles.use('/v1/bundle-versions/*', requireMember())

const bundleSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase alphanumeric + dashes'),
  displayName: z.string().min(1).max(255),
  description: z.string().max(2000).optional(),
  audience: audienceInput.optional(),
})

bundles.get('/v1/bundles', async (c) => {
  const ctx = c.get('member')
  return c.json(await listBundles(ctx.organizationId, c.req.query('includeArchived') === '1'))
})

/** Teams and the member count, for choosing who gets a Bundle (editors cannot open People). */
bundles.get('/v1/bundles/audience-options', async (c) => c.json(await audienceOptions(c.get('member').organizationId)))

// `manifest` also creates the first draft version. It and the audience are checked first, so a bad one leaves no empty Bundle.
bundles.post('/v1/bundles', async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = bundleSchema.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const existing = await prisma.bundle.findUnique({
    where: {
      organizationId_slug: { organizationId: ctx.organizationId, slug: parsed.data.slug },
    },
  })
  if (existing) return c.json({ error: 'slug_taken' }, 409)

  const { audience, ...fields } = parsed.data
  const result = await withAuthoring(async () => {
    const manifest = body.manifest === undefined ? undefined : await validOrThrow(ctx.organizationId, body.manifest)
    if (audience) await requireTeams(ctx.organizationId, audience)
    const bundle = await prisma.bundle.create({
      data: { organizationId: ctx.organizationId, ...fields, createdByMemberId: ctx.memberId },
    })
    if (audience) await planAudience(memberActor(ctx), bundle.id, audience)
    if (manifest === undefined) return { bundle }
    const { bundleVersion } = await createBundleVersion(memberActor(ctx), bundle.id, manifest)
    return { bundle, bundleVersion }
  })
  if ('error' in result) return c.json(result.error, result.status)
  return c.json(result.value, 201)
})

bundles.get('/v1/bundles/:id', async (c) => {
  const ctx = c.get('member')
  const assignmentMap = await loadBundleAssignmentMap(ctx.organizationId)
  const bundle = await prisma.bundle.findFirst({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
    include: { versions: { orderBy: { version: 'desc' } } },
  })
  if (!bundle) return c.json({ error: 'not_found' }, 404)
  const { count, items } = getBundleAssignments(bundle.id, assignmentMap)
  const blockers = getBundleArchiveBlockers(bundle.id, assignmentMap)
  const [rollout, pendingReview] = await Promise.all([
    bundleRollout(ctx.organizationId, bundle),
    prisma.reviewRequest.findFirst({
      where: { organizationId: ctx.organizationId, status: 'pending', bundleVersionId: { in: bundle.versions.map((v) => v.id) } },
      select: { id: true },
    }),
  ])
  return c.json({
    bundle: {
      ...bundle,
      rollout,
      pendingReviewId: pendingReview?.id ?? null,
      assignmentCount: count,
      assignments: items,
      canArchive: !bundle.archivedAt && blockers.length === 0,
      archiveBlockers: blockers,
    },
  })
})

bundles.patch('/v1/bundles/:id', async (c) => {
  const parsed = bundleSchema.partial().omit({ slug: true }).safeParse(
    await c.req.json().catch(() => null),
  )
  if (!parsed.success) {
    return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  }
  const ctx = c.get('member')
  const { audience, ...fields } = parsed.data
  if (audience) {
    const planned = await withAuthoring(() => planAudience(memberActor(ctx), c.req.param('id'), audience))
    if ('error' in planned) return c.json(planned.error, planned.status)
  }
  const updated = await prisma.bundle.updateMany({
    where: { id: c.req.param('id'), organizationId: ctx.organizationId },
    data: fields,
  })
  if (updated.count === 0) return c.json({ error: 'not_found' }, 404)
  return c.json({ ok: true })
})

bundles.delete('/v1/bundles/:id', async (c) => {
  const ctx = c.get('member')
  const id = c.req.param('id')
  const published = await prisma.bundleVersion.count({
    where: { bundleId: id, organizationId: ctx.organizationId, status: 'published' },
  })
  if (published > 0) {
    return c.json({ error: 'has_published_versions', detail: 'unassign and archive instead' }, 409)
  }
  const deleted = await prisma.bundle.deleteMany({
    where: { id, organizationId: ctx.organizationId },
  })
  if (deleted.count === 0) return c.json({ error: 'not_found' }, 404)
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'bundle.delete',
    targetType: 'bundle',
    targetId: id,
  })
  return c.json({ ok: true })
})

bundles.post('/v1/bundles/:id/archive', async (c) => {
  const ctx = c.get('member')
  const id = c.req.param('id')
  const bundle = await prisma.bundle.findFirst({
    where: { id, organizationId: ctx.organizationId },
  })
  if (!bundle) return c.json({ error: 'not_found' }, 404)
  if (bundle.archivedAt) return c.json({ error: 'already_archived' }, 409)

  const assignmentMap = await loadBundleAssignmentMap(ctx.organizationId)
  const blockers = getBundleArchiveBlockers(id, assignmentMap)
  if (blockers.length > 0) {
    return c.json({ error: 'still_in_use', blockers }, 409)
  }

  await prisma.bundle.update({
    where: { id },
    data: { archivedAt: new Date(), archivedByMemberId: ctx.memberId },
  })
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'bundle.archive',
    targetType: 'bundle',
    targetId: id,
  })
  return c.json({ ok: true })
})

bundles.post('/v1/bundles/:id/unarchive', async (c) => {
  const ctx = c.get('member')
  const id = c.req.param('id')
  const bundle = await prisma.bundle.findFirst({
    where: { id, organizationId: ctx.organizationId },
  })
  if (!bundle) return c.json({ error: 'not_found' }, 404)
  if (!bundle.archivedAt) return c.json({ error: 'not_archived' }, 409)

  await prisma.bundle.update({
    where: { id },
    data: { archivedAt: null, archivedByMemberId: null },
  })
  await audit({
    organizationId: ctx.organizationId,
    actorMemberId: ctx.memberId,
    action: 'bundle.unarchive',
    targetType: 'bundle',
    targetId: id,
  })
  return c.json({ ok: true })
})

/** Nobody gets the Bundle any more; Devices drop it at their next sync. */
bundles.post('/v1/bundles/:id/take-offline', requireProductRole('admin'), async (c) => {
  const ctx = c.get('member')
  const result = await withAuthoring(() => takeOffline(memberActor(ctx), c.req.param('id')))
  if ('error' in result) return c.json(result.error, result.status)
  sweepLinkedAccounts(ctx.organizationId)
  return c.json({ ok: true })
})

/** Publish (when approved) and assign in one step: the audience in the body has exactly this version afterwards. */
bundles.post('/v1/bundle-versions/:id/go-live', requireProductRole('admin'), async (c) => {
  const parsed = z.object({ audience: audienceInput }).safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
  const ctx = c.get('member')
  const result = await withAuthoring(() => goLive(memberActor(ctx), c.req.param('id'), parsed.data.audience))
  if ('error' in result) return c.json(result.error, result.status)
  sweepLinkedAccounts(ctx.organizationId)
  return c.json(result.value)
})

// --- Versions ---------------------------------------------------------------

bundles.post('/v1/bundles/:id/versions', async (c) => {
  const body = await c.req.json().catch(() => null)
  if (!body || body.manifest === undefined) {
    return c.json({ error: 'invalid_request', detail: 'manifest required' }, 400)
  }
  const result = await withAuthoring(() =>
    createBundleVersion(memberActor(c.get('member')), c.req.param('id'), body.manifest),
  )
  if ('error' in result) return c.json(result.error, result.status)
  return c.json({ bundleVersion: result.value.bundleVersion }, 201)
})

bundles.get('/v1/bundle-versions/:id', requireAnyProductRole('editor', 'security'), async (c) => {
  const ctx = c.get('member')
  const detail = await getBundleVersionDetail(ctx.organizationId, c.req.param('id'))
  if (!detail) return c.json({ error: 'not_found' }, 404)
  // Reviewers see who it is for, whatever their role.
  const bundle = await prisma.bundle.findUniqueOrThrow({ where: { id: detail.bundleVersion.bundleId }, select: { id: true, audience: true } })
  return c.json({ ...detail, rollout: await bundleRollout(ctx.organizationId, bundle) })
})

bundles.patch('/v1/bundle-versions/:id', requireProductRole('editor'), async (c) => {
  const body = await c.req.json().catch(() => null)
  if (!body || body.manifest === undefined) {
    return c.json({ error: 'invalid_request', detail: 'manifest required' }, 400)
  }
  const result = await withAuthoring(() =>
    updateBundleDraft(memberActor(c.get('member')), c.req.param('id'), body.manifest),
  )
  if ('error' in result) return c.json(result.error, result.status)
  return c.json({ bundleVersion: result.value })
})

bundles.post('/v1/bundles/validate-manifest', requireProductRole('editor'), async (c) => {
  const body = await c.req.json().catch(() => null)
  if (!body || body.manifest === undefined) {
    return c.json({ error: 'invalid_request', detail: 'manifest required' }, 400)
  }
  return c.json(await validateDraftManifest(c.get('member').organizationId, body.manifest))
})
