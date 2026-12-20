import { env } from '../env.js'
import { prisma } from '../db.js'
import { invitationMail, sendMail } from './mailer.js'

/** A week: IT sends a batch on Friday and people accept on Monday. */
export const INVITATION_TTL_SECONDS = 7 * 24 * 3600

export function invitationExpiry(now = new Date()): Date {
  return new Date(now.getTime() + INVITATION_TTL_SECONDS * 1000)
}

export function buildInviteLink(invitationId: string): string {
  return `${env.adminOrigin}/accept-invite?id=${encodeURIComponent(invitationId)}`
}

/** True when an invitation can be previewed or accepted. */
export function isPendingInvitation(invitation: {
  status: string
  expiresAt: Date
}): boolean {
  return invitation.status === 'pending' && invitation.expiresAt > new Date()
}

export type InvitationEmail = 'sent' | 'logged' | 'failed'

/** Never throws: the invitation exists either way and its link stays copyable in the console. */
export async function sendInvitationMail(
  invitation: { id: string; email: string; expiresAt: Date },
  organizationName: string,
): Promise<InvitationEmail> {
  try {
    return await sendMail(
      invitationMail(invitation.email, organizationName, buildInviteLink(invitation.id), invitation.expiresAt),
    )
  } catch (err) {
    console.error(`[mail] invitation ${invitation.id} failed:`, err instanceof Error ? err.message : err)
    return 'failed'
  }
}

/** Fresh expiry and the email again, for a pending invitation (expired or not) in this org. */
export async function resendInvitation(
  organizationId: string,
  invitationId: string,
): Promise<{ email: InvitationEmail; expiresAt: Date } | null> {
  const expiresAt = invitationExpiry()
  const updated = await prisma.invitation.updateMany({
    where: { id: invitationId, organizationId, status: 'pending' },
    data: { expiresAt },
  })
  if (updated.count === 0) return null
  const invitation = await prisma.invitation.findUniqueOrThrow({
    where: { id: invitationId },
    include: { organization: { select: { name: true } } },
  })
  return { email: await sendInvitationMail(invitation, invitation.organization.name), expiresAt }
}

/** The link stops working; Better Auth's own status for a withdrawn invitation. */
export async function revokeInvitation(organizationId: string, invitationId: string): Promise<boolean> {
  const updated = await prisma.invitation.updateMany({
    where: { id: invitationId, organizationId, status: 'pending' },
    data: { status: 'canceled' },
  })
  return updated.count > 0
}

/** Pending rows for the console, expired ones included so they can be resent. */
export async function listPendingInvitations(organizationId: string) {
  return prisma.invitation.findMany({
    where: { organizationId, status: 'pending' },
    orderBy: { createdAt: 'desc' },
  })
}
