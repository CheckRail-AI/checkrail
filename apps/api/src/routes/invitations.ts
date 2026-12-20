import { Hono } from 'hono'
import { z } from 'zod'
import { auth } from '../auth.js'
import { prisma } from '../db.js'
import { audit } from '../lib/audit.js'
import { assertCanEnroll, CommercialError } from '../lib/commercial.js'
import {
  buildInviteLink,
  isPendingInvitation,
  listPendingInvitations,
  resendInvitation,
  revokeInvitation,
  sendInvitationMail,
  type InvitationEmail,
} from '../lib/invite-link.js'
import { emailEnabled } from '../lib/mailer.js'
import { rateLimit, rateLimitByKey } from '../middleware/rate-limit.js'
import { requireMember, requireProductRole } from '../middleware/session.js'

export const invitations = new Hono()

const rowSchema = z.object({
  email: z.string().email(),
  role: z.enum(['member', 'admin']).default('member'),
  teamName: z.string().optional(),
})

const bodySchema = z.union([
  z.object({ invitations: z.array(rowSchema).min(1).max(500) }),
  // CSV: "email[,role][,teamName]" per line, optional header row.
  z.object({ csv: z.string().min(1).max(512 * 1024) }),
])

export function parseInviteCsv(csv: string): z.infer<typeof rowSchema>[] {
  const lines = csv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const rows: z.infer<typeof rowSchema>[] = []
  for (const [i, line] of lines.entries()) {
    const [email, role, teamName] = line.split(',').map((p) => p.trim())
    if (i === 0 && email?.toLowerCase() === 'email') continue // header
    rows.push(
      rowSchema.parse({
        email,
        role: role || undefined,
        teamName: teamName || undefined,
      }),
    )
  }
  return rows
}

async function teamNamesById(teamIds: string[]): Promise<Map<string, string>> {
  if (teamIds.length === 0) return new Map()
  const teams = await prisma.team.findMany({
    where: { id: { in: teamIds } },
    select: { id: true, name: true },
  })
  return new Map(teams.map((t) => [t.id, t.name]))
}

function resolveTeamName(teamId: string | null | undefined, teamNameById: Map<string, string>): string | null {
  if (!teamId) return null
  const names = teamId
    .split(',')
    .map((id) => teamNameById.get(id.trim()))
    .filter((name): name is string => !!name)
  return names.length > 0 ? names.join(', ') : null
}

invitations.get(
  '/v1/organizations/:id/invitations',
  requireMember(),
  requireProductRole('admin'),
  async (c) => {
    const ctx = c.get('member')
    if (c.req.param('id') !== ctx.organizationId) {
      return c.json({ error: 'forbidden', detail: 'not your active organization' }, 403)
    }

    const rows = await listPendingInvitations(ctx.organizationId)

    const teamIds = [
      ...new Set(
        rows.flatMap((row) => (row.teamId ? row.teamId.split(',').map((id) => id.trim()) : [])),
      ),
    ]
    const teamNameById = await teamNamesById(teamIds)

    return c.json({
      invitations: rows.map((row) => ({
        id: row.id,
        email: row.email,
        role: row.role ?? 'member',
        teamName: resolveTeamName(row.teamId, teamNameById),
        expiresAt: row.expiresAt.toISOString(),
        expired: !isPendingInvitation(row),
        createdAt: row.createdAt.toISOString(),
        inviteLink: buildInviteLink(row.id),
      })),
      emailEnabled,
    })
  },
)

