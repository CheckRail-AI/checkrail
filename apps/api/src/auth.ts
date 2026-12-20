import { AsyncLocalStorage } from 'node:async_hooks'
import { betterAuth } from 'better-auth'
import { prismaAdapter } from 'better-auth/adapters/prisma'
import { magicLink, organization } from 'better-auth/plugins'
import { sso } from '@better-auth/sso'
import { APIError, createAuthMiddleware, getOAuthState, getSessionFromCtx } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import { prisma, prismaBase } from './db.js'
import { env } from './env.js'
import { enableAllowlistWithDefaults } from './lib/agent-clients.js'
import { autoJoinOnSignIn } from './lib/auto-join.js'
import { ensureTrialCommercial } from './lib/commercial.js'
import { INVITATION_TTL_SECONDS, isPendingInvitation } from './lib/invite-link.js'
import { emailEnabled, sendMail, signInMail } from './lib/mailer.js'
import {
  BOOTSTRAP_SIGN_IN_PREFIX,
  checkSignIn,
  checkSignUp,
  findSessionScopes,
  hashVerificationToken,
  INVITATION_SESSION_PREFIX,
  INVITATION_SIGN_IN_PREFIX,
  ISSUED_SESSION_PREFIX,
  ISSUED_SIGN_IN_PREFIX,
  parseBootstrapSignInRecord,
  parseInvitationSignInRecord,
  parseIssuedSignInRecord,
  SIGN_IN_LINK_TTL_SECONDS,
  ssoManagedEmail,
} from './lib/onboarding.js'
import { syncPlatformOperatorFromIdp } from './lib/operator-idp-sync.js'
import { isPlatformBootstrapped } from './lib/platform-bootstrap.js'
import { DOMAIN_VERIFICATION_PREFIX, ssoIdentityInDomain, wrapSsoPluginWithSafeFetch } from './lib/sso.js'
import { isPlatformOperator } from './middleware/operator.js'
import { CLIENT_IP_HEADER } from './middleware/rate-limit.js'

/** Suppresses verified-domain auto-join inside session.create.after for invitation/issued sign-ins. */
const suppressAutoJoin = new AsyncLocalStorage<boolean>()

const PUBLIC_OR_SIGNOUT_PATHS = ['/sign-out', '/sign-in/', '/sign-up/', '/magic-link/', '/callback/', '/sso/', '/ok', '/error']

async function hasOnlyInactiveMemberships(userId: string): Promise<boolean> {
  const members = await prisma.member.findMany({ where: { userId }, select: { active: true } })
  return members.length > 0 && !members.some((m) => m.active)
}

/**
 * True when the user has a pending, unexpired invitation to an organization other than the
 * ones where they are deactivated — allows `/get-session` on `/accept-invite` so a former
 * member of Org A can still accept an invitation to Org B.
 */
async function hasPendingInvitationForOtherOrg(userId: string, email: string): Promise<boolean> {
  const inactiveOrgIds = (
    await prisma.member.findMany({ where: { userId, active: false }, select: { organizationId: true } })
  ).map((m) => m.organizationId)
  const pending = await prisma.invitation.findFirst({
    where: {
      email: { equals: email, mode: 'insensitive' },
      status: 'pending',
      expiresAt: { gt: new Date() },
      ...(inactiveOrgIds.length > 0 ? { organizationId: { notIn: inactiveOrgIds } } : {}),
    },
    select: { id: true },
  })
  return pending !== null
}

