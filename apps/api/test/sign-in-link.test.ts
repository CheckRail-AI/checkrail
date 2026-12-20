import { strict as assert } from 'node:assert'
import { after, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { prismaBase: db } = await import('../src/db.js')
const { env } = await import('../src/env.js')
const { auth } = await import('../src/auth.js')
const { buildPublicRoutes, publicRoutes } = await import('../src/routes/public.js')
const { signInLink } = await import('../src/lib/onboarding.js')

// No passwords: an invite link signs a new invitee in without marking emailVerified
// or triggering cross-org auto-join; an existing account needs its own sign-in.
describe('joining from an invite link (HTTP + Postgres)', () => {
  const run = Date.now()
  const orgId = `sil-${run}`
  const inviterEmail = `inviter-${run}@sil.test`
  const newEmail = `new-${run}@sil.test`
  const smtpEmail = `smtp-${run}@sil.test`
  const prevMode = env.deploymentMode
  Object.assign(env, { openSignup: false, selfServeSignup: false, deploymentMode: 'self_hosted' })

  after(async () => {
    env.deploymentMode = prevMode
    await db.organization.deleteMany({ where: { id: orgId } })
    await db.user.deleteMany({ where: { email: { in: [inviterEmail, newEmail, smtpEmail] } } })
  })

  const follow = (url: string) => auth.handler(new Request(url))
  const join = (id: string) => publicRoutes.request(`/v1/public/invitations/${id}/sign-in`, { method: 'POST', headers: { 'x-forwarded-for': `203.0.113.${run % 250}` } })

  it('signs in a new invitee without verifying email, and refuses existing accounts', async () => {
    await db.organization.create({ data: { id: orgId, name: 'Sil', slug: orgId, createdAt: new Date() } })
    const inviter = await db.user.create({ data: { id: `u-${run}`, email: inviterEmail, name: 'Inviter', emailVerified: true, createdAt: new Date(), updatedAt: new Date() } })
    const expiresAt = new Date(Date.now() + 3_600_000)
    const invite = (id: string, email: string) => db.invitation.create({ data: { id, organizationId: orgId, email, role: 'member', expiresAt, inviterId: inviter.id } })
    await invite(`inv-new-${run}`, newEmail)
    await invite(`inv-old-${run}`, inviterEmail)
    await invite(`inv-smtp-${run}`, smtpEmail)

    const res = await join(`inv-new-${run}`)
    assert.equal(res.status, 200)
    const { url } = (await res.json()) as { url: string }
    const signedIn = await follow(url)
    assert.equal(signedIn.status, 302)
    assert.match(signedIn.headers.get('location') ?? '', /\/accept-invite\?id=inv-new-.*&sso=1$/)
    assert.ok(signedIn.headers.getSetCookie().some((c) => c.includes('session_token')))
    // Invitation-derived sign-ins never prove mailbox ownership.
    assert.equal((await db.user.findUniqueOrThrow({ where: { email: newEmail } })).emailVerified, false)
    // The link works once.
    assert.match((await follow(url)).headers.get('location') ?? '', /error=INVALID_TOKEN/)

    assert.equal((await join(`inv-old-${run}`)).status, 409)
    assert.equal((await join('no-such-invitation')).status, 404)

    // Cloud mode with SMTP off refuses JSON sign-in links (503 email_not_configured).
    env.deploymentMode = 'cloud'
    const cloudRefused = await join(`inv-smtp-${run}`)
    assert.equal(cloudRefused.status, 503)
    assert.equal(((await cloudRefused.json()) as { error?: string }).error, 'email_not_configured')
    env.deploymentMode = 'self_hosted'

    // When SMTP is enabled, the sign-in link is emailed (never returned in JSON) and verifies email on click.
    const sent: { to: string; text: string }[] = []
    const smtpRoutes = buildPublicRoutes({
      emailEnabled: true,
      sendMail: async (mail) => {
        sent.push({ to: mail.to, text: mail.text })
        return 'sent'
      },
    })
    const smtpRes = await smtpRoutes.request(`/v1/public/invitations/inv-smtp-${run}/sign-in`, {
      method: 'POST',
      headers: { 'x-forwarded-for': `203.0.113.${(run + 1) % 250}` },
    })
    assert.equal(smtpRes.status, 200)
    const smtpBody = (await smtpRes.json()) as { emailed?: boolean; url?: string }
    assert.equal(smtpBody.emailed, true)
    assert.equal(smtpBody.url, undefined)
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.to, smtpEmail)
    const emailedUrl = sent[0]?.text.match(/https?:\/\/\S+/)?.[0]
    assert.ok(emailedUrl && emailedUrl.includes('/magic-link/verify?token='))

    // Redeeming the emailed invitation link verifies the user's email address.
    const smtpSignedIn = await follow(emailedUrl!)
    assert.equal(smtpSignedIn.status, 302)
    assert.equal((await db.user.findUniqueOrThrow({ where: { email: smtpEmail } })).emailVerified, true)

    // On SMTP delivery failure, return 502 without leaking a URL and delete the created token.
    const failEmail = `smtp-fail-${run}@sil.test`
    await invite(`inv-smtp-fail-${run}`, failEmail)
    const beforeCount = await db.verification.count({ where: { identifier: { startsWith: 'invitation-sign-in:' } } })
    const failingSmtpRoutes = buildPublicRoutes({
      emailEnabled: true,
      sendMail: async () => {
        throw new Error('smtp unavailable')
      },
    })
    const failRes = await failingSmtpRoutes.request(`/v1/public/invitations/inv-smtp-fail-${run}/sign-in`, {
      method: 'POST',
      headers: { 'x-forwarded-for': `203.0.113.${(run + 2) % 250}` },
    })
    assert.equal(failRes.status, 502)
    const failBody = (await failRes.json()) as { error?: string; url?: string }
    assert.equal(failBody.error, 'mail_delivery_failed')
    assert.equal(failBody.url, undefined)
    const afterCount = await db.verification.count({ where: { identifier: { startsWith: 'invitation-sign-in:' } } })
    assert.equal(afterCount, beforeCount, 'created invitation-sign-in token cleaned up on SMTP failure')
  })

  it('signs an existing account in with an issued link (what an admin passes on when email is off)', async () => {
    const res = await follow(await signInLink(inviterEmail, 600))
    assert.equal(res.status, 302)
    assert.ok(res.headers.getSetCookie().some((c) => c.includes('session_token')))
  })
})
