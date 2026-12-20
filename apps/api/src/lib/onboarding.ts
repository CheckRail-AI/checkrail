import { createHash, randomBytes } from 'node:crypto'
import { prisma, prismaBase } from '../db.js'
import { env } from '../env.js'
import { autoJoinOrganization, type AutoJoinProof } from './auto-join.js'
import { emailEnabled, sendMail, signInMail } from './mailer.js'
import { emailInProviderDomain } from './sso.js'

/** A link someone asks for at sign-in. */
export const SIGN_IN_LINK_TTL_SECONDS = 15 * 60
/** A link an admin issues to pass on by hand (no email): long enough to reach chat. */
const ISSUED_LINK_TTL_SECONDS = 60 * 60

/** A verified IdP owns this address: no other way of signing in is offered for it. */
export async function ssoManagedEmail(email: string): Promise<boolean> {
  const providers = await prisma.ssoProvider.findMany({ where: { domainVerified: true }, select: { domain: true } })
  return providers.some((p) => emailInProviderDomain(email, p.domain))
}

export type SignUpRefusal = 'sso_domain' | 'invitation_required'

/**
 * Who may create a password account. A pending invitation for that exact
 * email (the link is the proof of inbox), the first account on an empty
 * install (cloud: the operator from bootstrap-prod.sh; self-hosted: the first
 * admin before bootstrap-self-hosted-admin.ts), or dev with
 * CHECKRAIL_OPEN_SIGNUP=1. SSO domains never.
 */
export function signUpRefusal(input: {
  email: string
  invitation: { email: string; status: string; expiresAt: Date } | null
  ssoDomain: boolean
  firstAccount: boolean
  openSignup: boolean
  now?: Date
}): SignUpRefusal | null {
  if (input.ssoDomain) return 'sso_domain'
  const inv = input.invitation
  if (inv && inv.status === 'pending' && inv.expiresAt > (input.now ?? new Date()) && inv.email.toLowerCase() === input.email.trim().toLowerCase()) {
    return null
  }
  if (input.firstAccount || input.openSignup) return null
  return 'invitation_required'
}

export async function checkSignUp(email: string, invitationId: unknown): Promise<SignUpRefusal | null> {
  const [invitation, ssoDomain, firstAccount] = await Promise.all([
    typeof invitationId === 'string' && invitationId ? prisma.invitation.findUnique({ where: { id: invitationId } }) : null,
    ssoManagedEmail(email),
    env.deploymentMode === 'self_hosted' ? prisma.user.findFirst({ select: { id: true } }).then((u) => !u) : false,
  ])
  // Self-serve sign-up lets anyone create an account; joining an org still takes an invitation or SSO.
  return signUpRefusal({ email, invitation, ssoDomain, firstAccount, openSignup: env.openSignup || env.selfServeSignup })
}

export type SignInRefusal = SignUpRefusal | 'email_not_verified'

/**
 * Google and email-link sign-in (no passwords). An SSO domain always goes to its IdP, also on
 * later sign-ins if the domain gains SSO. A new account needs the pass a sign-up does; a pending
 * invitation to that address counts, since Google or the email link proved the inbox.
 */
export function signInRefusal(input: {
  emailVerified: boolean
  newUser: boolean
  /** An org auto-joins this verified domain and the sign-in proves it (ADR-0029). */
  autoJoin?: boolean
  signUp: Parameters<typeof signUpRefusal>[0]
}): SignInRefusal | null {
  if (!input.emailVerified) return 'email_not_verified'
  if (input.signUp.ssoDomain) return 'sso_domain'
  return input.newUser && !input.autoJoin ? signUpRefusal(input.signUp) : null
}