async function resolveOrgIdFromInput(
  body: Record<string, unknown> | undefined,
  query: Record<string, unknown> | undefined,
  fallbackOrgId: string | null | undefined,
): Promise<string | null> {
  const explicitId =
    typeof body?.organizationId === 'string' && body.organizationId
      ? body.organizationId
      : typeof query?.organizationId === 'string' && query.organizationId
        ? query.organizationId
        : null
  const slug =
    typeof body?.organizationSlug === 'string' && body.organizationSlug
      ? body.organizationSlug
      : typeof query?.organizationSlug === 'string' && query.organizationSlug
        ? query.organizationSlug
        : null
  if (slug) {
    const org = await prisma.organization.findUnique({ where: { slug }, select: { id: true } })
    if (explicitId && (!org || org.id !== explicitId)) {
      throw new APIError('BAD_REQUEST', {
        code: 'ORGANIZATION_MISMATCH',
        message: 'organizationId and organizationSlug do not match.',
      })
    }
    return org?.id ?? null
  }
  return explicitId ?? fallbackOrgId ?? null
}

const OWNER_BYPASS_PATHS = new Set(['/organization/update-member-role', '/organization/remove-member', '/organization/leave'])
const SCOPED_SESSION_BLOCKED_PATHS = new Set([
  '/list-sessions',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/update-user',
  '/list-accounts',
  '/account-info',
  '/unlink-account',
  '/link-social',
  '/get-access-token',
  '/refresh-token',
  '/change-password',
  '/change-email',
  '/delete-user',
  '/set-password',
])

const isUnscopedOperator = async (userId: string, scopes: Awaited<ReturnType<typeof findSessionScopes>>) =>
  !scopes.issued && !scopes.invitation && (await isPlatformOperator(userId))

/** Buffer kept ahead of session.expiresAt so Better Auth's verification sweep never drops a live session's scope. */
const SESSION_SCOPE_BUFFER_MS = 30 * 24 * 60 * 60 * 1000

const sessionScopeIdentifiers = (sessionId: string) => [
  `${INVITATION_SESSION_PREFIX}${sessionId}`,
  `${ISSUED_SESSION_PREFIX}${sessionId}`,
]

const sessionScopeExpiry = (sessionExpiresAt: Date | string) =>
  new Date(new Date(sessionExpiresAt).getTime() + SESSION_SCOPE_BUFFER_MS)

