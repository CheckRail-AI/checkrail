import { Hono } from 'hono'
import { auth } from '../auth.js'
import { prisma } from '../db.js'
import type { Prisma } from '../generated/client.js'
import { AUTH_CODE_TTL_SECONDS, ACCESS_TOKEN_TTL_SECONDS, REFRESH_TOKEN_TTL_DAYS, env } from '../env.js'
import { isAllowedRedirectUri, randomToken, verifyPkceS256 } from '../lib/pkce.js'
import { resolveSessionScope } from '../lib/onboarding.js'
import { hashRefreshToken, signDeviceAccessToken } from '../lib/tokens.js'
import { encode, initials, pageShell } from '../lib/page-shell.js'
import { signInErrorText, signInForm } from '../lib/sign-in-form.js'
import { rateLimit } from '../middleware/rate-limit.js'

export const deviceOauth = new Hono()

const DESKTOP_CLIENT_ID = 'desktop'

/** The PKCE parameters the desktop sends; everything else on the URL is dropped. */
const PKCE_FIELDS = ['client_id', 'code_challenge', 'code_challenge_method', 'redirect_uri', 'state'] as const

type AuthorizeQuery = Record<string, string | undefined>

function pkceFields(q: AuthorizeQuery): [string, string][] {
  return PKCE_FIELDS.flatMap((name) => (q[name] ? [[name, q[name]] as [string, string]] : []))
}

/** Where the sign-in page returns to: this endpoint on the public origin, with the PKCE request only. */
function authorizeUrl(q: AuthorizeQuery): string {
  return `${env.betterAuthUrl}/device/authorize?${new URLSearchParams(pkceFields(q))}`
}

/**
 * Better Auth appends `?error=` to the error URL even when it already has a
 * query, which would end up inside `state`. This last parameter absorbs it.
 */
const SSO_ERROR_MARKER = 'sso=failed'

/** The SSO error code a failed sign-in came back with, from either form of the error URL. */
function ssoErrorCode(q: AuthorizeQuery): string | undefined {
  return q.error ?? (q.sso ? (/[?&]error=([^&]*)/.exec(q.sso)?.[1] ?? 'unknown') : undefined)
}

/** Hosted sign-in for the PKCE flow (see signInForm); every path comes back to /device/authorize. */
function loginPage(returnTo: string, error: string): string {
  return pageShell({
    title: 'Sign in',
    body: signInForm({
      heading: 'Sign in to set up CheckRail Agent',
      intro: 'Use your company account. This laptop gets your organization’s managed configuration.',
      returnTo,
      errorReturn: `${returnTo}&${SSO_ERROR_MARKER}`,
      error,
    }),
  })
}

/**
 * The PKCE request, who is signed in, and the orgs they are an active Member of.
 * The org comes from the session, not the desktop: `organization_id` only picks
 * one of the signed-in user's own memberships.
 */
async function authorizeContext(q: AuthorizeQuery, headers: Headers) {
  if (q.client_id !== DESKTOP_CLIENT_ID) return { status: 400, error: 'invalid_client' } as const
  if (!q.code_challenge || (q.code_challenge_method ?? 'S256') !== 'S256') {
    return { status: 400, error: 'invalid_request', detail: 'PKCE S256 required' } as const
  }
  if (!q.redirect_uri || !isAllowedRedirectUri(q.redirect_uri)) {
    return { status: 400, error: 'invalid_request', detail: 'loopback redirect_uri required' } as const
  }

  const session = await auth.api.getSession({ headers })
  if (!session) return { login: true } as const

  const scope = await resolveSessionScope(session.session.id)
  if (scope.scoped) {
    if ('error' in scope) {
      return {
        status: 403,
        error: scope.error,
        detail: 'this sign-in link is scoped to a single invitation',
      } as const
    }
    if (q.organization_id && q.organization_id !== scope.organizationId) {
      return {
        status: 403,
        error: scope.kind === 'issued' ? 'issued_session_org_scoped' : 'invitation_session_scoped',
        detail: 'this sign-in link is scoped to a single organization',
      } as const
    }
  }
  const targetOrganizationId = scope.scoped ? scope.organizationId : q.organization_id

  const members = await prisma.member.findMany({
    where: { userId: session.user.id, active: true, ...(targetOrganizationId ? { organizationId: targetOrganizationId } : {}) },
    include: { organization: { select: { id: true, name: true } } },
    orderBy: { organization: { name: 'asc' } },
  })
  if (members.length === 0) {
    // Not a Member -> no device. See employee-onboarding.md ("No Member, no sync").
    return { status: 403, error: 'not_a_member', detail: `${session.user.email} is not an active member of an organization` } as const
  }
  return { user: session.user, members, codeChallenge: q.code_challenge, redirectUri: q.redirect_uri, state: q.state }
}

/**
 * "Continue as …" before any code is issued. Without it, any local program could
 * open this URL with its own loopback redirect and get a device token for
 * whoever is signed in to the browser. Someone in several orgs picks one here.
 */