export async function checkSignIn(email: string, opts: { emailVerified: boolean; newUser: boolean; proof: AutoJoinProof }): Promise<SignInRefusal | null> {
  const [invitation, ssoDomain, firstAccount, autoJoin] = await Promise.all([
    opts.newUser ? prisma.invitation.findFirst({ where: { email: { equals: email.trim(), mode: 'insensitive' }, status: 'pending', expiresAt: { gt: new Date() } } }) : null,
    ssoManagedEmail(email),
    opts.newUser && env.deploymentMode === 'self_hosted' ? prisma.user.findFirst({ select: { id: true } }).then((u) => !u) : false,
    opts.newUser ? autoJoinOrganization(email, opts.proof).then(Boolean) : false,
  ])
  return signInRefusal({
    emailVerified: opts.emailVerified,
    newUser: opts.newUser,
    autoJoin,
    signUp: { email, invitation, ssoDomain, firstAccount, openSignup: env.openSignup || env.selfServeSignup },
  })
}

export type ResetRefusal = 'sso_managed' | 'target_is_admin' | 'target_is_platform_operator' | 'member_of_other_organizations'

/**
 * Who may issue a sign-in link for whom. An org admin only for plain Members
 * whose only active membership is this org and who are not Platform Operators,
 * so admin A cannot take over an account used in org B or with platform scope;
 * the operator for anyone not on SSO.
 */
export function resetRefusal(
  target: { ssoManaged: boolean; isAdmin: boolean; isPlatformOperator?: boolean; otherActiveOrganizations: number },
  actor: 'org_admin' | 'operator',
): ResetRefusal | null {
  if (target.ssoManaged) return 'sso_managed'
  if (actor === 'operator') return null
  if (target.isPlatformOperator) return 'target_is_platform_operator'
  if (target.isAdmin) return 'target_is_admin'
  if (target.otherActiveOrganizations > 0) return 'member_of_other_organizations'
  return null
}

/**
 * Scope attached to invitation-derived sign-ins:
 * - `invitation`: JSON-returned link (self-hosted SMTP off) — never verifies email, scoped to that invitation.
 * - `invitation-email`: SMTP-delivered link — proves mailbox (`emailVerified: true`), suppresses initial auto-join.
 */
export interface InvitationSignInTag {
  via: 'invitation' | 'invitation-email'
  invitationId: string
  organizationId: string
}

/** Tag for hand-shared admin/operator sign-in links (SMTP off): never verifies email, never auto-joins, org-scoped. */
export interface IssuedSignInTag {
  via: 'issued'
  organizationId: string
}

/** Tag for cloud bootstrap sign-in links (PLATFORM_BOOTSTRAP_SECRET): allowed only until bootstrapped. */
export interface BootstrapSignInTag {
  via: 'bootstrap'
}

export type SignInLinkTag = InvitationSignInTag | IssuedSignInTag | BootstrapSignInTag

export interface InvitationSignInRecord extends InvitationSignInTag {
  type: 'invitation-sign-in'
  email: string
}

export interface IssuedSignInRecord extends IssuedSignInTag {
  type: 'issued-sign-in'
  email: string
}

export interface BootstrapSignInRecord extends BootstrapSignInTag {
  type: 'bootstrap-sign-in'
  email: string
}

export const INVITATION_SIGN_IN_PREFIX = 'invitation-sign-in:'
export const ISSUED_SIGN_IN_PREFIX = 'issued-sign-in:'
export const BOOTSTRAP_SIGN_IN_PREFIX = 'bootstrap-sign-in:'
export const INVITATION_SESSION_PREFIX = 'invitation-session:'
export const ISSUED_SESSION_PREFIX = 'issued-session:'

export function hashVerificationToken(token: string): string {
  return createHash('sha256').update(token).digest('base64url')
}

export function parseInvitationSignInRecord(raw: string): InvitationSignInRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<InvitationSignInRecord>
    if (
      parsed.type === 'invitation-sign-in' &&
      (parsed.via === 'invitation' || parsed.via === 'invitation-email') &&
      typeof parsed.email === 'string' &&
      parsed.email.length > 0 &&
      typeof parsed.invitationId === 'string' &&
      parsed.invitationId.length > 0 &&
      typeof parsed.organizationId === 'string' &&
      parsed.organizationId.length > 0
    ) {
      return parsed as InvitationSignInRecord
    }
    return null
  } catch {
    return null
  }
}

