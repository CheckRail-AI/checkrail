import { strict as assert } from 'node:assert'
import { generateKeyPairSync } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-test-secret-test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'
if (!process.env.MCP_OAUTH_PRIVATE_KEY) {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  process.env.MCP_OAUTH_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
}

const { prismaBase: db } = await import('../src/db.js')
const { env } = await import('../src/env.js')
const { auth } = await import('../src/auth.js')
const { buildApp } = await import('../src/app.js')
const { ensureTrialCommercial } = await import('../src/lib/commercial.js')
const {
  checkSignIn,
  checkSignUp,
  INVITATION_SESSION_PREFIX,
  issueSignInLink,
} = await import('../src/lib/onboarding.js')
const { sha256base64url } = await import('../src/lib/pkce.js')
const { signDeviceAccessToken } = await import('../src/lib/tokens.js')
const { hashOAuthSecret, issueMcpAccessToken } = await import('../src/lib/mcp-oauth.js')
const { getMcpSigningKey } = await import('../src/lib/mcp-signing.js')
const { memberContextFromHeaders } = await import('../src/middleware/session.js')
const { rateLimitByKey } = await import('../src/middleware/rate-limit.js')
const { applyStripeSubscription, clearStripeSubscription } = await import('../src/routes/billing.js')
const { authenticateAgent, MCP_FAILED_AUTH_IP_RPM } = await import('../src/routes/checkrail-mcp.js')

const cookieHeader = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ')

