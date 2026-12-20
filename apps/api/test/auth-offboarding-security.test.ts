import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'

const { prismaBase: db } = await import('../src/db.js')
const { env } = await import('../src/env.js')
const { auth } = await import('../src/auth.js')
const { buildApp } = await import('../src/app.js')
const { buildPublicRoutes, publicRoutes } = await import('../src/routes/public.js')
const { admin } = await import('../src/routes/admin.js')
const { operator } = await import('../src/routes/operator.js')
const { ensureTrialCommercial } = await import('../src/lib/commercial.js')
const { autoJoinOnSignIn } = await import('../src/lib/auto-join.js')
const { issueSignInLink } = await import('../src/lib/onboarding.js')
const { grantPlatformOperator } = await import('../src/middleware/operator.js')
const { syncPlatformOperatorFromIdp } = await import('../src/lib/operator-idp-sync.js')

function cookieHeader(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ')
}

describe('invitation sign-in isolation: cross-org auto-join, emailed invite verification, and org-scoped issued sessions (HTTP + Postgres)', () => {
  const run = Date.now()
  const attackerOrgId = `sec-atk-${run}`
  const victimOrgId = `sec-vic-${run}`
  const victimDomain = `victim-${run}.example`
  const inviterEmail = `inviter-${run}@atk.test`
  const victimEmail = `alice@${victimDomain}`
  const emailedVictimEmail = `carol@${victimDomain}`
  const attackerInvId = `inv-atk-${run}`
  const victimInvId = `inv-vic-${run}`
  const emailedInvId = `inv-email-${run}`
  const prevDeploymentMode = env.deploymentMode

  before(async () => {
    Object.assign(env, { openSignup: false, selfServeSignup: false, deploymentMode: 'self_hosted' })
    await db.organization.createMany({
      data: [
        { id: attackerOrgId, name: 'Attacker Org', slug: attackerOrgId, createdAt: new Date() },
        { id: victimOrgId, name: 'Victim Corp', slug: victimOrgId, createdAt: new Date() },
      ],
    })
    await ensureTrialCommercial(db, attackerOrgId)
    await ensureTrialCommercial(db, victimOrgId)
    await db.organizationSettings.create({
      data: { organizationId: victimOrgId, domain: victimDomain, verifiedDomain: victimDomain, autoJoin: true },
    })
    await db.organizationDomain.create({
      data: { organizationId: victimOrgId, domain: victimDomain, token: 'tok', verifiedDomain: victimDomain, verifiedAt: new Date() },
    })
    const inviter = await db.user.create({
      data: { id: `u-inv-${run}`, email: inviterEmail, name: 'Inviter', emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    })
    const expiresAt = new Date(Date.now() + 3_600_000)
    await db.invitation.createMany({
      data: [
        { id: attackerInvId, organizationId: attackerOrgId, email: victimEmail, role: 'member', expiresAt, inviterId: inviter.id },
        { id: victimInvId, organizationId: victimOrgId, email: victimEmail, role: 'admin', expiresAt, inviterId: inviter.id },
        { id: emailedInvId, organizationId: attackerOrgId, email: emailedVictimEmail, role: 'member', expiresAt, inviterId: inviter.id },
      ],
    })
  })

  after(async () => {
    env.deploymentMode = prevDeploymentMode
    await db.organization.deleteMany({ where: { id: { in: [attackerOrgId, victimOrgId] } } })
    await db.user.deleteMany({ where: { email: { in: [inviterEmail, victimEmail, emailedVictimEmail] } } })
  })

  it('refuses JSON invitation sign-in links in cloud mode when SMTP is disabled, and verifies email without auto-join when emailed', async () => {
    // Cloud mode + SMTP off -> 503 email_not_configured.
    env.deploymentMode = 'cloud'
    const refused = await publicRoutes.request(`/v1/public/invitations/${emailedInvId}/sign-in`, {
      method: 'POST',
      headers: { 'x-forwarded-for': `198.51.100.${(run % 150) + 10}` },
    })
    assert.equal(refused.status, 503)
    assert.equal(((await refused.json()) as { error?: string }).error, 'email_not_configured')

    // Cloud mode + SMTP on -> emails the link (`via: 'invitation-email'`), sets emailVerified=true, suppresses initial auto-join.
    const sent: string[] = []
    const smtpRoutes = buildPublicRoutes({
      emailEnabled: true,
      sendMail: async (mail) => {
        sent.push(mail.text)
        return 'sent'
      },
    })
    const res = await smtpRoutes.request(`/v1/public/invitations/${emailedInvId}/sign-in`, {
      method: 'POST',
      headers: { 'x-forwarded-for': `198.51.100.${(run % 150) + 11}` },
    })
    assert.equal(res.status, 200)
    const body = (await res.json()) as { emailed?: boolean; url?: string }
    assert.equal(body.emailed, true)
    assert.equal(body.url, undefined)
    const link = sent[0]?.match(/https?:\/\/\S+/)?.[0]
    assert.ok(link)

    const verify = await auth.handler(new Request(link!))
    assert.equal(verify.status, 302)
    const emailedUser = await db.user.findUniqueOrThrow({ where: { email: emailedVictimEmail } })
    assert.equal(emailedUser.emailVerified, true, 'emailed invitation link proves the mailbox so Google/SSO linking works')
    assert.equal(
      await db.member.findFirst({ where: { organizationId: victimOrgId, userId: emailedUser.id } }),
      null,
      'emailed invitation sign-in still suppresses initial auto-join into another org',
    )

    env.deploymentMode = 'self_hosted'
  })

  it('blocks cross-org auto-join, pending-invite hijack, and cross-org issued sessions, while allowing the matching invite', async () => {
    const signInRes = await publicRoutes.request(`/v1/public/invitations/${attackerInvId}/sign-in`, {
      method: 'POST',
      headers: { 'x-forwarded-for': `198.51.100.${(run % 200) + 1}` },
    })
    assert.equal(signInRes.status, 200)
    const { url } = (await signInRes.json()) as { url: string }

    const verifyRes = await auth.handler(new Request(url))
    assert.equal(verifyRes.status, 302)
    const cookie = cookieHeader(verifyRes)
    assert.ok(cookie.includes('session_token'))

    const user = await db.user.findUniqueOrThrow({ where: { email: victimEmail } })
    assert.equal(user.emailVerified, false, 'JSON invitation sign-in must never verify email')

    // Must NOT auto-join Victim Corp even though Victim Corp has autoJoin=true for victimDomain.
    const victimMember = await db.member.findFirst({ where: { organizationId: victimOrgId, userId: user.id } })
    assert.equal(victimMember, null, 'invitation sign-in must never trigger verified-domain auto-join')

    // Direct call to autoJoinOnSignIn must also refuse invitation/unverified users.
    const sess = await db.session.findFirstOrThrow({ where: { userId: user.id } })
    await autoJoinOnSignIn(sess, 'invitation')
    await autoJoinOnSignIn(sess, 'email')
    assert.equal(await db.member.findFirst({ where: { organizationId: victimOrgId, userId: user.id } }), null)

    const app = buildApp()
    const authHeaders = { cookie, origin: env.adminOrigin, 'content-type': 'application/json' }

    // Cannot list pending invitations across orgs without verified email.
    const listRes = await app.request('/api/auth/organization/list-user-invitations', { headers: { cookie, origin: env.adminOrigin } })
    assert.equal(listRes.status, 403)

    // Cannot inspect another org's invitation.
    const getOtherRes = await app.request(`/api/auth/organization/get-invitation?id=${encodeURIComponent(victimInvId)}`, {
      headers: { cookie, origin: env.adminOrigin },
    })
    assert.equal(getOtherRes.status, 403)

    // Cannot accept Victim Corp's pending invitation.
    const hijackRes = await app.request('/api/auth/organization/accept-invitation', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ invitationId: victimInvId }),
    })
    assert.equal(hijackRes.status, 403)
    assert.equal(await db.member.findFirst({ where: { organizationId: victimOrgId, userId: user.id } }), null)

    // CAN accept the matching invitation that issued this sign-in.
    const acceptOwnRes = await app.request('/api/auth/organization/accept-invitation', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ invitationId: attackerInvId }),
    })
    assert.equal(acceptOwnRes.status, 200)
    const ownMember = await db.member.findFirst({ where: { organizationId: attackerOrgId, userId: user.id } })
    assert.ok(ownMember, 'matching invitation accepted')
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified, false)

    // Even if the user's email is later verified, a pre-existing invitation-session stays restricted.
    await db.user.update({ where: { id: user.id }, data: { emailVerified: true } })
    const listStillScoped = await app.request('/api/auth/organization/list-user-invitations', {
      headers: { cookie, origin: env.adminOrigin },
    })
    assert.equal(listStillScoped.status, 403)
    assert.equal(((await listStillScoped.json()) as { code?: string }).code, 'INVITATION_SESSION_SCOPED')
    const getOtherStillScoped = await app.request(`/api/auth/organization/get-invitation?id=${encodeURIComponent(victimInvId)}`, {
      headers: { cookie, origin: env.adminOrigin },
    })
    assert.equal(getOtherStillScoped.status, 403)
    assert.equal(((await getOtherStillScoped.json()) as { code?: string }).code, 'INVITATION_SESSION_SCOPED')
    const setActiveNullInv = await app.request('/api/auth/organization/set-active', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ organizationId: null }),
    })
    assert.equal(setActiveNullInv.status, 403)
    assert.equal(((await setActiveNullInv.json()) as { code?: string }).code, 'INVITATION_SESSION_SCOPED')
    await db.user.update({ where: { id: user.id }, data: { emailVerified: false } })

    // Second-order bypass check: attacker admin issues a hand-shared sign-in link for the
    // newly joined plain member (SMTP off); redeeming it must NOT verify email, must NOT
    // trigger auto-join into Victim Corp, and must NOT unlock Victim Corp's pending invitation.
    const attackerAdminEmail = `atk-admin-${run}@atk.test`
    const prevOpenSignup = env.openSignup
    env.openSignup = true
    const atkAdminSignUp = await auth.api.signUpEmail({
      body: { email: attackerAdminEmail, password: 'Sup3rSecret!Pass', name: 'Atk Admin' },
      asResponse: true,
    })
    env.openSignup = prevOpenSignup
    const atkAdminCookie = cookieHeader(atkAdminSignUp)
    const atkAdminUserId = ((await atkAdminSignUp.json()) as { user: { id: string } }).user.id
    await db.member.create({
      data: { id: `m-atk-admin-${run}`, organizationId: attackerOrgId, userId: atkAdminUserId, role: 'owner', createdAt: new Date() },
    })
    await db.session.updateMany({ where: { userId: atkAdminUserId }, data: { activeOrganizationId: attackerOrgId } })

    const issueRes = await admin.request(`/v1/members/${ownMember!.id}/sign-in-link`, {
      method: 'POST',
      headers: { cookie: atkAdminCookie },
    })
    assert.equal(issueRes.status, 200)
    const issuedBody = (await issueRes.json()) as { emailed: boolean; link?: string }
    assert.equal(issuedBody.emailed, false)
    assert.ok(issuedBody.link)

    const issuedVerify = await auth.handler(new Request(issuedBody.link!))
    assert.equal(issuedVerify.status, 302)
    const issuedCookie = cookieHeader(issuedVerify)
    assert.ok(issuedCookie.includes('session_token'))

    assert.equal((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified, false, 'hand-shared issued link must never verify email')
    assert.equal(await db.member.findFirst({ where: { organizationId: victimOrgId, userId: user.id } }), null, 'hand-shared issued link must never trigger auto-join')

    const listAfterIssued = await app.request('/api/auth/organization/list-user-invitations', {
      headers: { cookie: issuedCookie, origin: env.adminOrigin },
    })
    assert.equal(listAfterIssued.status, 403)

    const acceptVictimAfterIssued = await app.request('/api/auth/organization/accept-invitation', {
      method: 'POST',
      headers: { cookie: issuedCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ invitationId: victimInvId }),
    })
    assert.equal(acceptVictimAfterIssued.status, 403)
    assert.equal(await db.member.findFirst({ where: { organizationId: victimOrgId, userId: user.id } }), null)

    // When SMTP is enabled and mail delivery fails, issueSignInLink must never leak `link` and flags deliveryFailed.
    const failedSmtp = await issueSignInLink(
      { id: user.id, email: victimEmail },
      attackerOrgId,
      {
        emailEnabled: true,
        sendMail: async () => {
          throw new Error('smtp down')
        },
      },
    )
    assert.equal(failedSmtp.emailed, false)
    assert.equal(failedSmtp.deliveryFailed, true)
    assert.equal(failedSmtp.link, undefined)

    // Existing user with emailVerified: true redeeming a hand-shared issued-sign-in: link
    // must NOT auto-join another org, and the resulting session is strictly org-scoped
    // (blocks list-user-invitations, cross-org accept/get-invitation, and cross-org set-active).
    const verifiedVictimEmail = `bob@${victimDomain}`
    const verifiedUser = await db.user.create({
      data: {
        id: `u-ver-${run}`,
        email: verifiedVictimEmail,
        name: 'Verified Bob',
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    })
    await db.member.create({
      data: { id: `m-ver-atk-${run}`, organizationId: attackerOrgId, userId: verifiedUser.id, role: 'member', active: true, createdAt: new Date() },
    })
    const bobVictimInvId = `inv-bob-vic-${run}`
    await db.invitation.create({
      data: {
        id: bobVictimInvId,
        organizationId: victimOrgId,
        email: verifiedVictimEmail,
        role: 'member',
        status: 'pending',
        expiresAt: new Date(Date.now() + 3_600_000),
        inviterId: atkAdminUserId,
      },
    })
    const verifiedIssued = await issueSignInLink({ id: verifiedUser.id, email: verifiedVictimEmail }, attackerOrgId, { emailEnabled: false })
    assert.equal(verifiedIssued.emailed, false)
    assert.ok(verifiedIssued.link)
    const verifiedRedeem = await auth.handler(new Request(verifiedIssued.link!))
    assert.equal(verifiedRedeem.status, 302)
    const bobIssuedCookie = cookieHeader(verifiedRedeem)
    assert.ok(bobIssuedCookie.includes('session_token'))
    assert.equal(
      await db.member.findFirst({ where: { organizationId: victimOrgId, userId: verifiedUser.id } }),
      null,
      'hand-shared issued link must never auto-join an already-verified user into another org',
    )

    // Issued session is strictly org-scoped even for an emailVerified=true user.
    const bobList = await app.request('/api/auth/organization/list-user-invitations', {
      headers: { cookie: bobIssuedCookie, origin: env.adminOrigin },
    })
    assert.equal(bobList.status, 403)
    const bobGetVictimInv = await app.request(`/api/auth/organization/get-invitation?id=${encodeURIComponent(bobVictimInvId)}`, {
      headers: { cookie: bobIssuedCookie, origin: env.adminOrigin },
    })
    assert.equal(bobGetVictimInv.status, 403)
    const bobAcceptVictimInv = await app.request('/api/auth/organization/accept-invitation', {
      method: 'POST',
      headers: { cookie: bobIssuedCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ invitationId: bobVictimInvId }),
    })
    assert.equal(bobAcceptVictimInv.status, 403)
    const bobSetActiveVictim = await app.request('/api/auth/organization/set-active', {
      method: 'POST',
      headers: { cookie: bobIssuedCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId: victimOrgId }),
    })
    assert.equal(bobSetActiveVictim.status, 403)
    const bobSetActiveNull = await app.request('/api/auth/organization/set-active', {
      method: 'POST',
      headers: { cookie: bobIssuedCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId: null }),
    })
    assert.equal(bobSetActiveNull.status, 403)
    assert.equal(((await bobSetActiveNull.json()) as { code?: string }).code, 'ISSUED_SESSION_ORG_SCOPED')

    const bobSetActiveMismatch = await app.request('/api/auth/organization/set-active', {
      method: 'POST',
      headers: { cookie: bobIssuedCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId: attackerOrgId, organizationSlug: victimOrgId }),
    })
    assert.equal(bobSetActiveMismatch.status, 400)
    assert.equal(((await bobSetActiveMismatch.json()) as { code?: string }).code, 'ORGANIZATION_MISMATCH')

    const bobSetActiveOwn = await app.request('/api/auth/organization/set-active', {
      method: 'POST',
      headers: { cookie: bobIssuedCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId: attackerOrgId }),
    })
    assert.equal(bobSetActiveOwn.status, 200)

    // Sliding session past 7 days must NEVER drop the issued-session org scope:
    // 1. Trigger Better Auth's sliding refresh (`updateSession`) by putting session.expiresAt within updateAge (< 6 days left)
    //    and verify `databaseHooks.session.update.after` extends `issued-session:` well past the new session.expiresAt.
    const bobSession = await db.session.findFirstOrThrow({ where: { userId: verifiedUser.id } })
    const scopeId = `issued-session:${bobSession.id}`
    const initialScope = await db.verification.findFirstOrThrow({ where: { identifier: scopeId } })
    assert.ok(initialScope.expiresAt.getTime() > bobSession.expiresAt.getTime(), 'initial scope outlives session')

    await db.verification.updateMany({ where: { identifier: scopeId }, data: { expiresAt: new Date(Date.now() + 2 * 86_400_000) } })
    await db.session.update({
      where: { id: bobSession.id },
      data: { expiresAt: new Date(Date.now() + 5 * 86_400_000), updatedAt: new Date(Date.now() - 2 * 86_400_000) },
    })
    const refreshed = await app.request('/api/auth/get-session', {
      headers: { cookie: bobIssuedCookie, origin: env.adminOrigin },
    })
    assert.equal(refreshed.status, 200)
    const refreshedSession = await db.session.findUniqueOrThrow({ where: { id: bobSession.id } })
    const extendedScope = await db.verification.findFirstOrThrow({ where: { identifier: scopeId } })
    assert.ok(
      extendedScope.expiresAt.getTime() > refreshedSession.expiresAt.getTime() + 20 * 86_400_000,
      'sliding session refresh extends issued-session verification expiry well past refreshed session.expiresAt',
    )

    // 2. Advance session.expiresAt past 7 days (+10 days) and verify cross-org actions stay blocked (403 ISSUED_SESSION_ORG_SCOPED).
    await db.session.update({
      where: { id: bobSession.id },
      data: { expiresAt: new Date(Date.now() + 10 * 86_400_000) },
    })
    for (const [res, label] of [
      [await app.request('/api/auth/organization/list-user-invitations', { headers: { cookie: bobIssuedCookie, origin: env.adminOrigin } }), 'list-user-invitations'],
      [
        await app.request(`/api/auth/organization/get-invitation?id=${encodeURIComponent(bobVictimInvId)}`, {
          headers: { cookie: bobIssuedCookie, origin: env.adminOrigin },
        }),
        'get-invitation',
      ],
      [
        await app.request('/api/auth/organization/accept-invitation', {
          method: 'POST',
          headers: { cookie: bobIssuedCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
          body: JSON.stringify({ invitationId: bobVictimInvId }),
        }),
        'accept-invitation',
      ],
      [
        await app.request('/api/auth/organization/set-active', {
          method: 'POST',
          headers: { cookie: bobIssuedCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
          body: JSON.stringify({ organizationId: victimOrgId }),
        }),
        'set-active',
      ],
    ] as const) {
      assert.equal(res.status, 403, `${label} must stay blocked on slid issued session`)
      assert.equal(((await res.json()) as { code?: string }).code, 'ISSUED_SESSION_ORG_SCOPED', `${label} error code`)
    }

    // 3. Signing out cleans up the issued-session verification row.
    const signOutRes = await app.request('/api/auth/sign-out', {
      method: 'POST',
      headers: { cookie: bobIssuedCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(signOutRes.status, 200)
    assert.equal(await db.verification.count({ where: { identifier: scopeId } }), 0, 'sign-out removes issued-session binding')

    await db.user.deleteMany({ where: { id: { in: [atkAdminUserId, verifiedUser.id] } } })
  })
})

describe('Better Auth organization route allowlist, inactive member enforcement, and offboarding (HTTP + Postgres)', () => {
  const run = Date.now()
  const orgId = `sec-org-${run}`
  const ownerEmail = `owner-${run}@orgbound.test`
  const adminEmail = `admin-${run}@orgbound.test`
  let ownerCookie = ''
  let adminCookie = ''
  let adminUserId = ''
  let adminMemberId = ''
  let ownerUserId = ''
  let ownerMemberId = ''

  before(async () => {
    Object.assign(env, { openSignup: true })
    await db.organization.create({ data: { id: orgId, name: 'OrgBound', slug: orgId, createdAt: new Date() } })
    await ensureTrialCommercial(db, orgId)

    const ownerSignUp = await auth.api.signUpEmail({
      body: { email: ownerEmail, password: 'Sup3rSecret!Pass', name: 'Owner' },
      asResponse: true,
    })
    ownerCookie = cookieHeader(ownerSignUp)
    ownerUserId = ((await ownerSignUp.json()) as { user: { id: string } }).user.id
    await db.user.update({ where: { id: ownerUserId }, data: { emailVerified: true } })
    ownerMemberId = `m-own-${run}`
    await db.member.create({ data: { id: ownerMemberId, organizationId: orgId, userId: ownerUserId, role: 'owner', createdAt: new Date() } })
    await db.session.updateMany({ where: { userId: ownerUserId }, data: { activeOrganizationId: orgId } })

    const adminSignUp = await auth.api.signUpEmail({
      body: { email: adminEmail, password: 'Sup3rSecret!Pass', name: 'Admin' },
      asResponse: true,
    })
    adminCookie = cookieHeader(adminSignUp)
    adminUserId = ((await adminSignUp.json()) as { user: { id: string } }).user.id
    await db.user.update({ where: { id: adminUserId }, data: { emailVerified: true } })
    adminMemberId = `m-adm-${run}`
    await db.member.create({ data: { id: adminMemberId, organizationId: orgId, userId: adminUserId, role: 'admin', createdAt: new Date() } })
    await db.productRoleAssignment.create({ data: { organizationId: orgId, memberId: adminMemberId, role: 'admin' } })
    await db.session.updateMany({ where: { userId: adminUserId }, data: { activeOrganizationId: orgId } })
  })

  after(async () => {
    await db.organization.deleteMany({ where: { id: orgId } })
    await db.user.deleteMany({ where: { id: { in: [ownerUserId, adminUserId] } } })
  })

  it('returns 404 on non-allowlisted /api/auth/organization/* routes over HTTP', async () => {
    const app = buildApp()
    const headers = { cookie: ownerCookie, origin: env.adminOrigin, 'content-type': 'application/json' }
    // Open sign-up (the dev seed switch) no longer reopens /organization/create.
    const prevOpenSignup = env.openSignup
    env.openSignup = true
    try {
      for (const [method, path, body] of [
        ['POST', '/api/auth/organization/invite-member', { email: 'x@y.com', role: 'member', organizationId: orgId }],
        ['POST', '/api/auth/organization/invite-member/', { email: 'x@y.com', role: 'member', organizationId: orgId }],
        ['POST', '/api/auth/organization/delete', { organizationId: orgId }],
        ['POST', '/api/auth/organization/create', { name: 'Bad', slug: `bad-${run}` }],
        ['POST', '/api/auth/organization/update', { organizationId: orgId, data: { name: 'Bad' } }],
        ['POST', '/api/auth/organization/remove-member', { memberIdOrEmail: adminEmail, organizationId: orgId }],
        ['POST', '/api/auth/organization/update-member-role', { memberId: adminMemberId, role: 'owner', organizationId: orgId }],
        ['GET', '/api/auth/organization/list-members', undefined],
      ] as const) {
        const res = await app.request(path, {
          method,
          headers,
          body: body ? JSON.stringify(body) : undefined,
        })
        assert.equal(res.status, 404, `expected 404 for ${method} ${path}, got ${res.status}`)
      }
    } finally {
      env.openSignup = prevOpenSignup
    }

    // Allowlisted route reaches Better Auth and succeeds for an active member.
    const setActive = await app.request('/api/auth/organization/set-active', {
      method: 'POST',
      headers,
      body: JSON.stringify({ organizationId: orgId }),
    })
    assert.equal(setActive.status, 200)
  })

  it('rejects inactive members in Better Auth before hook across org actions and /organization/get-invitation', async () => {
    const orgInvId = `inv-inact-${run}`
    await db.invitation.create({
      data: {
        id: orgInvId,
        organizationId: orgId,
        email: `other-${run}@orgbound.test`,
        role: 'member',
        status: 'pending',
        expiresAt: new Date(Date.now() + 3_600_000),
        inviterId: ownerUserId,
      },
    })
    await db.member.update({ where: { id: adminMemberId }, data: { active: false } })
    const headers = { cookie: adminCookie, origin: env.adminOrigin, 'content-type': 'application/json' }

    const inviteRes = await auth.handler(
      new Request(`${env.betterAuthUrl}/api/auth/organization/invite-member`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email: `sneaky-${run}@orgbound.test`, role: 'member', organizationId: orgId }),
      }),
    )
    assert.equal(inviteRes.status, 403)
    assert.equal(((await inviteRes.json()) as { code?: string }).code, 'MEMBER_INACTIVE')

    const setActiveRes = await auth.handler(
      new Request(`${env.betterAuthUrl}/api/auth/organization/set-active`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ organizationId: orgId }),
      }),
    )
    assert.equal(setActiveRes.status, 403)
    assert.equal(((await setActiveRes.json()) as { code?: string }).code, 'MEMBER_INACTIVE')

    // Even with emailVerified=true, an inactive member of Org A cannot query Org A's invitations via get-invitation.
    const getInvRes = await buildApp().request(`/api/auth/organization/get-invitation?id=${encodeURIComponent(orgInvId)}`, {
      headers: { cookie: adminCookie, origin: env.adminOrigin },
    })
    assert.equal(getInvRes.status, 403)
    assert.equal(((await getInvRes.json()) as { code?: string }).code, 'MEMBER_INACTIVE')

    const sessionRes = await auth.handler(
      new Request(`${env.betterAuthUrl}/api/auth/get-session`, {
        method: 'GET',
        headers: { cookie: adminCookie, origin: env.adminOrigin },
      }),
    )
    assert.equal(sessionRes.status, 403)
    assert.equal(((await sessionRes.json()) as { code?: string }).code, 'MEMBER_INACTIVE')

    await db.member.update({ where: { id: adminMemberId }, data: { active: true } })
  })

  it('refuses deactivating the last active owner and preserves role while permanently revoking credentials on offboarding', async () => {
    // Last-owner guard on PATCH /v1/members/:id/active.
    const lastOwnerRes = await admin.request(`/v1/members/${ownerMemberId}/active`, {
      method: 'PATCH',
      headers: { cookie: ownerCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ active: false }),
    })
    assert.equal(lastOwnerRes.status, 409)
    assert.equal(((await lastOwnerRes.json()) as { error?: string }).error, 'last_owner_cannot_be_deactivated')
    assert.equal((await db.member.findUniqueOrThrow({ where: { id: ownerMemberId } })).active, true)

    // Concurrent deactivation of the last two owners must leave at least one active owner.
    const secondOwner = await db.user.create({
      data: { id: `u-own2-${run}`, email: `own2-${run}@orgbound.test`, name: 'Owner 2', emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    })
    const secondOwnerMemberId = `m-own2-${run}`
    await db.member.create({
      data: { id: secondOwnerMemberId, organizationId: orgId, userId: secondOwner.id, role: 'owner', active: true, createdAt: new Date() },
    })
    try {
      const [r1, r2] = await Promise.all([
        admin.request(`/v1/members/${ownerMemberId}/active`, {
          method: 'PATCH',
          headers: { cookie: ownerCookie, 'content-type': 'application/json' },
          body: JSON.stringify({ active: false }),
        }),
        admin.request(`/v1/members/${secondOwnerMemberId}/active`, {
          method: 'PATCH',
          headers: { cookie: ownerCookie, 'content-type': 'application/json' },
          body: JSON.stringify({ active: false }),
        }),
      ])
      assert.deepEqual([r1.status, r2.status].sort(), [200, 409])
      const activeOwners = await db.member.count({ where: { organizationId: orgId, role: 'owner', active: true } })
      assert.equal(activeOwners, 1, 'advisory lock prevents concurrent deactivation of all owners')
    } finally {
      await db.member.update({ where: { id: ownerMemberId }, data: { active: true } })
      // Restore owner session if ownerMemberId was the one deactivated in the race.
      if ((await db.session.count({ where: { userId: ownerUserId } })) === 0) {
        const reSignIn = await auth.api.signInEmail({
          body: { email: ownerEmail, password: 'Sup3rSecret!Pass' },
          asResponse: true,
        })
        ownerCookie = cookieHeader(reSignIn)
        await db.session.updateMany({ where: { userId: ownerUserId }, data: { activeOrganizationId: orgId } })
      }
      await db.user.deleteMany({ where: { id: secondOwner.id } })
    }

    const apiKeyId = `mak-${run}`
    const deviceTokenId = `dt-${run}`
    await db.memberApiKey.create({
      data: {
        id: apiKeyId,
        organizationId: orgId,
        memberId: adminMemberId,
        name: 'CLI Key',
        prefix: 'smk_1234',
        keyHash: `hash-mak-${run}`,
      },
    })
    await db.deviceToken.create({
      data: {
        id: deviceTokenId,
        organizationId: orgId,
        memberId: adminMemberId,
        tokenHash: `hash-dt-${run}`,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    })

    const deactivateRes = await admin.request(`/v1/members/${adminMemberId}/active`, {
      method: 'PATCH',
      headers: { cookie: ownerCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ active: false }),
    })
    assert.equal(deactivateRes.status, 200)

    const [memberAfter, sessionCount, apiKeyAfter, deviceTokenAfter] = await Promise.all([
      db.member.findUniqueOrThrow({ where: { id: adminMemberId } }),
      db.session.count({ where: { userId: adminUserId } }),
      db.memberApiKey.findUniqueOrThrow({ where: { id: apiKeyId } }),
      db.deviceToken.findUniqueOrThrow({ where: { id: deviceTokenId } }),
    ])
    assert.equal(memberAfter.active, false)
    assert.equal(memberAfter.role, 'admin', 'member role preserved for clean reactivation while inactive hooks block access')
    assert.equal(sessionCount, 0, 'Better Auth sessions deleted on offboarding')
    assert.ok(apiKeyAfter.revokedAt, 'memberApiKey revokedAt set on offboarding')
    assert.ok(deviceTokenAfter.revokedAt, 'deviceToken revokedAt set on offboarding')

    // Reactivating the member restores active status without resurrecting old credentials.
    const reactivateRes = await admin.request(`/v1/members/${adminMemberId}/active`, {
      method: 'PATCH',
      headers: { cookie: ownerCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ active: true }),
    })
    assert.equal(reactivateRes.status, 200)
    assert.equal((await db.member.findUniqueOrThrow({ where: { id: adminMemberId } })).role, 'admin')
    assert.ok((await db.memberApiKey.findUniqueOrThrow({ where: { id: apiKeyId } })).revokedAt)
    assert.ok((await db.deviceToken.findUniqueOrThrow({ where: { id: deviceTokenId } })).revokedAt)
  })

  it('allows a user deactivated in Org A to read /get-session and accept a pending invitation to Org B', async () => {
    const orgBId = `sec-orgb-${run}`
    const inviteBId = `inv-orgb-${run}`
    const movingEmail = `moving-${run}@orgbound.test`
    await db.organization.create({ data: { id: orgBId, name: 'OrgB', slug: orgBId, createdAt: new Date() } })
    await ensureTrialCommercial(db, orgBId)

    const movingSignUp = await auth.api.signUpEmail({
      body: { email: movingEmail, password: 'Sup3rSecret!Pass', name: 'Moving User' },
      asResponse: true,
    })
    const movingCookie = cookieHeader(movingSignUp)
    const movingUserId = ((await movingSignUp.json()) as { user: { id: string } }).user.id
    await db.user.update({ where: { id: movingUserId }, data: { emailVerified: true } })
    const movingMemberId = `m-mov-${run}`
    await db.member.create({ data: { id: movingMemberId, organizationId: orgId, userId: movingUserId, role: 'member', active: false, createdAt: new Date() } })
    await db.session.updateMany({ where: { userId: movingUserId }, data: { activeOrganizationId: orgId } })

    try {
      const app = buildApp()
      // Without a pending invitation to another org, /get-session is rejected for the deactivated user.
      const blockedSession = await app.request('/api/auth/get-session', {
        headers: { cookie: movingCookie, origin: env.adminOrigin },
      })
      assert.equal(blockedSession.status, 403)

      // Once Org B invites them, /get-session succeeds so /accept-invite can accept Org B's invitation.
      await db.invitation.create({
        data: {
          id: inviteBId,
          organizationId: orgBId,
          email: movingEmail,
          role: 'member',
          status: 'pending',
          expiresAt: new Date(Date.now() + 3_600_000),
          inviterId: ownerUserId,
        },
      })

      const allowedSession = await app.request('/api/auth/get-session', {
        headers: { cookie: movingCookie, origin: env.adminOrigin },
      })
      assert.equal(allowedSession.status, 200)

      // Still blocked from Org A actions.
      const orgASetActive = await app.request('/api/auth/organization/set-active', {
        method: 'POST',
        headers: { cookie: movingCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId: orgId }),
      })
      assert.equal(orgASetActive.status, 403)

      // Can accept Org B's invitation and become an active member of Org B.
      const acceptB = await app.request('/api/auth/organization/accept-invitation', {
        method: 'POST',
        headers: { cookie: movingCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ invitationId: inviteBId }),
      })
      assert.equal(acceptB.status, 200)
      const orgBMember = await db.member.findFirst({ where: { organizationId: orgBId, userId: movingUserId } })
      assert.equal(orgBMember?.active, true)
    } finally {
      await db.organization.deleteMany({ where: { id: orgBId } })
      await db.user.deleteMany({ where: { id: movingUserId } })
    }
  })

  it('keeps sessions in other active orgs alive when deactivating a multi-org member in one org', async () => {
    const orgBId = `sec-multib-${run}`
    const multiEmail = `multi-${run}@orgbound.test`
    await db.organization.create({ data: { id: orgBId, name: 'MultiB', slug: orgBId, createdAt: new Date() } })
    await ensureTrialCommercial(db, orgBId)

    const multiUser = await db.user.create({
      data: { id: `u-multi-${run}`, email: multiEmail, name: 'Multi', emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    })
    const multiMemberA = `m-multi-a-${run}`
    await db.member.createMany({
      data: [
        { id: multiMemberA, organizationId: orgId, userId: multiUser.id, role: 'admin', active: true, createdAt: new Date() },
        { id: `m-multi-b-${run}`, organizationId: orgBId, userId: multiUser.id, role: 'member', active: true, createdAt: new Date() },
      ],
    })
    const expiresAt = new Date(Date.now() + 3_600_000)
    await db.session.createMany({
      data: [
        { id: `s-a-${run}`, token: `tok-a-${run}`, userId: multiUser.id, activeOrganizationId: orgId, expiresAt },
        { id: `s-null-${run}`, token: `tok-null-${run}`, userId: multiUser.id, activeOrganizationId: null, expiresAt },
        { id: `s-b-${run}`, token: `tok-b-${run}`, userId: multiUser.id, activeOrganizationId: orgBId, expiresAt },
      ],
    })

    try {
      const res = await admin.request(`/v1/members/${multiMemberA}/active`, {
        method: 'PATCH',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ active: false }),
      })
      assert.equal(res.status, 200)

      const remaining = await db.session.findMany({ where: { userId: multiUser.id }, select: { id: true, activeOrganizationId: true } })
      assert.deepEqual(
        remaining.map((s) => s.id),
        [`s-b-${run}`],
        'Org A and null sessions revoked while Org B session remains active',
      )
    } finally {
      await db.organization.deleteMany({ where: { id: orgBId } })
      await db.user.deleteMany({ where: { id: multiUser.id } })
    }
  })
})