export function parseIssuedSignInRecord(raw: string): IssuedSignInRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<IssuedSignInRecord>
    if (
      parsed.type === 'issued-sign-in' &&
      parsed.via === 'issued' &&
      typeof parsed.email === 'string' &&
      parsed.email.length > 0 &&
      typeof parsed.organizationId === 'string' &&
      parsed.organizationId.length > 0
    ) {
      return parsed as IssuedSignInRecord
    }
    return null
  } catch {
    return null
  }
}

export function parseBootstrapSignInRecord(raw: string): BootstrapSignInRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<BootstrapSignInRecord>
    if (
      parsed.type === 'bootstrap-sign-in' &&
      parsed.via === 'bootstrap' &&
      typeof parsed.email === 'string' &&
      parsed.email.length > 0
    ) {
      return parsed as BootstrapSignInRecord
    }
    return null
  } catch {
    return null
  }
}

export function parseInvitationSessionScope(raw: string): InvitationSignInTag | null {
  try {
    const parsed = JSON.parse(raw) as Partial<InvitationSignInTag>
    if (
      parsed.via === 'invitation' &&
      typeof parsed.invitationId === 'string' &&
      parsed.invitationId.length > 0 &&
      typeof parsed.organizationId === 'string' &&
      parsed.organizationId.length > 0
    ) {
      return parsed as InvitationSignInTag
    }
    return null
  } catch {
    return null
  }
}

export function parseIssuedSessionScope(raw: string): IssuedSignInTag | null {
  try {
    const parsed = JSON.parse(raw) as Partial<IssuedSignInTag>
    if (parsed.via === 'issued' && typeof parsed.organizationId === 'string' && parsed.organizationId.length > 0) {
      return parsed as IssuedSignInTag
    }
    return null
  } catch {
    return null
  }
}

/** A session's issued and invitation sign-in scope, in one query (newest row of each wins). */
export async function findSessionScopes(
  sessionId: string,
): Promise<{ issued: IssuedSignInTag | null; invitation: InvitationSignInTag | null }> {
  const issuedId = `${ISSUED_SESSION_PREFIX}${sessionId}`
  const invitationId = `${INVITATION_SESSION_PREFIX}${sessionId}`
  const rows = await prismaBase.verification.findMany({
    where: { identifier: { in: [issuedId, invitationId] } },
    orderBy: { createdAt: 'desc' },
    select: { identifier: true, value: true },
  })
  const issued = rows.find((r) => r.identifier === issuedId)
  const invitation = rows.find((r) => r.identifier === invitationId)
  return {
    issued: issued ? parseIssuedSessionScope(issued.value) : null,
    invitation: invitation ? parseInvitationSessionScope(invitation.value) : null,
  }
}

/** True when a session is restricted by an issued-session or invitation-session binding. */
export async function hasScopedSession(sessionId: string): Promise<boolean> {
  const { issued, invitation } = await findSessionScopes(sessionId)
  return issued !== null || invitation !== null
}

export type ResolvedSessionScope =
  | { scoped: false }
  | { scoped: true; organizationId: string; kind: 'issued' | 'invitation' }
  | { scoped: true; error: 'issued_session_org_scoped' | 'invitation_session_scoped' }

/**
 * Resolves a session's organization binding from `findSessionScopes`.
 * Issued links bind to their org immediately; unverified invitation links stay
 * rejected on general routes until their invitation has been accepted, and stay
 * pinned to that org afterward.
 */
export async function resolveSessionScope(sessionId: string): Promise<ResolvedSessionScope> {
  const { issued, invitation } = await findSessionScopes(sessionId)
  if (!issued && !invitation) return { scoped: false }
  if (issued && invitation && issued.organizationId !== invitation.organizationId) {
    return { scoped: true, error: 'issued_session_org_scoped' }
  }
  if (invitation) {
    const inv = await prisma.invitation.findUnique({
      where: { id: invitation.invitationId },
      select: { status: true, organizationId: true },
    })
    if (!inv || inv.status !== 'accepted' || inv.organizationId !== invitation.organizationId) {
      return { scoped: true, error: 'invitation_session_scoped' }
    }
    return { scoped: true, organizationId: invitation.organizationId, kind: 'invitation' }
  }
  return { scoped: true, organizationId: issued!.organizationId, kind: 'issued' }
}