describe('control-plane security hardening (HTTP + Postgres)', () => {
  const run = Date.now()
  const app = buildApp()
  const orgAId = `sech-orga-${run}`
  const orgBId = `sech-orgb-${run}`
  const userEmail = `multi-${run}@sech.test`
  const inviteeEmail = `invitee-${run}@sech.test`
  const reviewer2Email = `rev2-${run}@sech.test`
  let userId = ''
  let userFullCookie = ''
  let memberAId = ''
  let memberBId = ''
  let reviewer2Id = ''
  let reviewer2Cookie = ''
  let reviewer2MemberId = ''
  const prevGatewayUrl = env.gatewayUrl
  let inviteeId = ''

  before(async () => {
    Object.assign(env, { openSignup: true, gatewayUrl: env.gatewayUrl ?? 'http://localhost:3002' })
    await db.organization.createMany({
      data: [
        { id: orgAId, name: 'Org A', slug: orgAId, createdAt: new Date() },
        { id: orgBId, name: 'Org B', slug: orgBId, createdAt: new Date() },
      ],
    })
    await ensureTrialCommercial(db, orgAId)
    await ensureTrialCommercial(db, orgBId)

    const signUp = await auth.api.signUpEmail({
      body: { email: userEmail, password: 'Sup3rSecret!Pass', name: 'Multi User' },
      asResponse: true,
    })
    userFullCookie = cookieHeader(signUp)
    userId = ((await signUp.json()) as { user: { id: string } }).user.id
    await db.user.update({ where: { id: userId }, data: { emailVerified: true } })

    memberAId = `m-a-${run}`
    memberBId = `m-b-${run}`
    await db.member.createMany({
      data: [
        { id: memberAId, organizationId: orgAId, userId, role: 'owner', active: true, createdAt: new Date() },
        { id: memberBId, organizationId: orgBId, userId, role: 'owner', active: true, createdAt: new Date() },
      ],
    })
    await db.productRoleAssignment.createMany({
      data: [
        { organizationId: orgAId, memberId: memberAId, role: 'admin' },
        { organizationId: orgBId, memberId: memberBId, role: 'admin' },
      ],
    })
    await db.session.updateMany({ where: { userId }, data: { activeOrganizationId: orgAId } })

    const r2SignUp = await auth.api.signUpEmail({
      body: { email: reviewer2Email, password: 'Sup3rSecret!Pass', name: 'Reviewer Two' },
      asResponse: true,
    })
    reviewer2Cookie = cookieHeader(r2SignUp)
    reviewer2Id = ((await r2SignUp.json()) as { user: { id: string } }).user.id
    reviewer2MemberId = `m-r2-${run}`
    await db.member.create({
      data: { id: reviewer2MemberId, organizationId: orgAId, userId: reviewer2Id, role: 'member', active: true, createdAt: new Date() },
    })
    await db.productRoleAssignment.create({
      data: { organizationId: orgAId, memberId: reviewer2MemberId, role: 'security' },
    })
    await db.session.updateMany({ where: { userId: reviewer2Id }, data: { activeOrganizationId: orgAId } })
  })

  after(async () => {
    env.gatewayUrl = prevGatewayUrl
    await db.mcpOAuthClient.deleteMany({ where: { clientId: { in: [`cli-orgb-${run}`, `cli-team-${run}`, `cli-team-conc-${run}`] } } })
    await db.organization.deleteMany({ where: { id: { in: [orgAId, orgBId] } } })
    const userIds = [userId, reviewer2Id, inviteeId].filter(Boolean)
    if (userIds.length) await db.user.deleteMany({ where: { id: { in: userIds } } })
  })

  it('[P0-1] enforces issued and invitation session scope across session, me, signup, auth, device-oauth, and mcp-oauth', async () => {
    // Issue a hand-shared org-A scoped session for a multi-org user.
    const issued = await issueSignInLink({ id: userId, email: userEmail }, orgAId, { emailEnabled: false })
    assert.ok(issued.link)
    const issuedRes = await auth.handler(new Request(issued.link!))
    assert.equal(issuedRes.status, 302)
    const issuedCookie = cookieHeader(issuedRes)
    const issuedSession = await auth.api.getSession({ headers: new Headers({ cookie: issuedCookie }) })
    assert.ok(issuedSession)

    // 1. memberContextFromHeaders stays pinned to orgA and never falls back to orgB.
    const okCtx = await memberContextFromHeaders(new Headers({ cookie: issuedCookie }))
    assert.ok(!('error' in okCtx) && okCtx.organizationId === orgAId)

    // Tampering activeOrganizationId to orgB is rejected with 403.
    await db.session.update({ where: { id: issuedSession!.session.id }, data: { activeOrganizationId: orgBId } })
    const wrongOrgCtx = await memberContextFromHeaders(new Headers({ cookie: issuedCookie }))
    assert.ok('error' in wrongOrgCtx && wrongOrgCtx.status === 403)
    await db.session.update({ where: { id: issuedSession!.session.id }, data: { activeOrganizationId: orgAId } })

    // If memberA is deactivated, memberContextFromHeaders MUST NOT fall back to active memberB.
    await db.member.update({ where: { id: memberAId }, data: { active: false } })
    const noFallbackCtx = await memberContextFromHeaders(new Headers({ cookie: issuedCookie }))
    assert.ok('error' in noFallbackCtx && noFallbackCtx.status === 403)
    await db.member.update({ where: { id: memberAId }, data: { active: true } })

    // 2. /v1/me and /v1/me/profile filter orgs/memberships to orgA and restrict sessions to current.
    const meRes = await app.request('/v1/me', { headers: { cookie: issuedCookie } })
    assert.equal(meRes.status, 200)
    const meBody = (await meRes.json()) as { organizations: { id: string }[]; canCreateOrganization: boolean }
    assert.deepEqual(meBody.organizations.map((o) => o.id), [orgAId])
    assert.equal(meBody.canCreateOrganization, false)

    const profRes = await app.request('/v1/me/profile', { headers: { cookie: issuedCookie } })
    assert.equal(profRes.status, 200)
    const profBody = (await profRes.json()) as { sessions: { id: string }[]; memberships: { organizationId: string }[] }
    assert.deepEqual(profBody.memberships.map((m) => m.organizationId), [orgAId])
    assert.deepEqual(profBody.sessions.map((s) => s.id), [issuedSession!.session.id])

    // 3. Profile mutation & session revocation blocked for scoped sessions.
    const patchProf = await app.request('/v1/me/profile', {
      method: 'PATCH',
      headers: { cookie: issuedCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Hijacked' }),
    })
    assert.equal(patchProf.status, 403)

    const revokeOthers = await app.request('/v1/me/sessions/revoke-others', {
      method: 'POST',
      headers: { cookie: issuedCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(revokeOthers.status, 403)

    // 4. Better Auth account-wide session/credential/profile endpoints are blocked for scoped sessions.
    for (const [method, path, body] of [
      ['GET', '/api/auth/list-sessions', undefined],
      ['POST', '/api/auth/revoke-other-sessions', '{}'],
      ['POST', '/api/auth/revoke-sessions', '{}'],
      ['POST', '/api/auth/update-user', JSON.stringify({ name: 'Hijacked' })],
      ['GET', '/api/auth/list-accounts', undefined],
      ['POST', '/api/auth/unlink-account', JSON.stringify({ providerId: 'google' })],
      ['POST', '/api/auth/change-email', JSON.stringify({ newEmail: `hijack-${run}@sech.test` })],
      ['POST', '/api/auth/delete-user', '{}'],
    ] as const) {
      const r = await app.request(path, {
        method,
        headers: {
          cookie: issuedCookie,
          origin: env.adminOrigin,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body } : {}),
      })
      assert.equal(r.status, 403, `expected 403 on ${method} ${path}, got ${r.status}`)
    }

    // 5. Signup routes reject scoped sessions.
    const signupRes = await app.request('/v1/signup/organization', {
      method: 'POST',
      headers: { cookie: issuedCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Evil', slug: `evil-${run}`, domain: `evil-${run}.example` }),
    })
    assert.equal(signupRes.status, 403)

    // 6. Device OAuth authorize cannot pick orgB from an orgA-scoped session.
    const challenge = sha256base64url('verifier-string-for-device-oauth-test-12345')
    const devForm = new URLSearchParams({
      client_id: 'desktop',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      redirect_uri: 'http://127.0.0.1:51723/callback',
      organization_id: orgBId,
    })
    const devAuth = await app.request('/device/authorize', {
      method: 'POST',
      headers: { cookie: issuedCookie, origin: new URL(env.betterAuthUrl).origin },
      body: devForm,
    })
    assert.equal(devAuth.status, 403)

    // 7. MCP OAuth authorize targeting orgB gateway endpoint is rejected.
    assert.ok(env.gatewayUrl, 'gatewayUrl must be configured for MCP OAuth assertions')
    const mcpParams = new URLSearchParams({
      response_type: 'code',
      client_id: 'cursor',
      redirect_uri: 'http://127.0.0.1:51724/callback',
      resource: `${env.gatewayUrl}/org/${orgBId}/mcp`,
      scope: 'mcp',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
    const mcpAuth = await app.request(`/oauth/mcp/authorize?${mcpParams}`, {
      headers: { cookie: issuedCookie },
    })
    assert.equal(mcpAuth.status, 403)

    // 8. Unaccepted invitation-scoped session is rejected on /v1/me and memberContextFromHeaders.
    const invId = `inv-scope-${run}`
    const invitee = await db.user.create({
      data: { id: `u-inv-${run}`, email: inviteeEmail, name: 'Invitee', emailVerified: false },
    })
    inviteeId = invitee.id
    await db.invitation.create({
      data: {
        id: invId,
        organizationId: orgAId,
        email: inviteeEmail,
        role: 'member',
        status: 'pending',
        expiresAt: new Date(Date.now() + 3_600_000),
        inviterId: userId,
      },
    })
    // Give invitee an active membership in orgB to ensure unaccepted invitation session cannot reach orgB.
    await db.member.create({
      data: { id: `m-inv-b-${run}`, organizationId: orgBId, userId: invitee.id, role: 'member', active: true, createdAt: new Date() },
    })
    const invSession = await auth.api.signUpEmail({
      body: { email: `inv-helper-${run}@sech.test`, password: 'Sup3rSecret!Pass', name: 'Helper' },
      asResponse: true,
    })
    const helperCookie = cookieHeader(invSession)
    const helperSess = await auth.api.getSession({ headers: new Headers({ cookie: helperCookie }) })
    await db.session.update({ where: { id: helperSess!.session.id }, data: { userId: invitee.id, activeOrganizationId: orgBId } })
    await db.verification.create({
      data: {
        id: `v-inv-scope-${run}`,
        identifier: `${INVITATION_SESSION_PREFIX}${helperSess!.session.id}`,
        value: JSON.stringify({ via: 'invitation', invitationId: invId, organizationId: orgAId }),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    })
    const preAcceptCtx = await memberContextFromHeaders(new Headers({ cookie: helperCookie }))
    assert.ok('error' in preAcceptCtx && preAcceptCtx.status === 403)
    const preAcceptMe = await app.request('/v1/me', { headers: { cookie: helperCookie } })
    assert.equal(preAcceptMe.status, 403)
    await db.user.deleteMany({ where: { email: `inv-helper-${run}@sech.test` } })
  })

  it('[P0-3] blocks suspended/churned orgs from Stripe checkout/portal and preserves status on webhooks', async () => {
    const prevKey = env.stripeSecretKey
    const prevPrice = env.stripeStarterPriceId
    env.stripeSecretKey = 'sk_test_fake_key_for_unit_test'
    env.stripeStarterPriceId = 'price_starter_test'
    try {
      await db.organizationCommercial.update({
        where: { organizationId: orgBId },
        data: { status: 'suspended', stripeCustomerId: 'cus_orgb_1', stripeSubscriptionId: 'sub_orgb_1' },
      })

      // Switch full session active org to orgB for billing calls.
      await db.session.updateMany({ where: { userId }, data: { activeOrganizationId: orgBId } })

      const checkoutRes = await app.request('/v1/billing/checkout-session', {
        method: 'POST',
        headers: { cookie: userFullCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ plan: 'starter', interval: 'month' }),
      })
      assert.equal(checkoutRes.status, 403)
      assert.equal(((await checkoutRes.json()) as { error: string }).error, 'org_suspended')

      const portalRes = await app.request('/v1/billing/portal-session', {
        method: 'POST',
        headers: { cookie: userFullCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(portalRes.status, 403)
      assert.equal(((await portalRes.json()) as { error: string }).error, 'org_suspended')

      // applyStripeSubscription preserves 'suspended' and ignores mismatched customerId.
      await applyStripeSubscription({
        organizationId: orgBId,
        subscriptionId: 'sub_orgb_1',
        customerId: 'cus_orgb_1',
        priceId: 'price_starter_test',
        status: 'active',
      })
      let row = await db.organizationCommercial.findUniqueOrThrow({ where: { organizationId: orgBId } })
      assert.equal(row.status, 'suspended')

      // Mismatched customerId must not overwrite subscription.
      await applyStripeSubscription({
        organizationId: orgBId,
        subscriptionId: 'sub_attacker',
        customerId: 'cus_attacker',
        priceId: 'price_starter_test',
        status: 'active',
      })
      row = await db.organizationCommercial.findUniqueOrThrow({ where: { organizationId: orgBId } })
      assert.equal(row.stripeSubscriptionId, 'sub_orgb_1')

      // clearStripeSubscription preserves 'churned'.
      await db.organizationCommercial.update({ where: { organizationId: orgBId }, data: { status: 'churned' } })
      await clearStripeSubscription(orgBId)
      row = await db.organizationCommercial.findUniqueOrThrow({ where: { organizationId: orgBId } })
      assert.equal(row.status, 'churned')
      assert.equal(row.stripeSubscriptionId, null)

      // Missing/deleted org does not throw Prisma P2025.
      await applyStripeSubscription({
        organizationId: 'nonexistent-org-id',
        subscriptionId: 'sub_none',
        customerId: 'cus_none',
        priceId: 'price_starter_test',
        status: 'active',
      })
      await clearStripeSubscription('nonexistent-org-id')
    } finally {
      env.stripeSecretKey = prevKey
      env.stripeStarterPriceId = prevPrice
      await db.organizationCommercial.update({
        where: { organizationId: orgBId },
        data: { status: 'active', stripeCustomerId: null, stripeSubscriptionId: null },
      })
      await db.session.updateMany({ where: { userId }, data: { activeOrganizationId: orgAId } })
    }
  })

  it('[P2-4] enforces assertSyncAllowed on MCP OAuth, CheckRail MCP authenticateAgent, and SkillPack download', async () => {
    await db.organizationCommercial.update({ where: { organizationId: orgBId }, data: { status: 'suspended' } })
    const grantId = `g-susp-${run}`
    const devId = `d-susp-${run}`
    const packId = `sp-susp-${run}`
    const verId = `spv-susp-${run}`
    const tokRowId = `dt-susp-${run}`
    try {
      await db.mcpOAuthClient.upsert({
        where: { clientId: 'cursor' },
        update: {},
        create: {
          clientId: 'cursor',
          clientName: 'Cursor',
          applicationType: 'native',
          tokenEndpointAuthMethod: 'none',
          redirectUris: ['http://127.0.0.1/callback'],
          dynamicallyRegistered: false,
        },
      })
      await db.mcpClientGrant.create({
        data: {
          id: grantId,
          organizationId: orgBId,
          memberId: memberBId,
          kind: 'control_plane',
          oauthClientId: 'cursor',
          resource: `${env.betterAuthUrl}/v1/mcp`,
          scope: 'checkrail:read',
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      })
      const mcpToken = await issueMcpAccessToken(
        { issuer: env.mcpOauthIssuer, privateKey: await getMcpSigningKey(), kid: env.mcpOauthKid, ttlSeconds: 300 },
        {
          subject: memberBId,
          organizationId: orgBId,
          deviceId: null,
          clientTarget: null,
          clientId: 'cursor',
          grantId,
          resource: `${env.betterAuthUrl}/v1/mcp`,
          scope: 'checkrail:read',
        },
      )
      assert.equal(await authenticateAgent(`Bearer ${mcpToken}`), null)

      // A suspended org's refresh is refused (403) but keeps the refresh family: it works again once unblocked.
      const refreshToken = `mcp-rt-susp-${run}`
      await db.mcpRefreshToken.create({
        data: { grantId, familyId: `fam-susp-${run}`, tokenHash: hashOAuthSecret(refreshToken), expiresAt: new Date(Date.now() + 3_600_000) },
      })
      const refresh = () =>
        app.request('/oauth/mcp/token', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ grant_type: 'refresh_token', client_id: 'cursor', refresh_token: refreshToken }),
        })
      const blockedRefresh = await refresh()
      assert.equal(blockedRefresh.status, 403)
      assert.equal(((await blockedRefresh.json()) as { error: string }).error, 'access_denied')
      const kept = await db.mcpRefreshToken.findUniqueOrThrow({ where: { tokenHash: hashOAuthSecret(refreshToken) } })
      assert.equal(kept.revokedAt, null, 'a billing block must not revoke the refresh family')
      await db.organizationCommercial.update({ where: { organizationId: orgBId }, data: { status: 'active' } })
      assert.equal((await refresh()).status, 200, 'the same refresh token works once the org is unblocked')
      await db.organizationCommercial.update({ where: { organizationId: orgBId }, data: { status: 'suspended' } })

      // MCP OAuth authorize blocked for suspended org.
      assert.ok(env.gatewayUrl, 'gatewayUrl must be configured for MCP OAuth assertions')
      const challenge = sha256base64url('verifier-for-suspended-org-mcp-authorize-test')
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: 'cursor',
        redirect_uri: 'http://127.0.0.1:51724/callback',
        resource: `${env.gatewayUrl}/org/${orgBId}/mcp`,
        scope: 'mcp',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      })
      const authRes = await app.request(`/oauth/mcp/authorize?${params}`, { headers: { cookie: userFullCookie } })
      assert.equal(authRes.status, 403)

      // SkillPack device download blocked for suspended org.
      await db.device.create({
        data: { id: devId, organizationId: orgBId, memberId: memberBId, hostname: 'susp-host', os: 'linux', agentVersion: '0.1.0' },
      })
      await db.deviceToken.create({
        data: {
          id: tokRowId,
          organizationId: orgBId,
          memberId: memberBId,
          deviceId: devId,
          tokenHash: hashOAuthSecret(`rt-${run}`),
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      })
      await db.skillPack.create({
        data: { id: packId, organizationId: orgBId, slug: `susp-pack-${run}`, displayName: 'Susp' },
      })
      await db.skillPackVersion.create({
        data: {
          id: verId,
          skillPackId: packId,
          version: 1,
          status: 'published',
          blobKey: 'unused',
          contentHash: 'deadbeef',
          byteSize: 10,
          fileCount: 1,
          source: 'upload',
          sourceRef: {},
        },
      })
      const devJwt = signDeviceAccessToken({ sub: memberBId, org: orgBId, tid: tokRowId, did: devId })
      const dlRes = await app.request(`/v1/skill-pack-versions/${verId}/download`, {
        headers: { authorization: `Bearer ${devJwt}` },
      })
      assert.equal(dlRes.status, 403)
      assert.equal(((await dlRes.json()) as { error: string }).error, 'org_suspended')
    } finally {
      await db.mcpClientGrant.deleteMany({ where: { id: grantId } })
      await db.skillPack.deleteMany({ where: { id: packId } })
      await db.device.deleteMany({ where: { id: devId } })
      await db.organizationCommercial.update({ where: { organizationId: orgBId }, data: { status: 'active' } })
    }
  })

  it('/v1/mcp counts failed auth per IP, never a valid Member, and refuses a flooding address before token work', async () => {
    for (const key of rateLimitByKey.buckets.keys()) if (key.startsWith('checkrail-mcp:')) rateLimitByKey.buckets.delete(key)
    const grantId = `g-mcp-rl-${run}`
    const prevHops = env.trustedProxyHops
    Object.assign(env, { trustedProxyHops: 1 })
    try {
      await db.mcpOAuthClient.upsert({
        where: { clientId: 'cursor' },
        update: {},
        create: { clientId: 'cursor', clientName: 'Cursor', applicationType: 'native', tokenEndpointAuthMethod: 'none', redirectUris: ['http://127.0.0.1/callback'], dynamicallyRegistered: false },
      })
      await db.mcpClientGrant.create({
        data: {
          id: grantId,
          organizationId: orgBId,
          memberId: memberBId,
          kind: 'control_plane',
          oauthClientId: 'cursor',
          resource: `${env.betterAuthUrl}/v1/mcp`,
          scope: 'checkrail:read',
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      })
      const mcpToken = await issueMcpAccessToken(
        { issuer: env.mcpOauthIssuer, privateKey: await getMcpSigningKey(), kid: env.mcpOauthKid, ttlSeconds: 300 },
        { subject: memberBId, organizationId: orgBId, deviceId: null, clientTarget: null, clientId: 'cursor', grantId, resource: `${env.betterAuthUrl}/v1/mcp`, scope: 'checkrail:read' },
      )
      const call = (authorization: string, ip: string) =>
        app.request('/v1/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization, 'x-forwarded-for': ip },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        })
      // The gateway's address: valid Members never fill the failed-auth bucket.
      for (let i = 0; i <= MCP_FAILED_AUTH_IP_RPM; i++) assert.notEqual((await call(`Bearer ${mcpToken}`, '10.0.0.1')).status, 429)
      for (let i = 0; i < MCP_FAILED_AUTH_IP_RPM; i++) assert.equal((await call('Bearer not-a-token', '10.0.0.2')).status, 401)
      const smkProbe = `Bearer smk_${'x'.repeat(40)}`
      assert.equal((await call(smkProbe, '10.0.0.2')).status, 429, 'a full failed-auth bucket refuses before any key lookup')
      assert.equal((await call(`Bearer ${mcpToken}`, '10.0.0.2')).status, 429)
      const valid = await call(`Bearer ${mcpToken}`, '10.0.0.1')
      assert.notEqual(valid.status, 429, 'another address is not limited by the flood')
      assert.notEqual(valid.status, 401)
    } finally {
      Object.assign(env, { trustedProxyHops: prevHops })
      for (const key of rateLimitByKey.buckets.keys()) if (key.startsWith('checkrail-mcp:')) rateLimitByKey.buckets.delete(key)
      await db.mcpClientGrant.deleteMany({ where: { id: grantId } })
    }
  })

  it('[P2-5] restricts firstAccount auto-signup to self_hosted mode', async () => {
    const prevMode = env.deploymentMode
    const prevOpen = env.openSignup
    const prevSelf = env.selfServeSignup
    try {
      Object.assign(env, { deploymentMode: 'cloud', openSignup: false, selfServeSignup: false })
      assert.equal(await checkSignUp(`rando-${run}@example.com`, null), 'invitation_required')
      assert.equal(
        await checkSignIn(`rando-${run}@example.com`, { emailVerified: true, newUser: true, proof: { via: 'email' } }),
        'invitation_required',
      )
    } finally {
      Object.assign(env, { deploymentMode: prevMode, openSignup: prevOpen, selfServeSignup: prevSelf })
    }
  })

  it('[P2-6] revokes grants and prunes teamIds safely on team member removal and team deletion', async () => {
    const teamAId = `tm-a-${run}`
    const teamBId = `tm-b-${run}`
    const clientId = `cli-team-${run}`
    await db.organizationSettings.upsert({
      where: { organizationId: orgAId },
      update: { agentClientAllowlistEnabled: true },
      create: { organizationId: orgAId, agentClientAllowlistEnabled: true },
    })
    await db.team.createMany({
      data: [
        { id: teamAId, organizationId: orgAId, name: 'Team A', createdAt: new Date() },
        { id: teamBId, organizationId: orgAId, name: 'Team B', createdAt: new Date() },
      ],
    })
    await db.teamMember.createMany({
      data: [
        { id: `tm-m1-${run}`, teamId: teamAId, userId, createdAt: new Date() },
        { id: `tm-m2-${run}`, teamId: teamBId, userId: reviewer2Id, createdAt: new Date() },
      ],
    })
    await db.mcpOAuthClient.create({
      data: {
        clientId,
        clientName: 'Scoped Tool',
        applicationType: 'web',
        tokenEndpointAuthMethod: 'none',
        redirectUris: ['https://scoped.example.com/cb'],
        dynamicallyRegistered: true,
      },
    })
    const entry = await db.agentClientAllowlistEntry.create({
      data: {
        organizationId: orgAId,
        kind: 'client_id',
        value: clientId,
        status: 'allowed',
        teamIds: [teamAId, teamBId],
      },
    })
    const grantA = await db.mcpClientGrant.create({
      data: {
        organizationId: orgAId,
        memberId: memberAId,
        kind: 'gateway',
        oauthClientId: clientId,
        resource: `${env.gatewayUrl ?? 'http://localhost:3002'}/org/${orgAId}/mcp`,
        redirectUri: 'https://scoped.example.com/cb',
        scope: 'mcp',
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    })
    const grantB = await db.mcpClientGrant.create({
      data: {
        organizationId: orgAId,
        memberId: reviewer2MemberId,
        kind: 'gateway',
        oauthClientId: clientId,
        resource: `${env.gatewayUrl ?? 'http://localhost:3002'}/org/${orgAId}/mcp`,
        redirectUri: 'https://scoped.example.com/cb',
        scope: 'mcp',
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    })

    // 1. Removing user from Team A revokes grantA immediately while grantB stays live.
    const rmMember = await app.request(`/v1/teams/${teamAId}/members/${memberAId}`, {
      method: 'DELETE',
      headers: { cookie: userFullCookie, origin: env.adminOrigin },
    })
    assert.equal(rmMember.status, 200)
    assert.notEqual((await db.mcpClientGrant.findUniqueOrThrow({ where: { id: grantA.id } })).revokedAt, null)
    assert.equal((await db.mcpClientGrant.findUniqueOrThrow({ where: { id: grantB.id } })).revokedAt, null)

    // 2. Deleting Team A prunes teamAId from teamIds (leaving [teamBId]).
    const delA = await app.request(`/v1/teams/${teamAId}`, {
      method: 'DELETE',
      headers: { cookie: userFullCookie, origin: env.adminOrigin },
    })
    assert.equal(delA.status, 200)
    let updatedEntry = await db.agentClientAllowlistEntry.findUniqueOrThrow({ where: { id: entry.id } })
    assert.deepEqual(updatedEntry.teamIds, [teamBId])
    assert.equal(updatedEntry.status, 'allowed')
    assert.equal((await db.mcpClientGrant.findUniqueOrThrow({ where: { id: grantB.id } })).revokedAt, null)

    // 3. Deleting the SOLE remaining team (Team B) MUST NOT widen entry to org-wide: demotes to pending and revokes grantB.
    const delB = await app.request(`/v1/teams/${teamBId}`, {
      method: 'DELETE',
      headers: { cookie: userFullCookie, origin: env.adminOrigin },
    })
    assert.equal(delB.status, 200)
    updatedEntry = await db.agentClientAllowlistEntry.findUniqueOrThrow({ where: { id: entry.id } })
    assert.deepEqual(updatedEntry.teamIds, [])
    assert.equal(updatedEntry.status, 'pending')
    assert.notEqual((await db.mcpClientGrant.findUniqueOrThrow({ where: { id: grantB.id } })).revokedAt, null)

    // 4. Concurrent deletion of two teams referencing the same allowlist entry loses neither update.
    const teamCId = `tm-c-${run}`
    const teamDId = `tm-d-${run}`
    const concClientId = `cli-team-conc-${run}`
    await db.team.createMany({
      data: [
        { id: teamCId, organizationId: orgAId, name: 'Team C', createdAt: new Date() },
        { id: teamDId, organizationId: orgAId, name: 'Team D', createdAt: new Date() },
      ],
    })
    await db.mcpOAuthClient.create({
      data: {
        clientId: concClientId,
        clientName: 'Concurrent Team Tool',
        applicationType: 'web',
        tokenEndpointAuthMethod: 'none',
        redirectUris: ['https://conc.example.com/cb'],
        dynamicallyRegistered: true,
      },
    })
    const concEntry = await db.agentClientAllowlistEntry.create({
      data: {
        organizationId: orgAId,
        kind: 'client_id',
        value: concClientId,
        status: 'allowed',
        teamIds: [teamCId, teamDId],
      },
    })
    const [delC, delD] = await Promise.all([
      app.request(`/v1/teams/${teamCId}`, {
        method: 'DELETE',
        headers: { cookie: userFullCookie, origin: env.adminOrigin },
      }),
      app.request(`/v1/teams/${teamDId}`, {
        method: 'DELETE',
        headers: { cookie: userFullCookie, origin: env.adminOrigin },
      }),
    ])
    assert.equal(delC.status, 200)
    assert.equal(delD.status, 200)
    const afterConc = await db.agentClientAllowlistEntry.findUniqueOrThrow({ where: { id: concEntry.id } })
    assert.deepEqual(afterConc.teamIds, [])
    assert.equal(afterConc.status, 'pending')
  })

  it('[P2-7] serializes concurrent review decisions with 409 invalid_state and single AuditLog', async () => {
    const bundle = await db.bundle.create({
      data: { organizationId: orgAId, slug: `race-b-${run}`, displayName: 'Race Bundle', createdByMemberId: memberAId },
    })
    const version = await db.bundleVersion.create({
      data: {
        organizationId: orgAId,
        bundleId: bundle.id,
        version: 1,
        status: 'pending_security',
        manifest: { schemaVersion: 'checkrail/v1', metadata: { name: 'race' }, mcpServers: [] },
        createdByMemberId: memberAId,
      },
    })
    const reviewReq = await db.reviewRequest.create({
      data: {
        organizationId: orgAId,
        artifactType: 'bundle',
        bundleVersionId: version.id,
        status: 'pending',
        submittedByMemberId: memberAId,
      },
    })

    const [r1, r2] = await Promise.all([
      app.request(`/v1/review-requests/${reviewReq.id}/approve`, {
        method: 'POST',
        headers: { cookie: reviewer2Cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ note: 'ok 1' }),
      }),
      app.request(`/v1/review-requests/${reviewReq.id}/reject`, {
        method: 'POST',
        headers: { cookie: reviewer2Cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ note: 'no 2' }),
      }),
    ])
    const statuses = [r1.status, r2.status].sort((a, b) => a - b)
    assert.deepEqual(statuses, [200, 409])
    const auditRows = await db.auditLog.findMany({
      where: { organizationId: orgAId, targetId: version.id, action: { in: ['review.approved', 'review.rejected'] } },
    })
    assert.equal(auditRows.length, 1, 'only the winning decision writes an AuditLog entry')
  })

  it('[P2-8] caps rate-limit Map with oldest-entry FIFO eviction', () => {
    rateLimitByKey.buckets.clear()
    for (let i = 0; i < 6; i++) {
      const res = rateLimitByKey({ windowMs: 60_000, max: 5, key: `fifo-${i}`, maxBuckets: 3 })
      assert.equal(res.allowed, true)
    }
    assert.equal(rateLimitByKey.buckets.size, 3)
    assert.deepEqual([...rateLimitByKey.buckets.keys()], ['fifo-3', 'fifo-4', 'fifo-5'])
    rateLimitByKey.buckets.clear()
  })

  it('[P3-10] enforces allowlist org scoping, parseTokenBody safety, operator safeParse, and heartbeat agentVersion max(64)', async () => {
    // 1. Allowlist GET does not leak another org's admin-registered McpOAuthClient metadata.
    const otherClientId = `cli-orgb-${run}`
    await db.mcpOAuthClient.create({
      data: {
        clientId: otherClientId,
        organizationId: orgBId,
        clientName: 'Secret OrgB Client',
        applicationType: 'web',
        tokenEndpointAuthMethod: 'client_secret_basic',
        redirectUris: ['https://secret-orgb.example/cb'],
        dynamicallyRegistered: false,
      },
    })
    await db.agentClientAllowlistEntry.create({
      data: { organizationId: orgAId, kind: 'client_id', value: otherClientId, status: 'allowed' },
    })
    const alRes = await app.request('/v1/agent-client-allowlist', { headers: { cookie: userFullCookie } })
    assert.equal(alRes.status, 200)
    const alBody = (await alRes.json()) as { entries: { value: string; label: string | null; redirectUris?: string[] }[] }
    const leaked = alBody.entries.find((e) => e.value === otherClientId)
    assert.ok(leaked)
    assert.equal(leaked.label, null)
    assert.deepEqual(leaked.redirectUris, [])

    // 2. parseTokenBody safely rejects malformed JSON and non-string values with 400 (no 500).
    const badJsonTok = await app.request('/oauth/mcp/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad json',
    })
    assert.equal(badJsonTok.status, 400)
    const nonStrRevoke = await app.request('/oauth/mcp/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: { nested: true } }),
    })
    assert.equal(nonStrRevoke.status, 400)

    // 3. Operator suspend route uses safeParse (400 instead of 500).
    await db.platformOperator.upsert({
      where: { userId },
      update: {},
      create: { userId, source: 'test' },
    })
    try {
      const badSuspend = await app.request(`/v1/operator/organizations/${orgBId}/suspend`, {
        method: 'POST',
        headers: { cookie: userFullCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ suspended: 'yes' }),
      })
      assert.equal(badSuspend.status, 400)
    } finally {
      await db.platformOperator.deleteMany({ where: { userId } })
    }

    // 4. Device heartbeat caps agentVersion to 64 chars.
    const devId = `d-hb-${run}`
    const tokId = `dt-hb-${run}`
    await db.device.create({
      data: { id: devId, organizationId: orgAId, memberId: memberAId, hostname: 'hb-host', os: 'linux', agentVersion: '0.1.0' },
    })
    await db.deviceToken.create({
      data: {
        id: tokId,
        organizationId: orgAId,
        memberId: memberAId,
        deviceId: devId,
        tokenHash: hashOAuthSecret(`rt-hb-${run}`),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    })
    const devJwt = signDeviceAccessToken({ sub: memberAId, org: orgAId, tid: tokId, did: devId })
    const longHb = await app.request('/v1/devices/me/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer ${devJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agentVersion: 'x'.repeat(65) }),
    })
    assert.equal(longHb.status, 400)
    const okHb = await app.request('/v1/devices/me/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer ${devJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agentVersion: '1.2.3' }),
    })
    assert.equal(okHb.status, 200)
    // The desktop agent reads this field to learn that it is outdated.
    const { serverVersion } = (await okHb.json()) as { serverVersion: string }
    assert.match(serverVersion, /^\d+\.\d+\.\d+$/)

    // Devices tells admins which laptops run an older agent than this server.
    for (const [agentVersion, outdated] of [['0.0.1', true], [serverVersion, false]] as const) {
      await db.device.update({ where: { id: devId }, data: { agentVersion } })
      const listRes = await app.request('/v1/devices', { headers: { cookie: userFullCookie } })
      assert.equal(listRes.status, 200)
      const list = (await listRes.json()) as { serverVersion: string; devices: { id: string; agentOutdated: boolean }[] }
      assert.equal(list.serverVersion, serverVersion)
      assert.equal(list.devices.find((d) => d.id === devId)?.agentOutdated, outdated)
      const detailRes = await app.request(`/v1/devices/${devId}`, { headers: { cookie: userFullCookie } })
      assert.equal(detailRes.status, 200)
      const { device } = (await detailRes.json()) as { device: { agentOutdated: boolean } }
      assert.equal(device.agentOutdated, outdated)
    }
  })
})