function confirmPage(q: AuthorizeQuery, email: string, orgs: { id: string; name: string }[]): string {
  const hidden = pkceFields(q)
    .map(([name, value]) => `<input type="hidden" name="${encode(name)}" value="${encode(value)}">`)
    .join('')
  const picker =
    orgs.length === 1
      ? `<input type="hidden" name="organization_id" value="${encode(orgs[0].id)}">`
      : `<fieldset class="stack" style="border:0;padding:0;margin:0"><legend class="small muted">Organization</legend>${orgs
          .map(
            (o, i) =>
              `<label class="row"><input type="radio" name="organization_id" value="${encode(o.id)}" style="width:auto;height:auto"${i === 0 ? ' checked' : ''}> ${encode(o.name)}</label>`,
          )
          .join('')}</fieldset>`
  return pageShell({
    title: 'Set up CheckRail Agent',
    org: orgs.length === 1 ? orgs[0].name : null,
    body: `<main class="narrow"><div class="stack"><h1>Set up CheckRail Agent on this laptop?</h1><p class="muted">${
      orgs.length === 1
        ? `This laptop gets the managed configuration for <b>${encode(orgs[0].name)}</b>.`
        : 'You are in more than one organization. This laptop gets the managed configuration of the one you pick.'
    }</p></div>
<div class="who"><span class="avatar" aria-hidden="true">${encode(initials(email))}</span><div class="grow"><span class="small muted">Signed in as</span><b>${encode(email)}</b></div></div>
<form method="post" action="/device/authorize" class="stack" id="confirm">${hidden}${picker}</form>
<p class="small muted">Didn't start this from CheckRail Agent? Close this tab.</p>
<div class="actions"><button class="btn btn-ghost" id="switch" type="button">Use a different account</button>
<button class="btn btn-primary" type="submit" form="confirm">Continue as ${encode(email)}</button></div></main>
<script>
document.getElementById('switch').addEventListener('click', async () => {
  await fetch('/api/auth/sign-out', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: '{}' })
  location.reload()
})
</script>`,
  })
}

deviceOauth.get('/device/authorize', async (c) => {
  const q = c.req.query()
  const ctx = await authorizeContext({ ...q, organization_id: undefined }, c.req.raw.headers)
  if ('login' in ctx) return c.html(loginPage(authorizeUrl(q), signInErrorText(ssoErrorCode(q))))
  if ('error' in ctx) return c.json({ error: ctx.error, detail: ctx.detail }, ctx.status)
  return c.html(confirmPage(q, ctx.user.email, ctx.members.map((m) => m.organization)))
})

deviceOauth.post('/device/authorize', async (c) => {
  // The confirm form posts from the API's configured origin only; never trust
  // the request's Host header as a fallback.
  const origin = c.req.header('origin')
  if (origin !== new URL(env.betterAuthUrl).origin) {
    return c.json({ error: 'access_denied', detail: 'trusted Origin header required' }, 403)
  }
  const q = Object.fromEntries((await c.req.formData()).entries()) as AuthorizeQuery
  const ctx = await authorizeContext(q, c.req.raw.headers)
  if ('login' in ctx) return c.json({ error: 'login_required' }, 401)
  if ('error' in ctx) return c.json({ error: ctx.error, detail: ctx.detail }, ctx.status)
  if (ctx.members.length !== 1) {
    return c.json({ error: 'invalid_request', detail: 'organization_id required: you are in more than one organization' }, 400)
  }
  const [member] = ctx.members
  const { organization } = member
  const { user } = ctx

  const code = randomToken(32)
  await prisma.deviceAuthCode.create({
    data: {
      // Store only the SHA-256 digest at rest so a DB read cannot replay live auth codes.
      code: hashRefreshToken(code),
      codeChallenge: ctx.codeChallenge,
      codeChallengeMethod: 'S256',
      redirectUri: ctx.redirectUri,
      organizationId: organization.id,
      memberId: member.id,
      userId: user.id,
      expiresAt: new Date(Date.now() + AUTH_CODE_TTL_SECONDS * 1000),
    },
  })

  const redirect = new URL(ctx.redirectUri)
  redirect.searchParams.set('code', code)
  if (ctx.state) redirect.searchParams.set('state', ctx.state)
  return c.redirect(redirect.toString(), 302)
})

async function issueTokenPair(
  opts: {
    organizationId: string
    memberId: string
    deviceId: string | null
    rotatedFromId?: string
  },
  db: Prisma.TransactionClient = prisma,
) {
  const refreshToken = randomToken(48)
  const row = await db.deviceToken.create({
    data: {
      organizationId: opts.organizationId,
      memberId: opts.memberId,
      deviceId: opts.deviceId,
      rotatedFromId: opts.rotatedFromId ?? null,
      tokenHash: hashRefreshToken(refreshToken),
      expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 24 * 3600 * 1000),
    },
  })
  const accessToken = signDeviceAccessToken({
    sub: opts.memberId,
    org: opts.organizationId,
    tid: row.id,
    did: opts.deviceId,
  })
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: 'Bearer' as const,
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
  }
}