/**
 * A single-use email sign-in link, stored the way Better Auth's magic-link plugin stores its
 * own (`storeToken: 'hashed'`), so its /magic-link/verify redeems it and creates the account
 * if needed (still gated by validateUserInfo).
 *
 * When `tag` is passed (`via: 'invitation'`, `'invitation-email'`, or `'issued'`), the token
 * is stored under a separate prefix handled by `auth.ts` so initial auto-join is suppressed
 * and non-emailed links never promote `emailVerified: true` or cross-org access.
 */
export async function signInLink(
  email: string,
  ttlSeconds: number,
  callbackURL = `${env.adminOrigin}/`,
  tag?: SignInLinkTag,
): Promise<string> {
  const { auth } = await import('../auth.js')
  const ctx = await auth.$context
  const token = randomBytes(24).toString('base64url')
  const normalizedEmail = email.trim().toLowerCase()
  const hashed = hashVerificationToken(token)
  const isInvitation = tag?.via === 'invitation' || tag?.via === 'invitation-email'
  const identifier = isInvitation
    ? `${INVITATION_SIGN_IN_PREFIX}${hashed}`
    : tag?.via === 'issued'
      ? `${ISSUED_SIGN_IN_PREFIX}${hashed}`
      : tag?.via === 'bootstrap'
        ? `${BOOTSTRAP_SIGN_IN_PREFIX}${hashed}`
        : `magic-link:${hashed}`
  const value = isInvitation
    ? ({
        type: 'invitation-sign-in',
        via: tag.via,
        email: normalizedEmail,
        invitationId: tag.invitationId,
        organizationId: tag.organizationId,
      } satisfies InvitationSignInRecord)
    : tag?.via === 'issued'
      ? ({
          type: 'issued-sign-in',
          via: 'issued',
          email: normalizedEmail,
          organizationId: tag.organizationId,
        } satisfies IssuedSignInRecord)
      : tag?.via === 'bootstrap'
        ? ({
            type: 'bootstrap-sign-in',
            via: 'bootstrap',
            email: normalizedEmail,
          } satisfies BootstrapSignInRecord)
        : { type: 'magic-link', email: normalizedEmail }
  await ctx.internalAdapter.createVerificationValue({
    identifier,
    value: JSON.stringify(value),
    expiresAt: new Date(Date.now() + ttlSeconds * 1000),
  })
  const url = new URL(`${ctx.baseURL}/magic-link/verify`)
  url.searchParams.set('token', token)
  url.searchParams.set('callbackURL', callbackURL)
  return url.toString()
}

/**
 * Admin- or operator-issued sign-in link: emailed when SMTP is on (never returned in
 * JSON, even on mail delivery failure). When SMTP is off, returns a non-verifying, org-scoped
 * `issued` link for the admin to pass on that never sets `emailVerified: true` or triggers auto-join.
 */
export async function issueSignInLink(
  user: { id: string; email: string },
  organizationId: string,
  deps?: { emailEnabled?: boolean; sendMail?: typeof sendMail },
): Promise<{ emailed: boolean; link?: string; deliveryFailed?: boolean }> {
  const mailEnabled = deps?.emailEnabled ?? emailEnabled
  const deliverMail = deps?.sendMail ?? sendMail
  if (!mailEnabled) {
    const link = await signInLink(user.email, ISSUED_LINK_TTL_SECONDS, `${env.adminOrigin}/`, { via: 'issued', organizationId })
    return { emailed: false, link }
  }
  const link = await signInLink(user.email, ISSUED_LINK_TTL_SECONDS)
  try {
    await deliverMail(signInMail(user.email, link, ISSUED_LINK_TTL_SECONDS / 60))
    return { emailed: true }
  } catch (err) {
    console.error(`[mail] sign-in link for user ${user.id} failed:`, err instanceof Error ? err.message : err)
    const token = new URL(link).searchParams.get('token')
    if (token) {
      const { auth } = await import('../auth.js')
      const ctx = await auth.$context
      await ctx.internalAdapter.deleteVerificationByIdentifier(`magic-link:${hashVerificationToken(token)}`).catch(() => {})
    }
    return { emailed: false, deliveryFailed: true }
  }
}