export const auth = betterAuth({
  baseURL: env.betterAuthUrl,
  secret: env.betterAuthSecret,
  trustedOrigins: [env.adminOrigin],
  // The API sets this header from the trusted proxy chain on every /api/auth request (app.ts).
  advanced: { ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] } },
  database: prismaAdapter(prisma, { provider: 'postgresql' }),
  // "Continue with Google" for every org, no per-org setup; gated by validateUserInfo below.
  socialProviders: env.google ? { google: { ...env.google, prompt: 'select_account' } } : {},
  user: {
    // Runs before a Google or email-link user is created, linked to an existing account by email,
    // or signed in. The code comes back as ?error= on the page that started the sign-in.
    validateUserInfo: async ({ user, source }) => {
      if (source.oauth?.providerId !== 'google' && source.method !== 'magic-link') return
      const refusal = await checkSignIn(user.email ?? '', {
        emailVerified: source.method === 'magic-link' || user.emailVerified === true,
        newUser: source.action === 'create-user',
        proof: source.method === 'magic-link' ? { via: 'email' } : { via: 'google', hd: (source.oauth?.profile as { hd?: unknown } | undefined)?.hd },
      })
      if (refusal) return { error: refusal }
    },
  },
  databaseHooks: {
    session: {
      create: {
        // Auto-join by verified domain (ADR-0029), after Google or an email link only:
        // invitation-derived sign-ins never trigger auto-join, SSO provisions its own Members,
        // and the dev password path is left alone.
        after: async (session, ctx) => {
          if (suppressAutoJoin.getStore()) return
          const via = ctx?.path === '/magic-link/verify' ? 'email' : ctx?.path === '/callback/:id' && ctx.params?.id === 'google' ? 'google' : null
          if (via) await autoJoinOnSignIn(session, via).catch((err) => console.error('[auto-join] failed:', err instanceof Error ? err.message : err))
        },
      },
      update: {
        // Keep issued/invitation session scope rows ahead of Better Auth's sliding session expiry
        // so an active scoped session never outlives its verification binding.
        after: async (session) => {
          const nextExpiry = sessionScopeExpiry(session.expiresAt)
          await prismaBase.verification
            .updateMany({
              where: {
                identifier: { in: sessionScopeIdentifiers(session.id) },
                expiresAt: { lt: nextExpiry },
              },
              data: { expiresAt: nextExpiry },
            })
            .catch((err) => console.error('[session-scope] extend failed:', err instanceof Error ? err.message : err))
        },
      },
      delete: {
        // Clean up scope rows when sessions are signed out or deleted.
        after: async (session) => {
          await prismaBase.verification
            .deleteMany({ where: { identifier: { in: sessionScopeIdentifiers(session.id) } } })
            .catch(() => {})
        },
      },
    },
  },
  // No passwords (Google, email links, SSO). Kept only for the dev seed and smoke scripts.
  emailAndPassword: { enabled: env.openSignup },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      // Owners are managed through /v1 routes only (owner lock, last-owner check, offboarding).
      // app.ts already 404s these over HTTP; this also stops server-side auth.api calls.
      if (OWNER_BYPASS_PATHS.has(ctx.path)) {
        throw new APIError('FORBIDDEN', { code: 'USE_CHECKRAIL_API', message: 'Change members from the CheckRail console.' })
      }
      // One session lookup and one scope lookup per request, however many guards below need them.
      let sessionLookup: ReturnType<typeof getSessionFromCtx> | undefined
      const currentSession = () => (sessionLookup ??= getSessionFromCtx(ctx))
      let scopeLookup: ReturnType<typeof findSessionScopes> | undefined
      // Memoized on the first call: every caller below passes the one session of this request.
      const scopesOf = (sessionId: string) => (scopeLookup ??= findSessionScopes(sessionId))
      // Invitation-derived, hand-shared issued, and cloud bootstrap sign-in links use separate
      // verification prefixes so Better Auth's built-in /magic-link/verify never marks
      // emailVerified: true on unverified links, triggers auto-join, or bypasses bootstrap gates.
      if (ctx.path === '/magic-link/verify' && typeof ctx.query?.token === 'string') {
        const hashedToken = hashVerificationToken(ctx.query.token)
        const invIdentifier = `${INVITATION_SIGN_IN_PREFIX}${hashedToken}`
        const issuedIdentifier = `${ISSUED_SIGN_IN_PREFIX}${hashedToken}`
        const bootstrapIdentifier = `${BOOTSTRAP_SIGN_IN_PREFIX}${hashedToken}`
        const [pendingInv, pendingIssued, pendingBootstrap] = await Promise.all([
          ctx.context.internalAdapter.findVerificationValue(invIdentifier),
          ctx.context.internalAdapter.findVerificationValue(issuedIdentifier),
          ctx.context.internalAdapter.findVerificationValue(bootstrapIdentifier),
        ])
        if (pendingInv || pendingIssued || pendingBootstrap) {
          const rawCallback = typeof ctx.query.callbackURL === 'string' && ctx.query.callbackURL ? ctx.query.callbackURL : '/'
          const rawErrorCallback = typeof ctx.query.errorCallbackURL === 'string' && ctx.query.errorCallbackURL ? ctx.query.errorCallbackURL : rawCallback
          if (
            !ctx.context.isTrustedOrigin(rawCallback, { allowRelativePaths: true }) ||
            !ctx.context.isTrustedOrigin(rawErrorCallback, { allowRelativePaths: true })
          ) {
            throw new APIError('FORBIDDEN', { code: 'INVALID_ORIGIN', message: 'Invalid callbackURL' })
          }
          const callbackURL = new URL(rawCallback, ctx.context.baseURL).toString()
          const errorCallbackURL = new URL(rawErrorCallback, ctx.context.baseURL)
          const redirectWithError = (error: string) => {
            errorCallbackURL.searchParams.set('error', error)
            return ctx.redirect(errorCallbackURL.toString())
          }

          if (pendingBootstrap) {
            const consumed = await ctx.context.internalAdapter.consumeVerificationValue(bootstrapIdentifier)
            const record = consumed && consumed.expiresAt > new Date() ? parseBootstrapSignInRecord(consumed.value) : null
            if (!record) return redirectWithError('INVALID_TOKEN')
            if (env.deploymentMode !== 'cloud' || (await isPlatformBootstrapped())) {
              return redirectWithError('ALREADY_BOOTSTRAPPED')
            }
            if (await ssoManagedEmail(record.email)) return redirectWithError('sso_domain')

            let user = (await ctx.context.internalAdapter.findUserByEmail(record.email))?.user ?? null
            if (!user) {
              user = await ctx.context.internalAdapter.createUser(
                { email: record.email, emailVerified: true, name: '' },
                { method: 'bootstrap' },
              )
            }
            if (!user) return redirectWithError('failed_to_create_user')

            const session = await suppressAutoJoin.run(true, () => ctx.context.internalAdapter.createSession(user.id))
            if (!session) return redirectWithError('failed_to_create_session')
            await setSessionCookie(ctx, { session, user })
            if (!ctx.query.callbackURL) return ctx.json({ token: session.token, user, session })
            return ctx.redirect(callbackURL)
          }

          if (pendingInv) {
            const consumed = await ctx.context.internalAdapter.consumeVerificationValue(invIdentifier)
            const record = consumed && consumed.expiresAt > new Date() ? parseInvitationSignInRecord(consumed.value) : null
            if (!record) return redirectWithError('INVALID_TOKEN')

            const invitation = await prisma.invitation.findUnique({ where: { id: record.invitationId } })
            if (
              !invitation ||
              !isPendingInvitation(invitation) ||
              invitation.organizationId !== record.organizationId ||
              invitation.email.toLowerCase() !== record.email.toLowerCase()
            ) {
              return redirectWithError('INVALID_TOKEN')
            }
            if (await ssoManagedEmail(record.email)) return redirectWithError('sso_domain')
            const existing = await ctx.context.internalAdapter.findUserByEmail(record.email)
            if (existing?.user) return redirectWithError('sign_in_required')

            const emailVerified = record.via === 'invitation-email'
            const user = await ctx.context.internalAdapter.createUser(
              {
                email: record.email,
                emailVerified,
                name: '',
              },
              { method: 'invitation' },
            )
            if (!user) return redirectWithError('failed_to_create_user')

            const session = await suppressAutoJoin.run(true, () => ctx.context.internalAdapter.createSession(user.id))
            if (!session) return redirectWithError('failed_to_create_session')

            // Non-emailed (JSON-returned) invitation sign-ins remain strictly scoped to this invitation.
            if (!emailVerified) {
              await ctx.context.internalAdapter.createVerificationValue({
                identifier: `${INVITATION_SESSION_PREFIX}${session.id}`,
                value: JSON.stringify({
                  via: 'invitation',
                  invitationId: record.invitationId,
                  organizationId: record.organizationId,
                }),
                expiresAt: sessionScopeExpiry(session.expiresAt),
              })
            }
            await setSessionCookie(ctx, { session, user })
            if (!ctx.query.callbackURL) return ctx.json({ token: session.token, user, session })
            return ctx.redirect(callbackURL)
          }

          const consumed = await ctx.context.internalAdapter.consumeVerificationValue(issuedIdentifier)
          const record = consumed && consumed.expiresAt > new Date() ? parseIssuedSignInRecord(consumed.value) : null
          if (!record) return redirectWithError('INVALID_TOKEN')
          if (await ssoManagedEmail(record.email)) return redirectWithError('sso_domain')

          const existing = await ctx.context.internalAdapter.findUserByEmail(record.email)
          if (!existing?.user) return redirectWithError('INVALID_TOKEN')
          const issuingMember = await prisma.member.findFirst({
            where: { userId: existing.user.id, organizationId: record.organizationId, active: true },
            select: { id: true },
          })
          if (!issuingMember) return redirectWithError('MEMBER_INACTIVE')

          const session = await suppressAutoJoin.run(true, () =>
            ctx.context.internalAdapter.createSession(existing.user.id, undefined, { activeOrganizationId: record.organizationId }),
          )
          if (!session) return redirectWithError('failed_to_create_session')

          await ctx.context.internalAdapter.createVerificationValue({
            identifier: `${ISSUED_SESSION_PREFIX}${session.id}`,
            value: JSON.stringify({ via: 'issued', organizationId: record.organizationId }),
            expiresAt: sessionScopeExpiry(session.expiresAt),
          })
          await setSessionCookie(ctx, { session, user: existing.user })
          if (!ctx.query.callbackURL) return ctx.json({ token: session.token, user: existing.user, session })
          return ctx.redirect(callbackURL)
        }
      }

      // Block account-wide session management and profile mutation for scoped (issued/invitation) sessions.
      if (SCOPED_SESSION_BLOCKED_PATHS.has(ctx.path)) {
        const session = await currentSession()
        if (session) {
          const { issued: issuedScope, invitation: invitationScope } = await scopesOf(session.session.id)
          if (issuedScope) {
            throw new APIError('FORBIDDEN', {
              code: 'ISSUED_SESSION_ORG_SCOPED',
              message: 'This sign-in link is scoped to a single organization.',
            })
          }
          if (invitationScope) {
            throw new APIError('FORBIDDEN', {
              code: 'INVITATION_SESSION_SCOPED',
              message: 'This sign-in link is scoped to a single invitation.',
            })
          }
        }
      }

      // Organization route guards: enforce verified email, invitation/issued session scope, and active membership.
      if (ctx.path.startsWith('/organization/')) {
        const session = await currentSession()
        if (session) {
          const { issued: issuedScope, invitation: invitationScope } = await scopesOf(session.session.id)
          if (ctx.path === '/organization/list-user-invitations') {
            if (issuedScope) {
              throw new APIError('FORBIDDEN', {
                code: 'ISSUED_SESSION_ORG_SCOPED',
                message: 'This sign-in link is scoped to a single organization.',
              })
            }
            if (invitationScope) {
              throw new APIError('FORBIDDEN', {
                code: 'INVITATION_SESSION_SCOPED',
                message: 'This sign-in link is scoped to a single invitation.',
              })
            }
            if (!session.user.emailVerified) {
              throw new APIError('FORBIDDEN', {
                code: 'EMAIL_VERIFICATION_REQUIRED',
                message: 'Verify your email before listing invitations.',
              })
            }
          } else if (ctx.path === '/organization/get-invitation') {
            const requestedId = typeof ctx.query?.id === 'string' ? ctx.query.id : ''
            const inv = requestedId ? await prisma.invitation.findUnique({ where: { id: requestedId }, select: { organizationId: true } }) : null
            if (issuedScope && (!inv || inv.organizationId !== issuedScope.organizationId)) {
              throw new APIError('FORBIDDEN', {
                code: 'ISSUED_SESSION_ORG_SCOPED',
                message: 'This sign-in link is scoped to a single organization.',
              })
            }
            if (invitationScope && (invitationScope.invitationId !== requestedId || inv?.organizationId !== invitationScope.organizationId)) {
              throw new APIError('FORBIDDEN', {
                code: 'INVITATION_SESSION_SCOPED',
                message: 'This sign-in link is scoped to a single invitation.',
              })
            }
            if (!session.user.emailVerified && !invitationScope) {
              throw new APIError('FORBIDDEN', {
                code: 'EMAIL_VERIFICATION_REQUIRED',
                message: 'Verify your email before viewing this invitation.',
              })
            }
            if (inv) {
              const existingMember = await prisma.member.findFirst({
                where: { userId: session.user.id, organizationId: inv.organizationId },
                select: { active: true },
              })
              if (existingMember && !existingMember.active) {
                throw new APIError('FORBIDDEN', {
                  code: 'MEMBER_INACTIVE',
                  message: 'Your membership in this organization has been deactivated.',
                })
              }
            }
          } else if (ctx.path === '/organization/accept-invitation') {
            const invitationId = typeof ctx.body?.invitationId === 'string' ? ctx.body.invitationId : ''
            const invitation = invitationId
              ? await prisma.invitation.findUnique({ where: { id: invitationId }, select: { id: true, organizationId: true } })
              : null
            if (issuedScope && (!invitation || invitation.organizationId !== issuedScope.organizationId)) {
              throw new APIError('FORBIDDEN', {
                code: 'ISSUED_SESSION_ORG_SCOPED',
                message: 'This sign-in link is scoped to a single organization.',
              })
            }
            if (invitationScope) {
              if (!invitation || invitationId !== invitationScope.invitationId || invitation.organizationId !== invitationScope.organizationId) {
                throw new APIError('FORBIDDEN', {
                  code: 'INVITATION_SESSION_SCOPED',
                  message: 'This sign-in link is scoped to a single invitation.',
                })
              }
            } else if (!session.user.emailVerified && !env.openSignup) {
              throw new APIError('FORBIDDEN', {
                code: 'EMAIL_VERIFICATION_REQUIRED',
                message: 'Verify your email before accepting this invitation.',
              })
            }
            if (invitation) {
              const existingMember = await prisma.member.findFirst({
                where: { userId: session.user.id, organizationId: invitation.organizationId },
                select: { active: true },
              })
              if (existingMember && !existingMember.active) {
                throw new APIError('FORBIDDEN', {
                  code: 'MEMBER_INACTIVE',
                  message: 'Your membership in this organization has been deactivated.',
                })
              }
            }
          } else if (ctx.path === '/organization/set-active') {
            const targetOrgId = await resolveOrgIdFromInput(ctx.body, ctx.query, null)
            if (issuedScope && (!targetOrgId || targetOrgId !== issuedScope.organizationId)) {
              throw new APIError('FORBIDDEN', {
                code: 'ISSUED_SESSION_ORG_SCOPED',
                message: 'This sign-in link is scoped to a single organization.',
              })
            }
            if (invitationScope && (!targetOrgId || targetOrgId !== invitationScope.organizationId)) {
              throw new APIError('FORBIDDEN', {
                code: 'INVITATION_SESSION_SCOPED',
                message: 'This sign-in link is scoped to a single invitation.',
              })
            }
            if (targetOrgId) {
              const member = await prisma.member.findFirst({
                where: { userId: session.user.id, organizationId: targetOrgId },
                select: { active: true },
              })
              if (member && !member.active) {
                throw new APIError('FORBIDDEN', {
                  code: 'MEMBER_INACTIVE',
                  message: 'Your membership in this organization has been deactivated.',
                })
              }
            }
          } else if (ctx.path !== '/organization/create' && ctx.path !== '/organization/check-slug' && ctx.path !== '/organization/list') {
            const targetOrgId = await resolveOrgIdFromInput(ctx.body, ctx.query, session.session.activeOrganizationId)
            if (issuedScope && (!targetOrgId || targetOrgId !== issuedScope.organizationId)) {
              throw new APIError('FORBIDDEN', {
                code: 'ISSUED_SESSION_ORG_SCOPED',
                message: 'This sign-in link is scoped to a single organization.',
              })
            }
            if (invitationScope && (!targetOrgId || targetOrgId !== invitationScope.organizationId)) {
              throw new APIError('FORBIDDEN', {
                code: 'INVITATION_SESSION_SCOPED',
                message: 'This sign-in link is scoped to a single invitation.',
              })
            }
            if (targetOrgId) {
              const member = await prisma.member.findFirst({
                where: { userId: session.user.id, organizationId: targetOrgId },
                select: { active: true },
              })
              if (member && !member.active) {
                throw new APIError('FORBIDDEN', {
                  code: 'MEMBER_INACTIVE',
                  message: 'Your membership in this organization has been deactivated.',
                })
              }
            } else if (await hasOnlyInactiveMemberships(session.user.id)) {
              throw new APIError('FORBIDDEN', {
                code: 'MEMBER_INACTIVE',
                message: 'Your membership has been deactivated.',
              })
            }
          }
        }
      } else if (ctx.request && !PUBLIC_OR_SIGNOUT_PATHS.some((p) => ctx.path === p || ctx.path.startsWith(p))) {
        // Reject HTTP Better Auth session lookups and actions when every membership is deactivated,
        // except `/get-session` when the user has a pending invitation to another org so `/accept-invite`
        // can detect the signed-in user and accept the new org's invitation.
        // Server-side auth.api.getSession calls (no ctx.request) stay untouched so API middleware
        // can inspect the session and emit its own 403 responses.
        const session = await currentSession()
        if (session && (await hasOnlyInactiveMemberships(session.user.id))) {
          const allowPendingInviteSession =
            ctx.path === '/get-session' && (await hasPendingInvitationForOtherOrg(session.user.id, session.user.email))
          if (!allowPendingInviteSession) {
            throw new APIError('FORBIDDEN', {
              code: 'MEMBER_INACTIVE',
              message: 'Your membership has been deactivated.',
            })
          }
        }
      }

      // Orgs are created by /v1/signup/organization (domain checks) or by Platform Operators.
      // app.ts already 404s this over HTTP; a request has ctx.request, our own server call does not.
      if (ctx.path === '/organization/create' && ctx.request && !env.openSignup) {
        const session = await currentSession()
        const operator = session ? await isUnscopedOperator(session.user.id, await scopesOf(session.session.id)) : false
        if (!operator) {
          throw new APIError('FORBIDDEN', { code: 'USE_SIGNUP_FLOW', message: 'Create an organization from the sign-up page.' })
        }
      }
      // The org ID is what people type at device enrollment and what the Org endpoint URL holds,
      // and some IDs are reserved: only a Platform Operator changes it. Renaming is fine.
      if (ctx.path === '/organization/update' && ctx.request && ctx.body?.data?.slug !== undefined) {
        const session = await currentSession()
        const operator = session ? await isUnscopedOperator(session.user.id, await scopesOf(session.session.id)) : false
        if (!operator) {
          throw new APIError('FORBIDDEN', { code: 'SLUG_CHANGE_FORBIDDEN', message: 'Ask CheckRail support to change your organization ID.' })
        }
      }
      if (ctx.path === '/sign-in/magic-link' && typeof ctx.body?.email === 'string' && (await ssoManagedEmail(ctx.body.email))) {
        throw new APIError('FORBIDDEN', { code: 'SSO_DOMAIN', message: 'Your company signs in with SSO. Use Continue with SSO instead.' })
      }
      if (ctx.path !== '/sign-up/email') return
      const email = typeof ctx.body?.email === 'string' ? ctx.body.email : ''
      const refusal = await checkSignUp(email, ctx.body?.invitationId)
      if (refusal === 'sso_domain') {
        throw new APIError('FORBIDDEN', { code: 'SSO_DOMAIN', message: 'Your company signs in with SSO. Use Continue with SSO instead.' })
      }
      if (refusal) {
        throw new APIError('FORBIDDEN', { code: 'INVITATION_REQUIRED', message: 'CheckRail accounts are by invitation. Ask your admin for an invite link.' })
      }
    }),
  },
  plugins: [
    magicLink({
      storeToken: 'hashed',
      expiresIn: SIGN_IN_LINK_TTL_SECONDS,
      // Answers the same whether or not a link goes out, so it never says who has an account.
      // No email (SMTP off): nothing is sent; an admin issues the link instead.
      sendMagicLink: async ({ email, url }) => {
        if (!emailEnabled) return
        const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() }, select: { id: true } })
        if (!user && (await checkSignIn(email, { emailVerified: true, newUser: true, proof: { via: 'email' } }))) return
        await sendMail(signInMail(email, url, SIGN_IN_LINK_TTL_SECONDS / 60)).catch((err) =>
          console.error('[mail] sign-in link failed:', err instanceof Error ? err.message : err),
        )
      },
    }),
    organization({
      teams: { enabled: true },
      invitationExpiresIn: INVITATION_TTL_SECONDS,
      // Better Auth stops at 100 of each by default; seats are enforced by the
      // commercial plan (assertCanEnroll), so these only need to stay out of the way.
      membershipLimit: 100_000,
      invitationLimit: 100_000,
      // Better Auth 1.6 calls organizationHooks.afterCreateOrganization; the older
      // organizationCreation.afterCreate key was silently ignored, so orgs created
      // through the API got no settings row or explicit admin role until task 14.
      organizationHooks: {
        afterCreateOrganization: async ({
          organization: org,
          member,
        }: {
          organization: { id: string }
          member: { id: string }
        }) => {
          // Every org gets settings with locked defaults (ADR-0005: cloud_gateway).
          await prisma.organizationSettings.upsert({
            where: { organizationId: org.id },
            update: {},
            create: { organizationId: org.id },
          })
          // New orgs start with the Agent Client allowlist on (ADR-0019 §4).
          await enableAllowlistWithDefaults(org.id)
          // Org creator gets full product access on top of BA "owner" role.
          await prisma.productRoleAssignment.createMany({
            data: [{ organizationId: org.id, memberId: member.id, role: 'admin' }],
            skipDuplicates: true,
          })
          await ensureTrialCommercial(prisma, org.id)
          // Every org's first MCP server (task 14). Dynamic import: the seed reaches
          // modules that import this file.
          const { seedCheckRailAdminsSafely } = await import('./catalog/seed-checkrail-admins.js')
          await seedCheckRailAdminsSafely(org.id, member.id)
        },
        // Invited owners and admins (the operator's first admin, CSV `admin` rows)
        // get the same explicit product role an org creator does.
        afterAcceptInvitation: async ({ member }: { member: { id: string; organizationId: string; role: string } }) => {
          if (member.role !== 'owner' && member.role !== 'admin') return
          await prisma.productRoleAssignment.createMany({
            data: [{ organizationId: member.organizationId, memberId: member.id, role: 'admin' }],
            skipDuplicates: true,
          })
        },
      },
      // No sendInvitationEmail: our invitation routes send it themselves so each
      // row reports whether its email went out (lib/invite-link.ts).
    }),
    wrapSsoPluginWithSafeFetch(
      sso({
        organizationProvisioning: {
          disabled: false,
          defaultRole: 'member',
        },
        // A provider takes no sign-ins until its domain's DNS TXT record is checked.
        domainVerification: { enabled: true, tokenPrefix: DOMAIN_VERIFICATION_PREFIX },
        provisionUserOnEveryLogin: true,
        // Runs on every SSO login, before org assignment and the session cookie: throwing stops both.
        provisionUser: async ({ user, userInfo, provider }) => {
          if (!ssoIdentityInDomain(user.email, userInfo.hd, provider)) {
            // Better Auth has already stored the IdP account, and the User when it is new: undo both.
            // ponytail: the cookieless session of an existing user is left to expire.
            await prisma.account.deleteMany({ where: { userId: user.id, providerId: provider.providerId } })
            await prisma.user.deleteMany({ where: { id: user.id, accounts: { none: {} }, members: { none: {} } } })
            // Back to the page that started the sign-in (console or device enrollment).
            const state = await getOAuthState().catch(() => null)
            const location = new URL(state?.errorURL ?? `${env.adminOrigin}/login`, env.betterAuthUrl)
            location.searchParams.set('error', 'email_domain_mismatch')
            throw new APIError('FOUND', undefined, { location: location.toString() })
          }
          await syncPlatformOperatorFromIdp(user.id, userInfo, {
            providerId: provider.providerId,
            organizationId: provider.organizationId,
            issuer: provider.issuer,
          })
        },
      }),
    ),
  ],
})

export type Auth = typeof auth
