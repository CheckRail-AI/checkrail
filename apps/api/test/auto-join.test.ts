import { strict as assert } from 'node:assert'
import { after, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { prismaBase: db } = await import('../src/db.js')
const { env } = await import('../src/env.js')
const { auth } = await import('../src/auth.js')
const { ensureTrialCommercial } = await import('../src/lib/commercial.js')
const { autoJoinProofCovers } = await import('../src/lib/auto-join.js')
const { signInLink, signInRefusal } = await import('../src/lib/onboarding.js')

describe('auto-join proof (ADR-0029)', () => {
  it('an email link covers the domain and its subdomains, nothing else', () => {
    assert.equal(autoJoinProofCovers('jo@acme.com', 'acme.com', { via: 'email' }), true)
    assert.equal(autoJoinProofCovers('jo@eu.acme.com', 'acme.com', { via: 'email' }), true)
    assert.equal(autoJoinProofCovers('jo@notacme.com', 'acme.com', { via: 'email' }), false)
    assert.equal(autoJoinProofCovers('jo@gmail.com', 'acme.com', { via: 'email' }), false)
  })

  it('Google counts only for an account the Workspace manages (hd)', () => {
    assert.equal(autoJoinProofCovers('jo@acme.com', 'acme.com', { via: 'google', hd: 'acme.com' }), true)
    assert.equal(autoJoinProofCovers('jo@acme.com', 'acme.com', { via: 'google', hd: undefined }), false)
    assert.equal(autoJoinProofCovers('jo@acme.com', 'acme.com', { via: 'google', hd: 'evil.com' }), false)
  })

  it('lets a new account through without an invitation only when it auto-joins', () => {
    const signUp = { email: 'jo@acme.com', invitation: null, ssoDomain: false, firstAccount: false, openSignup: false }
    assert.equal(signInRefusal({ emailVerified: true, newUser: true, signUp }), 'invitation_required')
    assert.equal(signInRefusal({ emailVerified: true, newUser: true, autoJoin: true, signUp }), null)
    assert.equal(signInRefusal({ emailVerified: true, newUser: true, autoJoin: true, signUp: { ...signUp, ssoDomain: true } }), 'sso_domain')
  })
})

describe('auto-join on email-link sign-in (HTTP + Postgres)', () => {
  const run = Date.now()
  const domain = `aj-${run}.example`
  const domain2 = `aj2-${run}.example`
  const orgId = `aj-${run}`
  const emails = [`ann@${domain}`, `bob@${domain}`, `cy@${domain}`, `dee@other-${run}.example`, `eli@${domain2}`]
  Object.assign(env, { openSignup: false, selfServeSignup: false })

  after(async () => {
    await db.organization.deleteMany({ where: { id: orgId } })
    await db.user.deleteMany({ where: { email: { in: emails } } })
  })

  const signIn = async (email: string) => {
    const res = await auth.handler(new Request(await signInLink(email, 600)))
    assert.equal(res.status, 302)
    return res.headers.get('location') ?? ''
  }
  const memberOf = async (email: string) =>
    db.member.findFirst({ where: { organizationId: orgId, user: { email } }, select: { id: true, role: true, active: true } })

  it('adds someone at the verified domain as a Member, once, and never re-adds a deactivated one', async () => {
    await db.organization.create({ data: { id: orgId, name: 'AJ', slug: orgId, createdAt: new Date() } })
    await ensureTrialCommercial(db, orgId)
    await db.organizationSettings.create({ data: { organizationId: orgId, domain, verifiedDomain: domain, autoJoin: true } })
    await db.organizationDomain.createMany({
      data: [
        { organizationId: orgId, domain, token: 'tok1', verifiedDomain: domain, verifiedAt: new Date() },
        { organizationId: orgId, domain: domain2, token: 'tok2', verifiedDomain: domain2, verifiedAt: new Date() },
      ],
    })

    assert.doesNotMatch(await signIn(emails[0]), /error=/)
    const ann = await memberOf(emails[0])
    assert.equal(ann?.role, 'member')
    const session = await db.session.findFirst({ where: { user: { email: emails[0] } }, orderBy: { createdAt: 'desc' } })
    assert.equal(session?.activeOrganizationId, orgId)

    // A second verified domain on the same org also auto-joins.
    assert.doesNotMatch(await signIn(emails[4]), /error=/)
    assert.equal((await memberOf(emails[4]))?.role, 'member')

    await db.member.update({ where: { id: ann!.id }, data: { active: false } })
    await signIn(emails[0])
    assert.equal((await db.member.count({ where: { organizationId: orgId, user: { email: emails[0] } } })), 1)
    assert.equal((await memberOf(emails[0]))?.active, false)

    // Another domain: no account without an invitation.
    assert.match(await signIn(emails[3]), /error=invitation_required/)
  })

  it('adds nobody when the plan is full, and nobody once an admin turns it off', async () => {
    await db.organizationCommercial.update({ where: { organizationId: orgId }, data: { seatLimit: 0 } })
    assert.doesNotMatch(await signIn(emails[1]), /error=/)
    assert.equal(await memberOf(emails[1]), null)
    await db.organizationCommercial.update({ where: { organizationId: orgId }, data: { seatLimit: 200 } })

    await db.organizationSettings.update({ where: { organizationId: orgId }, data: { autoJoin: false } })
    assert.match(await signIn(emails[2]), /error=invitation_required/)
    assert.equal(await memberOf(emails[2]), null)
  })
})