invitations.post(
  '/v1/organizations/:id/invitations/bulk',
  rateLimit({ windowMs: 60_000, max: 10 }),
  requireMember(),
  requireProductRole('admin'),
  async (c) => {
    const ctx = c.get('member')
    if (c.req.param('id') !== ctx.organizationId) {
      return c.json({ error: 'forbidden', detail: 'not your active organization' }, 403)
    }
    const orgLimit = rateLimitByKey({ windowMs: 60_000, max: 10, key: `invitations-bulk:${ctx.organizationId}` })
    if (!orgLimit.allowed) {
      return c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(orgLimit.retryAfterSec) })
    }

    const parsed = bodySchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400)
    }

    let rows: z.infer<typeof rowSchema>[]
    try {
      rows = 'csv' in parsed.data ? parseInviteCsv(parsed.data.csv) : parsed.data.invitations
    } catch (err) {
      return c.json(
        { error: 'invalid_csv', detail: err instanceof Error ? err.message : String(err) },
        400,
      )
    }
    if (rows.length > 500) return c.json({ error: 'too_many_rows', max: 500 }, 400)

    try {
      await assertCanEnroll(prisma, ctx.organizationId)
    } catch (err) {
      if (err instanceof CommercialError) {
        return c.json({ error: err.code, detail: err.message }, err.status)
      }
      throw err
    }

    // Resolve team names once.
    const teamNames = [...new Set(rows.map((r) => r.teamName).filter((t): t is string => !!t))]
    const teamRows = await prisma.team.findMany({
      where: { organizationId: ctx.organizationId, name: { in: teamNames } },
    })
    const teamIdByName = new Map(teamRows.map((t) => [t.name, t.id]))

    const org = await prisma.organization.findUniqueOrThrow({
      where: { id: ctx.organizationId },
      select: { name: true },
    })
    const results: {
      email: string
      status: 'invited' | 'skipped' | 'error'
      invitationId?: string
      emailDelivery?: InvitationEmail
      detail?: string
    }[] = []
    // ponytail: sends inline, one SMTP round-trip per row over a pooled
    // connection; 500 rows is the ceiling of one request. Past that, a job queue.
    for (const row of rows) {
      if (row.teamName && !teamIdByName.has(row.teamName)) {
        results.push({ email: row.email, status: 'error', detail: `unknown team ${row.teamName}` })
        continue
      }
      try {
        const invitation = await auth.api.createInvitation({
          headers: c.req.raw.headers,
          body: {
            email: row.email,
            role: row.role,
            organizationId: ctx.organizationId,
            ...(row.teamName ? { teamId: teamIdByName.get(row.teamName)! } : {}),
          },
        })
        results.push({
          email: row.email,
          status: 'invited',
          invitationId: invitation.id,
          emailDelivery: await sendInvitationMail(invitation, org.name),
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        results.push({
          email: row.email,
          status: message.toLowerCase().includes('already') ? 'skipped' : 'error',
          detail: message,
        })
      }
    }

    await audit({
      organizationId: ctx.organizationId,
      actorMemberId: ctx.memberId,
      action: 'invitations.bulk',
      targetType: 'organization',
      targetId: ctx.organizationId,
      metadata: {
        total: rows.length,
        invited: results.filter((r) => r.status === 'invited').length,
      },
    })

    return c.json({
      total: rows.length,
      invited: results.filter((r) => r.status === 'invited').length,
      results,
    })
  },
)

invitations.post(
  '/v1/organizations/:id/invitations/:invitationId/resend',
  rateLimit({ windowMs: 60_000, max: 20 }),
  requireMember(),
  requireProductRole('admin'),
  async (c) => {
    const ctx = c.get('member')
    if (c.req.param('id') !== ctx.organizationId) {
      return c.json({ error: 'forbidden', detail: 'not your active organization' }, 403)
    }
    const orgLimit = rateLimitByKey({ windowMs: 60_000, max: 20, key: `invitations-resend:${ctx.organizationId}` })
    if (!orgLimit.allowed) {
      return c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(orgLimit.retryAfterSec) })
    }
    const result = await resendInvitation(ctx.organizationId, c.req.param('invitationId'))
    if (!result) return c.json({ error: 'not_found' }, 404)
    await audit({
      organizationId: ctx.organizationId,
      actorMemberId: ctx.memberId,
      action: 'invitation.resend',
      targetType: 'invitation',
      targetId: c.req.param('invitationId'),
    })
    return c.json({ expiresAt: result.expiresAt.toISOString(), emailDelivery: result.email })
  },
)

invitations.delete(
  '/v1/organizations/:id/invitations/:invitationId',
  requireMember(),
  requireProductRole('admin'),
  async (c) => {
    const ctx = c.get('member')
    if (c.req.param('id') !== ctx.organizationId) {
      return c.json({ error: 'forbidden', detail: 'not your active organization' }, 403)
    }
    if (!(await revokeInvitation(ctx.organizationId, c.req.param('invitationId')))) {
      return c.json({ error: 'not_found' }, 404)
    }
    await audit({
      organizationId: ctx.organizationId,
      actorMemberId: ctx.memberId,
      action: 'invitation.revoke',
      targetType: 'invitation',
      targetId: c.req.param('invitationId'),
    })
    return c.json({ ok: true })
  },
)