deviceOauth.post('/oauth/token', rateLimit({ windowMs: 60_000, max: 20 }), async (c) => {
  const contentType = c.req.header('content-type') ?? ''
  let rawBody: Record<string, unknown> | null = null
  if (contentType.includes('json')) {
    const parsed = await c.req.json<unknown>().catch(() => null)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      rawBody = parsed as Record<string, unknown>
    }
  } else {
    const fd = await c.req.formData().catch(() => null)
    if (fd) rawBody = Object.fromEntries(fd.entries())
  }
  if (!rawBody) return c.json({ error: 'invalid_request' }, 400)
  const body: Record<string, string> = {}
  for (const [k, v] of Object.entries(rawBody)) {
    if (typeof v !== 'string') return c.json({ error: 'invalid_request' }, 400)
    body[k] = v
  }

  if (body.grant_type === 'authorization_code') {
    const { code, code_verifier: verifier, redirect_uri: redirectUri } = body
    if (!code || !verifier || !redirectUri) return c.json({ error: 'invalid_request' }, 400)

    const now = new Date()
    const codeHash = hashRefreshToken(code)
    const authCode = await prisma.deviceAuthCode.findUnique({ where: { code: codeHash } })
    // Verify binding and PKCE S256 before consuming the code so a wrong verifier cannot burn it.
    if (
      !authCode ||
      authCode.usedAt ||
      authCode.expiresAt <= now ||
      authCode.redirectUri !== redirectUri ||
      !verifyPkceS256(verifier, authCode.codeChallenge)
    ) {
      return c.json({ error: 'invalid_grant' }, 400)
    }

    // Atomically consume the code — concurrent replay returns count 0.
    const consumed = await prisma.deviceAuthCode.updateMany({
      where: { id: authCode.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    })
    if (consumed.count !== 1) return c.json({ error: 'invalid_grant' }, 400)

    const member = await prisma.member.findUnique({ where: { id: authCode.memberId } })
    if (!member || !member.active) return c.json({ error: 'access_revoked' }, 403)

    return c.json(
      await issueTokenPair({
        organizationId: authCode.organizationId,
        memberId: authCode.memberId,
        deviceId: null,
      }),
    )
  }

  if (body.grant_type === 'refresh_token') {
    const token = body.refresh_token
    if (!token) return c.json({ error: 'invalid_request' }, 400)

    const now = new Date()
    const row = await prisma.deviceToken.findUnique({
      where: { tokenHash: hashRefreshToken(token) },
    })
    if (!row || row.expiresAt <= now) return c.json({ error: 'invalid_grant' }, 400)

    const revokeFamily = () =>
      prisma.deviceToken.updateMany({
        where: {
          organizationId: row.organizationId,
          memberId: row.memberId,
          deviceId: row.deviceId,
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
      })

    // Offboarding and device-revocation enforcement: inactive member or revoked device cannot refresh.
    const accessRevoked = async () => {
      const [member, device] = await Promise.all([
        prisma.member.findUnique({ where: { id: row.memberId } }),
        row.deviceId
          ? prisma.device.findUnique({ where: { id: row.deviceId }, select: { id: true, revokedAt: true } })
          : null,
      ])
      return !member?.active || Boolean(row.deviceId && (!device || device.revokedAt))
    }

    // Every refusal kills the whole chain: a rotated token replayed is assumed theft. Deactivation revokes
    // the tokens too, so the reason comes from the member and device: CheckRail Agent tears down on
    // access_revoked, but only signs out on invalid_grant.
    const refuse = async (revoked: boolean) => {
      await revokeFamily()
      return revoked ? c.json({ error: 'access_revoked' }, 403) : c.json({ error: 'invalid_grant' }, 400)
    }
    const revoked = await accessRevoked()
    if (row.revokedAt || revoked) return refuse(revoked)

    // Atomically revoke the presented token and mint its successor in one transaction.
    // A concurrent replay blocks on the row lock, sees count === 0 after commit, and revokes the family.
    const pair = await prisma.$transaction(async (tx) => {
      const claimed = await tx.deviceToken.updateMany({
        where: { id: row.id, revokedAt: null },
        data: { revokedAt: now },
      })
      if (claimed.count === 0) return null
      return issueTokenPair(
        {
          organizationId: row.organizationId,
          memberId: row.memberId,
          deviceId: row.deviceId,
          rotatedFromId: row.id,
        },
        tx,
      )
    })
    // Read again: the member may have been deactivated since the check above.
    if (!pair) return refuse(await accessRevoked())
    return c.json(pair)
  }

  return c.json({ error: 'unsupported_grant_type' }, 400)
})