describe('operator active membership enforcement and reserved SSO provider (HTTP + Postgres)', () => {
  const run = Date.now()
  const vendorOrgId = `sec-vendor-${run}`
  const tenantOrgId = `sec-tenant-${run}`
  const reservedProviderId = `vendor-sso-${run}`
  const opEmail = `op-sec-${run}@vendor.test`
  const tenantAdminEmail = `tadmin-${run}@tenant.test`
  let opCookie = ''
  let tenantAdminCookie = ''
  let opUserId = ''
  let tenantAdminUserId = ''
  let opMemberId = ''

  before(async () => {
    Object.assign(env, { openSignup: true })
    await db.organization.createMany({
      data: [
        { id: vendorOrgId, name: 'Vendor', slug: vendorOrgId, createdAt: new Date() },
        { id: tenantOrgId, name: 'Tenant', slug: tenantOrgId, createdAt: new Date() },
      ],
    })
    await ensureTrialCommercial(db, vendorOrgId)
    await ensureTrialCommercial(db, tenantOrgId)

    const opSignUp = await auth.api.signUpEmail({
      body: { email: opEmail, password: 'Sup3rSecret!Pass', name: 'Operator' },
      asResponse: true,
    })
    opCookie = cookieHeader(opSignUp)
    opUserId = ((await opSignUp.json()) as { user: { id: string } }).user.id
    opMemberId = `m-op-${run}`
    await db.member.create({ data: { id: opMemberId, organizationId: vendorOrgId, userId: opUserId, role: 'owner', createdAt: new Date() } })
    await db.session.updateMany({ where: { userId: opUserId }, data: { activeOrganizationId: vendorOrgId } })
    await grantPlatformOperator(opUserId, 'test')

    const taSignUp = await auth.api.signUpEmail({
      body: { email: tenantAdminEmail, password: 'Sup3rSecret!Pass', name: 'Tenant Admin' },
      asResponse: true,
    })
    tenantAdminCookie = cookieHeader(taSignUp)
    tenantAdminUserId = ((await taSignUp.json()) as { user: { id: string } }).user.id
    const taMemberId = `m-ta-${run}`
    await db.member.create({ data: { id: taMemberId, organizationId: tenantOrgId, userId: tenantAdminUserId, role: 'owner', createdAt: new Date() } })
    await db.session.updateMany({ where: { userId: tenantAdminUserId }, data: { activeOrganizationId: tenantOrgId } })
  })

  after(async () => {
    Object.assign(env, {
      platformOperatorSsoProviderId: undefined,
      platformOperatorSsoOrgId: undefined,
      platformOperatorSsoIssuer: undefined,
      platformOperatorIdpGroup: undefined,
    })
    await db.ssoProvider.deleteMany({ where: { providerId: reservedProviderId } })
    await db.organization.deleteMany({ where: { id: { in: [vendorOrgId, tenantOrgId] } } })
    await db.user.deleteMany({ where: { id: { in: [opUserId, tenantAdminUserId] } } })
  })

  it('enforces vendor-org active membership without letting a customer org strip operator access', async () => {
    assert.equal((await operator.request('/v1/operator/me', { headers: { cookie: opCookie } })).status, 200)

    // Deactivating the operator's sole/vendor membership blocks operator access.
    await db.member.update({ where: { id: opMemberId }, data: { active: false } })
    assert.equal((await operator.request('/v1/operator/me', { headers: { cookie: opCookie } })).status, 403)
    await db.member.update({ where: { id: opMemberId }, data: { active: true } })

    // A customer org deactivating the operator in that customer org must NOT revoke operator access.
    const customerMemberId = `m-op-cust-${run}`
    await db.member.create({
      data: { id: customerMemberId, organizationId: tenantOrgId, userId: opUserId, role: 'member', active: false, createdAt: new Date() },
    })
    await db.session.updateMany({ where: { userId: opUserId }, data: { activeOrganizationId: tenantOrgId } })
    assert.equal((await operator.request('/v1/operator/me', { headers: { cookie: opCookie } })).status, 200)

    // When PLATFORM_OPERATOR_SSO_ORG_ID is set, deactivating in the vendor org revokes operator access
    // even if the user is still active in a customer org.
    Object.assign(env, { platformOperatorSsoOrgId: vendorOrgId })
    await db.member.update({ where: { id: customerMemberId }, data: { active: true } })
    await db.member.update({ where: { id: opMemberId }, data: { active: false } })
    assert.equal((await operator.request('/v1/operator/me', { headers: { cookie: opCookie } })).status, 403)
    await db.member.update({ where: { id: opMemberId }, data: { active: true } })
    await db.member.delete({ where: { id: customerMemberId } })
    await db.session.updateMany({ where: { userId: opUserId }, data: { activeOrganizationId: vendorOrgId } })

    // IdP-synced operator must fail closed when vendorOrgId cannot be resolved.
    await db.platformOperator.update({ where: { userId: opUserId }, data: { source: 'idp:checkrail-ops' } })
    Object.assign(env, { platformOperatorSsoProviderId: undefined, platformOperatorSsoOrgId: undefined })
    assert.equal((await operator.request('/v1/operator/me', { headers: { cookie: opCookie } })).status, 403)
    await db.platformOperator.update({ where: { userId: opUserId }, data: { source: 'test' } })

    // Org-scoped issued-session cannot access /v1/operator/*, and org admin cannot mint a sign-in link for a Platform Operator.
    const opInTenantMemberId = `m-op-in-tenant-${run}`
    await db.member.create({
      data: { id: opInTenantMemberId, organizationId: tenantOrgId, userId: opUserId, role: 'member', active: true, createdAt: new Date() },
    })
    try {
      const adminMintForOp = await admin.request(`/v1/members/${opInTenantMemberId}/sign-in-link`, {
        method: 'POST',
        headers: { cookie: tenantAdminCookie },
      })
      assert.equal(adminMintForOp.status, 403)
      assert.equal(((await adminMintForOp.json()) as { error?: string }).error, 'target_is_platform_operator')

      const opIssued = await issueSignInLink({ id: opUserId, email: opEmail }, vendorOrgId, { emailEnabled: false })
      assert.ok(opIssued.link)
      const opIssuedRes = await auth.handler(new Request(opIssued.link!))
      assert.equal(opIssuedRes.status, 302)
      const opIssuedCookie = cookieHeader(opIssuedRes)
      assert.ok(opIssuedCookie.includes('session_token'))

      const opMeWithIssued = await operator.request('/v1/operator/me', { headers: { cookie: opIssuedCookie } })
      assert.equal(opMeWithIssued.status, 403, 'scoped issued-session must be rejected by requirePlatformOperator')
    } finally {
      await db.member.deleteMany({ where: { id: opInTenantMemberId } })
    }
  })

  it('reserves PLATFORM_OPERATOR_SSO_PROVIDER_ID for non-vendor orgs, allows vendor org, and binds IdP sync fail-closed at runtime', async () => {
    Object.assign(env, {
      platformOperatorSsoProviderId: reservedProviderId,
      platformOperatorSsoOrgId: vendorOrgId,
      platformOperatorSsoIssuer: 'https://vendor.idp.example',
      platformOperatorIdpGroup: 'checkrail-ops',
    })

    // Non-vendor tenant org gets 403 provider_id_reserved.
    const tenantReg = await admin.request('/v1/sso/register', {
      method: 'POST',
      headers: { cookie: tenantAdminCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: reservedProviderId,
        domain: `tenant-${run}.example`,
        issuer: 'https://tenant.idp.example',
        oidcConfig: { clientId: 'cid', clientSecret: 'csec' },
      }),
    })
    assert.equal(tenantReg.status, 403)
    assert.equal(((await tenantReg.json()) as { error?: string }).error, 'provider_id_reserved')

    // Vendor org is NOT blocked by provider_id_reserved (passes reservation check, fails only on offline OIDC discovery).
    const vendorReg = await admin.request('/v1/sso/register', {
      method: 'POST',
      headers: { cookie: opCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: reservedProviderId,
        domain: `vendor-${run}.example`,
        issuer: 'https://127.0.0.1:1',
        oidcConfig: { clientId: 'cid', clientSecret: 'csec' },
      }),
    })
    assert.notEqual(vendorReg.status, 403)

    // Before provider row exists in DB, IdP sync fails closed without crashing.
    await syncPlatformOperatorFromIdp(tenantAdminUserId, { groups: ['checkrail-ops'] }, {
      providerId: reservedProviderId,
      organizationId: vendorOrgId,
      issuer: 'https://vendor.idp.example',
    })
    assert.equal(await db.platformOperator.findUnique({ where: { userId: tenantAdminUserId } }), null)

    // Register the vendor provider row.
    await db.ssoProvider.create({
      data: {
        id: `sp-${run}`,
        providerId: reservedProviderId,
        organizationId: vendorOrgId,
        issuer: 'https://vendor.idp.example',
        domain: `vendor-${run}.example`,
        domainVerified: true,
      },
    })

    // Mismatched org or issuer is ignored.
    await syncPlatformOperatorFromIdp(tenantAdminUserId, { groups: ['checkrail-ops'] }, {
      providerId: reservedProviderId,
      organizationId: tenantOrgId,
      issuer: 'https://vendor.idp.example',
    })
    assert.equal(await db.platformOperator.findUnique({ where: { userId: tenantAdminUserId } }), null)

    await syncPlatformOperatorFromIdp(tenantAdminUserId, { groups: ['checkrail-ops'] }, {
      providerId: reservedProviderId,
      organizationId: vendorOrgId,
      issuer: 'https://evil.idp.example',
    })
    assert.equal(await db.platformOperator.findUnique({ where: { userId: tenantAdminUserId } }), null)

    // Matching vendor org + pinned issuer grants platform operator.
    await syncPlatformOperatorFromIdp(tenantAdminUserId, { groups: ['checkrail-ops'] }, {
      providerId: reservedProviderId,
      organizationId: vendorOrgId,
      issuer: 'https://vendor.idp.example',
    })
    assert.ok(await db.platformOperator.findUnique({ where: { userId: tenantAdminUserId } }))
    await db.platformOperator.deleteMany({ where: { userId: tenantAdminUserId } })
  })
})
