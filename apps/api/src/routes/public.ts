import { Hono } from 'hono'
import { env } from '../env.js'
import { prisma } from '../db.js'
import { consentRequired } from '../lib/consent.js'
import { isPendingInvitation } from '../lib/invite-link.js'
import { emailEnabled, sendMail, signInMail } from '../lib/mailer.js'
import { hashVerificationToken, INVITATION_SIGN_IN_PREFIX, signInLink, SIGN_IN_LINK_TTL_SECONDS, ssoManagedEmail } from '../lib/onboarding.js'
import { rateLimit } from '../middleware/rate-limit.js'

export interface PublicRoutesDeps {
  emailEnabled?: boolean
  sendMail?: typeof sendMail
}

export function buildPublicRoutes(deps: PublicRoutesDeps = {}): Hono {
  const routes = new Hono()
  const mailEnabled = deps.emailEnabled ?? emailEnabled
  const deliverMail = deps.sendMail ?? sendMail

  routes.get('/v1/public/invitations/:id', async (c) => {
    const invitation = await prisma.invitation.findUnique({
      where: { id: c.req.param('id') },
      include: { organization: { select: { name: true, slug: true } } },
    })
    if (!invitation || !isPendingInvitation(invitation)) {
      return c.json({ error: 'not_found' }, 404)
    }

    return c.json({
      organizationName: invitation.organization.name,
      organizationSlug: invitation.organization.slug,
      email: invitation.email,
      expiresAt: invitation.expiresAt.toISOString(),
      // SSO domain: accept through the IdP, never with a new password.
      sso: await ssoManagedEmail(invitation.email),
      // An account already has this email: it signs in (Google, email link) before accepting.
      existingUser: !!(await prisma.user.findUnique({ where: { email: invitation.email.toLowerCase() }, select: { id: true } })),
    })
  })

  /**
   * Join from the invite link without a password. Only for an address with no account yet,
   * so a leaked invite link never opens an existing account (and that person's other orgs).
   * When SMTP is enabled, the sign-in link is emailed to the invitee instead of returned in JSON.
   * Every invitation-derived sign-in is tagged and scoped strictly to this invitation/org.
   */
  routes.post('/v1/public/invitations/:id/sign-in', rateLimit({ windowMs: 60_000, max: 10 }), async (c) => {
    const invitation = await prisma.invitation.findUnique({ where: { id: c.req.param('id') } })
    if (!invitation || !isPendingInvitation(invitation)) return c.json({ error: 'not_found' }, 404)
    if (await ssoManagedEmail(invitation.email)) return c.json({ error: 'sso_domain' }, 403)
    if (await prisma.user.findUnique({ where: { email: invitation.email.toLowerCase() }, select: { id: true } })) {
      return c.json({ error: 'sign_in_required' }, 409)
    }
    const back = `${env.adminOrigin}/accept-invite?id=${encodeURIComponent(invitation.id)}`
    if (mailEnabled) {
      const url = await signInLink(invitation.email, SIGN_IN_LINK_TTL_SECONDS, `${back}&sso=1`, {
        via: 'invitation-email',
        invitationId: invitation.id,
        organizationId: invitation.organizationId,
      })
      try {
        await deliverMail(signInMail(invitation.email, url, SIGN_IN_LINK_TTL_SECONDS / 60))
        return c.json({ emailed: true })
      } catch (err) {
        console.error('[mail] invitation sign-in link failed:', err instanceof Error ? err.message : err)
        const token = new URL(url).searchParams.get('token')
        if (token) {
          const { auth } = await import('../auth.js')
          const ctx = await auth.$context
          await ctx.internalAdapter
            .deleteVerificationByIdentifier(`${INVITATION_SIGN_IN_PREFIX}${hashVerificationToken(token)}`)
            .catch(() => {})
        }
        return c.json({ error: 'mail_delivery_failed' }, 502)
      }
    }
    if (env.deploymentMode === 'cloud') {
      return c.json({ error: 'email_not_configured' }, 503)
    }
    const url = await signInLink(invitation.email, SIGN_IN_LINK_TTL_SECONDS, `${back}&sso=1`, {
      via: 'invitation',
      invitationId: invitation.id,
      organizationId: invitation.organizationId,
    })
    return c.json({ url })
  })

  /** What the sign-in pages may offer: "Forgot password?" only when email goes out, Google when configured, our legal pages on the hosted service. */
  routes.get('/v1/public/auth-config', (c) => c.json({ emailEnabled: mailEnabled, selfServeSignup: env.selfServeSignup, google: !!env.google, legal: consentRequired() }))

  return routes
}

export const publicRoutes = buildPublicRoutes()
