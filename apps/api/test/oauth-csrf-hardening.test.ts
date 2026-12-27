import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'

const { prismaBase: db } = await import('../src/db.js')
const { env } = await import('../src/env.js')
const { auth } = await import('../src/auth.js')
const { buildApp } = await import('../src/app.js')
const { canSkipConsent, isLoopbackOrNativeRedirect } = await import('../src/lib/mcp-oauth.js')
const { discoverOidcEndpoints } = await import('../src/lib/sso.js')
const { assertProductionSecrets, isLocalhostOrigin } = await import('../src/lib/self-hosted-secrets.js')
const { deriveBlobSigningKey, signBlobDownloadToken, verifyBlobDownloadToken } = await import('../src/lib/blob-store.js')
const { validatePlatformBootstrapEnv } = await import('../src/lib/platform-bootstrap.js')
const { ensureTrialCommercial } = await import('../src/lib/commercial.js')
const { hashRefreshToken } = await import('../src/lib/tokens.js')
const { createBundleVersion, createSkillPackVersionFromFiles, submitBundleForReview, submitSkillPackForReview, updateBundleDraft } = await import(
  '../src/catalog/authoring.js'
)

function cookieHeader(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ')
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

async function createSignedInMember(opts: {
  email: string
  name: string
  organizationId: string
  orgRole: 'owner' | 'admin' | 'member'
  productRoles?: ('editor' | 'security' | 'admin')[]
}) {
  const prevOpen = env.openSignup
  env.openSignup = true
  const signUp = await auth.api.signUpEmail({
    body: { email: opts.email, password: 'Sup3rSecret!Pass', name: opts.name },
    asResponse: true,
  })
  env.openSignup = prevOpen
  const cookie = cookieHeader(signUp)
  const userId = ((await signUp.json()) as { user: { id: string } }).user.id
  await db.user.update({ where: { id: userId }, data: { emailVerified: true } })
  const member = await db.member.create({
    data: {
      id: `m-${userId}`,
      organizationId: opts.organizationId,
      userId,
      role: opts.orgRole,
      active: true,
      createdAt: new Date(),
    },
  })
  for (const role of opts.productRoles ?? []) {
    await db.productRoleAssignment.create({
      data: { organizationId: opts.organizationId, memberId: member.id, role },
    })
  }
  await db.session.updateMany({ where: { userId }, data: { activeOrganizationId: opts.organizationId } })
  return { userId, memberId: member.id, cookie }
}

describe('MCP OAuth consent gating (unit)', () => {
  it('never skips consent for loopback, native custom scheme, or mismatched redirect_uri', () => {
    assert.equal(isLoopbackOrNativeRedirect('http://127.0.0.1:49152/callback'), true)
    assert.equal(isLoopbackOrNativeRedirect('http://localhost:8787/callback'), true)
    assert.equal(isLoopbackOrNativeRedirect('http://[::1]:8787/callback'), true)
    assert.equal(isLoopbackOrNativeRedirect('https://localhost:8443/callback'), true)
    assert.equal(isLoopbackOrNativeRedirect('https://sub.localhost/callback'), true)
    assert.equal(isLoopbackOrNativeRedirect('https://127.0.0.2/callback'), true)
    assert.equal(isLoopbackOrNativeRedirect('https://127.255.255.254:8443/callback'), true)
    assert.equal(isLoopbackOrNativeRedirect('cursor://anysphere.cursor-mcp/oauth/callback'), true)
    assert.equal(isLoopbackOrNativeRedirect('https://claude.ai/api/mcp/auth_callback'), false)

    assert.equal(
      canSkipConsent(
        { redirectUri: 'http://127.0.0.1:49152/callback', scope: 'mcp' },
        { redirectUri: 'http://127.0.0.1:49152/callback', scope: 'mcp' },
      ),
      false,
    )
    assert.equal(
      canSkipConsent(
        { redirectUri: 'cursor://anysphere.cursor-mcp/oauth/callback', scope: 'mcp' },
        { redirectUri: 'cursor://anysphere.cursor-mcp/oauth/callback', scope: 'mcp' },
      ),
      false,
    )
    assert.equal(
      canSkipConsent(
        { redirectUri: 'https://claude.com/api/mcp/auth_callback', scope: 'mcp' },
        { redirectUri: 'https://claude.ai/api/mcp/auth_callback', scope: 'mcp' },
      ),
      false,
    )
    assert.equal(
      canSkipConsent(
        { redirectUri: 'https://claude.ai/api/mcp/auth_callback', scope: 'mcp' },
        { redirectUri: null, scope: 'mcp' },
      ),
      false,
    )
    assert.equal(
      canSkipConsent(
        { redirectUri: 'https://claude.ai/api/mcp/auth_callback', scope: 'mcp' },
        { redirectUri: 'https://claude.ai/api/mcp/auth_callback', scope: 'mcp' },
      ),
      true,
    )
  })
})

describe('OIDC SSO secondary endpoint SSRF validation', () => {
  const baseDoc = {
    issuer: 'https://idp.example.com/tenant',
    authorization_endpoint: 'https://idp.example.com/authorize',
    token_endpoint: 'https://idp.example.com/token',
    jwks_uri: 'https://idp.example.com/jwks',
    userinfo_endpoint: 'https://idp.example.com/userinfo',
  }
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }]
  const serve = (doc: Record<string, unknown>) => async () => Response.json(doc)

  it('rejects private IP literals on token_endpoint, jwks_uri, and userinfo_endpoint', async () => {
    for (const [field, badUrl] of [
      ['token_endpoint', 'https://169.254.169.254/latest/meta-data'],
      ['jwks_uri', 'https://10.0.0.1/jwks'],
      ['userinfo_endpoint', 'https://127.0.0.1/userinfo'],
      ['userinfo_endpoint', 'https://[::1]/userinfo'],
      ['userinfo_endpoint', 'http://idp.example.com/userinfo'],
    ] as const) {
      await assert.rejects(
        discoverOidcEndpoints(baseDoc.issuer, serve({ ...baseDoc, [field]: badUrl }), publicDns),
        /blocked|non-https/,
        `${field}=${badUrl}`,
      )
    }
  })

  it('rejects secondary endpoints whose DNS resolves to private IPs', async () => {
    const dnsWithPrivateJwks = async (host: string) =>
      host === 'internal-jwks.example.com'
        ? [{ address: '10.20.30.40', family: 4 as const }]
        : [{ address: '93.184.216.34', family: 4 as const }]

    await assert.rejects(
      discoverOidcEndpoints(
        baseDoc.issuer,
        serve({ ...baseDoc, jwks_uri: 'https://internal-jwks.example.com/keys' }),
        dnsWithPrivateJwks,
      ),
      /blocked/,
    )
  })
})

describe('Production secrets, boot env guards, and HKDF blob signing', () => {
  const secretA = 'a'.repeat(40)
  const secretB = 'b'.repeat(40)
  const secretC = 'c'.repeat(40)

  it('enforces >=32 chars, placeholder rejection, and distinct keys across secrets', () => {
    assert.doesNotThrow(() =>
      assertProductionSecrets({
        betterAuthSecret: secretA,
        deviceJwtSecret: secretB,
        blobSigningSecret: secretC,
        connectorHostSecret: 'd'.repeat(40),
        platformBootstrapSecret: 'e'.repeat(40),
      }),
    )
    assert.throws(
      () => assertProductionSecrets({ betterAuthSecret: secretA, deviceJwtSecret: secretA }),
      /distinct/,
    )
    assert.throws(
      () => assertProductionSecrets({ betterAuthSecret: secretA, deviceJwtSecret: secretB, blobSigningSecret: secretA }),
      /blobSigningSecret.*distinct/,
    )
    assert.throws(
      () =>
        assertProductionSecrets({
          betterAuthSecret: secretA,
          deviceJwtSecret: secretB,
          blobSigningSecret: secretC,
          connectorHostSecret: secretC,
        }),
      /connectorHostSecret.*blobSigningSecret.*distinct/,
    )
    assert.throws(
      () => assertProductionSecrets({ betterAuthSecret: secretA, deviceJwtSecret: secretB, connectorHostSecret: 'short' }),
      /at least 32/,
    )
    assert.throws(
      () =>
        assertProductionSecrets({
          betterAuthSecret: secretA,
          deviceJwtSecret: secretB,
          platformBootstrapSecret: 'change-me-bootstrap-secret-that-is-long-enough',
        }),
      /placeholders/,
    )
    assert.equal(isLocalhostOrigin('http://localhost:3000'), true)
    assert.equal(isLocalhostOrigin('https://127.0.0.1'), true)
    assert.equal(isLocalhostOrigin('https://admin.checkrail.example'), false)
  })

  it('derives a domain-separated HKDF blob signing key and refuses dev fallback outside dev/test', () => {
    const derived = deriveBlobSigningKey({ BETTER_AUTH_SECRET: secretA, NODE_ENV: 'production' })
    assert.equal(derived.length, 32)
    assert.notDeepEqual(derived, Buffer.from(secretA, 'utf8'))
    assert.deepEqual(derived, deriveBlobSigningKey({ BETTER_AUTH_SECRET: secretA, NODE_ENV: 'production' }))

    assert.throws(
      () => deriveBlobSigningKey({ NODE_ENV: 'production' }),
      /BLOB_SIGNING_SECRET or BETTER_AUTH_SECRET is required/,
    )
    assert.throws(
      () => deriveBlobSigningKey({ NODE_ENV: 'staging' }),
      /BLOB_SIGNING_SECRET or BETTER_AUTH_SECRET is required/,
    )

    const prevBlob = process.env.BLOB_SIGNING_SECRET
    const prevAuth = process.env.BETTER_AUTH_SECRET
    try {
      delete process.env.BLOB_SIGNING_SECRET
      process.env.BETTER_AUTH_SECRET = secretA
      const token = signBlobDownloadToken('org/pack/v1/hash.zip', 60)
      assert.equal(verifyBlobDownloadToken(token, 'org/pack/v1/hash.zip'), true)
      // Token signed with derived key must not verify under raw BETTER_AUTH_SECRET as BLOB_SIGNING_SECRET.
      process.env.BLOB_SIGNING_SECRET = secretA
      assert.equal(verifyBlobDownloadToken(token, 'org/pack/v1/hash.zip'), false)
    } finally {
      if (prevBlob === undefined) delete process.env.BLOB_SIGNING_SECRET
      else process.env.BLOB_SIGNING_SECRET = prevBlob
      if (prevAuth === undefined) delete process.env.BETTER_AUTH_SECRET
      else process.env.BETTER_AUTH_SECRET = prevAuth
    }
  })

  it('rejects weak PLATFORM_BOOTSTRAP_SECRET in production', () => {
    const weak = validatePlatformBootstrapEnv({
      deploymentMode: 'cloud',
      configuredSecret: 'short-secret',
      isProduction: true,
    })
    assert.equal(weak.ok, false)
    if (!weak.ok) assert.equal(weak.error, 'bootstrap_secret_weak')

    const placeholder = validatePlatformBootstrapEnv({
      deploymentMode: 'cloud',
      configuredSecret: 'change-me-bootstrap-secret-32-chars-minimum',
      isProduction: true,
    })
    assert.equal(placeholder.ok, false)
  })

  it('fails API env boot in NODE_ENV=production on weak secrets, open signup, or localhost origins', () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const baseProdEnv: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'production',
      DEPLOYMENT_MODE: 'cloud',
      DATABASE_URL: 'postgresql://unused:unused@localhost:5432/unused',
      BETTER_AUTH_SECRET: secretA,
      DEVICE_JWT_SECRET: secretB,
      BETTER_AUTH_URL: 'https://api.checkrail.example',
      ADMIN_ORIGIN: 'https://admin.checkrail.example',
      MCP_OAUTH_PRIVATE_KEY: pem,
      MCP_OAUTH_KID: 'prod-k1',
    }
    const boot = (overrides: Record<string, string | undefined>) => {
      const merged: Record<string, string | undefined> = { ...baseProdEnv, ...overrides }
      for (const [k, v] of Object.entries(merged)) {
        if (v === undefined) delete merged[k]
      }
      return spawnSync(process.execPath, ['--import', 'tsx', '-e', "await import('./src/env.ts')"], {
        env: merged,
        encoding: 'utf8',
      })
    }

    assert.equal(boot({}).status, 0, 'valid production config boots cleanly')
    assert.match(boot({ BETTER_AUTH_SECRET: secretB }).stderr, /distinct/)
    assert.match(boot({ DEVICE_JWT_SECRET: 'short' }).stderr, /at least 32/)
    assert.match(boot({ CHECKRAIL_OPEN_SIGNUP: '1' }).stderr, /CHECKRAIL_OPEN_SIGNUP=1 is forbidden/)
    assert.match(boot({ BETTER_AUTH_URL: undefined }).stderr, /BETTER_AUTH_URL/)
    assert.match(boot({ ADMIN_ORIGIN: 'http://localhost:3000' }).stderr, /ADMIN_ORIGIN/)
    assert.match(boot({ BLOB_SIGNING_SECRET: 'change-me-blob-secret-32-chars-minimum' }).stderr, /blobSigningSecret/)
    assert.match(boot({ PLATFORM_BOOTSTRAP_SECRET: 'short-boot' }).stderr, /platformBootstrapSecret/)
  })
})

describe('MR-7 HTTP + Postgres hardening (OAuth, CSRF, body-limit, four-eyes, RBAC)', () => {
  const run = Date.now()
  const orgId = `mr7-org-${run}`
  const orgSlug = `mr7-org-${run}`
  const app = buildApp()
  let owner: Awaited<ReturnType<typeof createSignedInMember>>
  let secondOwner: Awaited<ReturnType<typeof createSignedInMember>>
  let adminUser: Awaited<ReturnType<typeof createSignedInMember>>
  let editorUser: Awaited<ReturnType<typeof createSignedInMember>>
  let securityUser: Awaited<ReturnType<typeof createSignedInMember>>
  let reviewer2: Awaited<ReturnType<typeof createSignedInMember>>
  let plainMember: Awaited<ReturnType<typeof createSignedInMember>>
  const userIds: string[] = []

  before(async () => {
    await db.organization.create({
      data: { id: orgId, name: 'MR7 Org', slug: orgSlug, createdAt: new Date() },
    })
    await ensureTrialCommercial(db, orgId)
    await db.organizationSettings.create({ data: { organizationId: orgId } })

    owner = await createSignedInMember({ email: `owner-${run}@mr7.test`, name: 'Owner', organizationId: orgId, orgRole: 'owner' })
    secondOwner = await createSignedInMember({ email: `owner2-${run}@mr7.test`, name: 'Owner2', organizationId: orgId, orgRole: 'owner' })
    adminUser = await createSignedInMember({ email: `admin-${run}@mr7.test`, name: 'Admin', organizationId: orgId, orgRole: 'admin' })
    editorUser = await createSignedInMember({
      email: `editor-${run}@mr7.test`,
      name: 'Editor',
      organizationId: orgId,
      orgRole: 'member',
      productRoles: ['editor'],
    })
    securityUser = await createSignedInMember({
      email: `sec-${run}@mr7.test`,
      name: 'Security',
      organizationId: orgId,
      orgRole: 'member',
      productRoles: ['editor', 'security'],
    })
    reviewer2 = await createSignedInMember({
      email: `sec2-${run}@mr7.test`,
      name: 'Security2',
      organizationId: orgId,
      orgRole: 'member',
      productRoles: ['security'],
    })
    plainMember = await createSignedInMember({
      email: `member-${run}@mr7.test`,
      name: 'Member',
      organizationId: orgId,
      orgRole: 'member',
    })
    userIds.push(
      owner.userId,
      secondOwner.userId,
      adminUser.userId,
      editorUser.userId,
      securityUser.userId,
      reviewer2.userId,
      plainMember.userId,
    )
  })

  after(async () => {
    await db.deviceAuthCode.deleteMany({ where: { organizationId: orgId } })
    await db.deviceToken.deleteMany({ where: { organizationId: orgId } })
    await db.device.deleteMany({ where: { organizationId: orgId } })
    await db.reviewRequest.deleteMany({ where: { organizationId: orgId } })
    await db.mcpServer.deleteMany({ where: { organizationId: orgId } })
    await db.bundle.deleteMany({ where: { organizationId: orgId } })
    await db.skillPack.deleteMany({ where: { organizationId: orgId } })
    await db.auditLog.deleteMany({ where: { organizationId: orgId } })
    await db.organization.deleteMany({ where: { id: orgId } })
    await db.user.deleteMany({ where: { id: { in: userIds } } })
  })

  it('requires explicit consent for loopback MCP OAuth redirects even with an active grant, and sets HTML security headers', async () => {
    const device = await db.device.create({
      data: {
        organizationId: orgId,
        memberId: owner.memberId,
        hostname: 'laptop-mr7',
        os: 'macos',
        agentVersion: '0.1.0',
      },
    })
    const resource = `http://127.0.0.1:37621/mcp/${device.id}/cursor/github`
    await db.mcpOAuthClient.upsert({
      where: { clientId: 'cursor' },
      update: {},
      create: {
        clientId: 'cursor',
        clientName: 'Cursor',
        applicationType: 'native',
        tokenEndpointAuthMethod: 'none',
        redirectUris: ['http://127.0.0.1:8787/callback'],
      },
    })
    await db.mcpClientGrant.create({
      data: {
        organizationId: orgId,
        memberId: owner.memberId,
        deviceId: device.id,
        oauthClientId: 'cursor',
        clientTarget: 'cursor',
        kind: 'device_loopback',
        resource,
        scope: 'mcp',
        redirectUri: 'http://127.0.0.1:8787/callback',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    })

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: 'cursor',
      redirect_uri: 'http://127.0.0.1:59999/callback',
      resource,
      scope: 'mcp',
      code_challenge: pkceChallenge('v'.repeat(48)),
      code_challenge_method: 'S256',
      state: 'st1',
    })
    const res = await app.request(`/oauth/mcp/authorize?${params}`, {
      headers: { cookie: owner.cookie },
    })
    assert.equal(res.status, 200, 'loopback redirect must render consent screen, never auto-302')
    assert.equal(res.headers.get('x-frame-options'), 'DENY')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('referrer-policy'), 'same-origin')
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const csp = res.headers.get('content-security-policy') ?? ''
    assert.match(csp, /frame-ancestors 'none'/)
    assert.match(csp, /connect-src 'self'/)
    assert.doesNotMatch(csp, /form-action/)
  })

  it('hardens device OAuth: HTML CSP headers, strict Origin, hashed auth code, PKCE-before-consume, atomic concurrent refresh rotation, and revoked device rejection', async () => {
    const verifier = 'device-pkce-verifier-'.padEnd(48, 'x')
    const challenge = pkceChallenge(verifier)
    const redirectUri = 'http://127.0.0.1:49321/cb'
    const q = new URLSearchParams({
      client_id: 'desktop',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      redirect_uri: redirectUri,
      state: 'dev-state',
    })

    // GET /device/authorize carries full HTML security headers including frame-ancestors 'none' and X-Frame-Options: DENY.
    const getRes = await app.request(`/device/authorize?${q}`, { headers: { cookie: owner.cookie } })
    assert.equal(getRes.status, 200)
    assert.equal(getRes.headers.get('x-frame-options'), 'DENY')
    assert.match(getRes.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/)
    assert.match(getRes.headers.get('content-security-policy') ?? '', /connect-src 'self'/)

    // POST /device/authorize rejects spoofed Host + matching spoofed Origin.
    const spoofedRes = await app.request('https://evil.example/device/authorize', {
      method: 'POST',
      headers: {
        cookie: owner.cookie,
        origin: 'https://evil.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ ...Object.fromEntries(q), organization_id: orgId }),
    })
    assert.equal(spoofedRes.status, 403)

    // Legitimate POST /device/authorize issues code and stores only its SHA-256 hash.
    const postRes = await app.request('/device/authorize', {
      method: 'POST',
      headers: {
        cookie: owner.cookie,
        origin: new URL(env.betterAuthUrl).origin,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ ...Object.fromEntries(q), organization_id: orgId }),
    })
    assert.equal(postRes.status, 302)
    const location = new URL(postRes.headers.get('location')!)
    const rawCode = location.searchParams.get('code')!
    assert.ok(rawCode)

    const storedRow = await db.deviceAuthCode.findUnique({ where: { code: hashRefreshToken(rawCode) } })
    assert.ok(storedRow, 'DeviceAuthCode.code is stored hashed')
    assert.equal(await db.deviceAuthCode.findUnique({ where: { code: rawCode } }), null, 'raw code is not stored')

    // Non-string JSON fields and FormData File uploads on /oauth/token must return 400 invalid_request (never 500).
    for (const payload of [
      { grant_type: 'authorization_code', code: { nested: 1 }, code_verifier: verifier, redirect_uri: redirectUri },
      { grant_type: 'authorization_code', code: 12345, code_verifier: verifier, redirect_uri: redirectUri },
      { grant_type: 'refresh_token', refresh_token: ['not', 'a', 'string'] },
      ['array-root'],
    ]) {
      const badJson = await app.request('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      assert.equal(badJson.status, 400)
      assert.equal(((await badJson.json()) as { error?: string }).error, 'invalid_request')
    }
    const formWithFile = new FormData()
    formWithFile.set('grant_type', 'refresh_token')
    formWithFile.set('refresh_token', new File(['tok'], 'tok.txt', { type: 'text/plain' }))
    const badForm = await app.request('/oauth/token', {
      method: 'POST',
      body: formWithFile,
    })
    assert.equal(badForm.status, 400)
    assert.equal(((await badForm.json()) as { error?: string }).error, 'invalid_request')

    // Presenting the stored hash directly fails.
    const hashReplay = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: storedRow.code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      }),
    })
    assert.equal(hashReplay.status, 400)

    // Wrong PKCE verifier fails WITHOUT consuming the auth code.
    const badPkce = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: rawCode,
        code_verifier: 'wrong-verifier-'.padEnd(48, 'z'),
        redirect_uri: redirectUri,
      }),
    })
    assert.equal(badPkce.status, 400)
    assert.equal((await db.deviceAuthCode.findUniqueOrThrow({ where: { id: storedRow.id } })).usedAt, null)

    // Correct verifier succeeds and consumes the auth code.
    const tokenRes = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: rawCode,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      }),
    })
    assert.equal(tokenRes.status, 200)
    const initialPair = (await tokenRes.json()) as { refresh_token: string }

    // Concurrent refresh rotation: exactly one wins, loser revokes the entire token family (including the new token).
    const refreshReq = () =>
      app.request('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: initialPair.refresh_token }),
      })
    const [r1, r2] = await Promise.all([refreshReq(), refreshReq()])
    assert.deepEqual([r1.status, r2.status].sort(), [200, 400])
    const winnerBody = (await (r1.status === 200 ? r1 : r2).json()) as { refresh_token: string }
    const afterWinner = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: winnerBody.refresh_token }),
    })
    assert.equal(afterWinner.status, 400, 'winner token was revoked by concurrent replay family kill')

    // Revoked device rejects refresh with 403 access_revoked.
    const revokedDevice = await db.device.create({
      data: {
        organizationId: orgId,
        memberId: owner.memberId,
        hostname: 'revoked-laptop',
        os: 'macos',
        agentVersion: '0.1.0',
        revokedAt: new Date(),
      },
    })
    const rawRevokedRefresh = `ref-revoked-${run}`
    await db.deviceToken.create({
      data: {
        organizationId: orgId,
        memberId: owner.memberId,
        deviceId: revokedDevice.id,
        tokenHash: hashRefreshToken(rawRevokedRefresh),
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    })
    const revokedRefreshRes = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: rawRevokedRefresh }),
    })
    assert.equal(revokedRefreshRes.status, 403)
    assert.equal(((await revokedRefreshRes.json()) as { error?: string }).error, 'access_revoked')
  })

  it('answers a refresh with access_revoked after offboarding, and invalid_grant when an active member replays a token', async () => {
    const leaver = await createSignedInMember({
      email: `leaver-${run}@oauth.test`,
      name: 'Leaver',
      organizationId: orgId,
      orgRole: 'member',
    })
    const device = await db.device.create({
      data: { organizationId: orgId, memberId: leaver.memberId, hostname: 'leaver-laptop', os: 'macos', agentVersion: '0.1.0' },
    })
    const seedToken = async (raw: string) => {
      await db.deviceToken.create({
        data: {
          organizationId: orgId,
          memberId: leaver.memberId,
          deviceId: device.id,
          tokenHash: hashRefreshToken(raw),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      })
      return raw
    }
    const refresh = async (token: string) => {
      const res = await app.request('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: token }),
      })
      return { status: res.status, body: (await res.json()) as { error?: string; refresh_token?: string } }
    }
    const setActive = async (active: boolean) => {
      const res = await app.request(`/v1/members/${leaver.memberId}/active`, {
        method: 'PATCH',
        headers: { cookie: owner.cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ active }),
      })
      assert.equal(res.status, 200)
    }
    const liveTokens = () => db.deviceToken.count({ where: { memberId: leaver.memberId, revokedAt: null } })
    const invalidGrant = { status: 400, body: { error: 'invalid_grant' } }
    const accessRevoked = { status: 403, body: { error: 'access_revoked' } }

    // Active member: replaying a rotated token is theft, not offboarding, and kills the successor.
    const replayed = await seedToken(`ref-replayed-${run}`)
    assert.equal((await refresh(replayed)).status, 200)
    assert.equal(await liveTokens(), 1)
    assert.deepEqual(await refresh(replayed), invalidGrant)
    assert.equal(await liveTokens(), 0)

    // Offboarded through the route, which revokes the token itself: CheckRail Agent still learns why.
    const current = await seedToken(`ref-current-${run}`)
    await setActive(false)
    assert.equal(await liveTokens(), 0)
    const issued = await db.deviceToken.count({ where: { memberId: leaver.memberId } })
    assert.deepEqual(await refresh(current), accessRevoked)
    assert.equal(await db.deviceToken.count({ where: { memberId: leaver.memberId } }), issued, 'no token issued')

    // Reactivated: the old token stays dead and the member signs in again.
    await setActive(true)
    assert.deepEqual(await refresh(current), invalidGrant)

    // Active member on a revoked device, holding a token that is already revoked.
    await db.device.update({ where: { id: device.id }, data: { revokedAt: new Date() } })
    assert.deepEqual(await refresh(current), accessRevoked)
    assert.equal(await liveTokens(), 0)
  })

  it('enforces global CSRF Origin + Content-Type checks and global 1 MiB body limit', async () => {
    // Missing or untrusted Origin blocked on cookie-authenticated mutating /v1/* routes.
    for (const [method, path] of [
      ['POST', '/v1/bundles'],
      ['PATCH', '/v1/organization-settings'],
      ['POST', '/v1/teams'],
      ['POST', '/v1/review-requests'],
    ] as const) {
      const noOrigin = await app.request(path, {
        method,
        headers: { cookie: owner.cookie, 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(noOrigin.status, 403, `${method} ${path} missing Origin`)

      const badOrigin = await app.request(path, {
        method,
        headers: { cookie: owner.cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(badOrigin.status, 403, `${method} ${path} evil Origin`)
    }

    // Wrong Content-Type (e.g. text/plain or form-urlencoded) rejected with 415 even with trusted Origin.
    const textPlain = await app.request('/v1/teams', {
      method: 'POST',
      headers: { cookie: owner.cookie, origin: env.adminOrigin, 'content-type': 'text/plain' },
      body: '{"name":"x"}',
    })
    assert.equal(textPlain.status, 415)

    // Global 1 MiB body limit triggers 413 on /v1/devices/me/inventory and /v1/bundles.
    const huge = JSON.stringify({ data: 'x'.repeat(1_100_000) })
    const hugeInv = await app.request('/v1/devices/me/inventory', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: huge,
    })
    assert.equal(hugeInv.status, 413)
    assert.equal(((await hugeInv.json()) as { error?: string }).error, 'payload_too_large')

    // Non-cookie device endpoint is NOT blocked by CSRF Origin check (reaches requireDevice -> 401).
    const devHeartbeat = await app.request('/v1/devices/me/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(devHeartbeat.status, 401)
  })

  it('tracks all draft contributors and blocks self-approval in four-eyes reviews', async () => {
    const bundle = await db.bundle.create({
      data: {
        organizationId: orgId,
        slug: `b-${run}`,
        displayName: 'Four Eyes Bundle',
        createdByMemberId: editorUser.memberId,
      },
    })
    const manifest = {
      apiVersion: 'checkrail/v1',
      kind: 'Bundle',
      metadata: { name: bundle.slug, displayName: 'Four Eyes Bundle' },
      spec: { clientTargets: ['cursor'], mcpServers: [], skillPackRefs: [] },
    }
    const { bundleVersion } = await createBundleVersion(
      { organizationId: orgId, memberId: editorUser.memberId, userId: editorUser.userId },
      bundle.id,
      manifest,
    )
    // Security reviewer edits someone else's draft.
    await updateBundleDraft(
      { organizationId: orgId, memberId: securityUser.memberId, userId: securityUser.userId },
      bundleVersion.id,
      { ...manifest, metadata: { ...manifest.metadata, description: 'edited by reviewer' } },
    )
    // Original editor submits for review.
    const { reviewRequest } = await submitBundleForReview(
      { organizationId: orgId, memberId: editorUser.memberId, userId: editorUser.userId },
      bundleVersion.id,
    )
    // Security reviewer who edited the draft MUST be blocked (403) when another reviewer exists.
    const selfEditApprove = await app.request(`/v1/review-requests/${reviewRequest.id}/approve`, {
      method: 'POST',
      headers: { cookie: securityUser.cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'looks fine' }),
    })
    assert.equal(selfEditApprove.status, 403)

    // Independent reviewer (reviewer2) CAN approve.
    const peerApprove = await app.request(`/v1/review-requests/${reviewRequest.id}/approve`, {
      method: 'POST',
      headers: { cookie: reviewer2.cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'reviewed independently' }),
    })
    assert.equal(peerApprove.status, 200)

    // SkillPack created by securityUser, submitted by editorUser -> securityUser blocked from approving.
    const { skillPackVersion } = await createSkillPackVersionFromFiles(
      { organizationId: orgId, memberId: securityUser.memberId, userId: securityUser.userId },
      {
        slug: `sp-${run}`,
        files: [{ path: 'SKILL.md', content: '---\nname: demo-skill\ndescription: demo\n---\nHello\n' }],
        source: 'ai_authored',
      },
    )
    assert.equal(skillPackVersion.createdByMemberId, securityUser.memberId)
    const { reviewRequest: spReview } = await submitSkillPackForReview(
      { organizationId: orgId, memberId: editorUser.memberId, userId: editorUser.userId },
      skillPackVersion.id,
    )
    const spSelfApprove = await app.request(`/v1/review-requests/${spReview.id}/approve`, {
      method: 'POST',
      headers: { cookie: securityUser.cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'self' }),
    })
    assert.equal(spSelfApprove.status, 403)

    // Connector created by editorUser via REST, edited by securityUser via PATCH, submitted by editorUser
    // -> McpServer.contributorMemberIds persists both and blocks securityUser even without AuditLog fallback.
    const connSlug = `conn-${run}`
    const createConn = await app.request('/v1/connectors', {
      method: 'POST',
      headers: { cookie: editorUser.cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: connSlug,
        name: 'Test Connector',
        url: 'https://mcp.example.com/sse',
        transport: 'http',
      }),
    })
    assert.equal(createConn.status, 201)
    const createdConn = await db.mcpServer.findUniqueOrThrow({
      where: { organizationId_slug: { organizationId: orgId, slug: connSlug } },
    })
    assert.deepEqual(createdConn.contributorMemberIds, [editorUser.memberId])

    const patchConn = await app.request(`/v1/connectors/${createdConn.id}`, {
      method: 'PATCH',
      headers: { cookie: securityUser.cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Edited By Reviewer' }),
    })
    assert.equal(patchConn.status, 200)
    const patchedConn = await db.mcpServer.findUniqueOrThrow({ where: { id: createdConn.id } })
    assert.deepEqual(
      [...patchedConn.contributorMemberIds].sort(),
      [editorUser.memberId, securityUser.memberId].sort(),
    )

    // Remove AuditLog rows for this connector to prove four-eyes relies on McpServer.contributorMemberIds directly.
    await db.auditLog.deleteMany({ where: { organizationId: orgId, targetType: 'mcp_server', targetId: connSlug } })

    await db.mcpServer.update({ where: { id: createdConn.id }, data: { status: 'in_review' } })
    const connReview = await db.reviewRequest.create({
      data: {
        organizationId: orgId,
        artifactType: 'connector',
        mcpServerId: createdConn.id,
        submittedByMemberId: editorUser.memberId,
      },
    })
    const connSelfEditApprove = await app.request(`/v1/review-requests/${connReview.id}/approve`, {
      method: 'POST',
      headers: { cookie: securityUser.cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'self edited' }),
    })
    assert.equal(connSelfEditApprove.status, 403)
  })

  it('enforces RBAC on bundle-versions and audit-logs, blocks non-owner admin from deactivating an owner, and validates https privacyPolicyUrl', async () => {
    const bundle = await db.bundle.create({
      data: {
        organizationId: orgId,
        slug: `rbac-${run}`,
        displayName: 'RBAC Bundle',
        createdByMemberId: editorUser.memberId,
      },
    })
    const bv = await db.bundleVersion.create({
      data: {
        organizationId: orgId,
        bundleId: bundle.id,
        version: 1,
        manifest: { apiVersion: 'checkrail/v1', kind: 'Bundle', metadata: { name: bundle.slug }, spec: {} },
        createdByMemberId: editorUser.memberId,
      },
    })

    // Plain member blocked from GET /v1/bundle-versions/:id and GET /v1/audit-logs.
    assert.equal(
      (await app.request(`/v1/bundle-versions/${bv.id}`, { headers: { cookie: plainMember.cookie } })).status,
      403,
    )
    assert.equal(
      (
        await app.request(`/v1/audit-logs?targetType=bundle_version&targetId=${bv.id}`, {
          headers: { cookie: plainMember.cookie },
        })
      ).status,
      403,
    )
    // Editor and security allowed.
    assert.equal(
      (await app.request(`/v1/bundle-versions/${bv.id}`, { headers: { cookie: editorUser.cookie } })).status,
      200,
    )
    assert.equal(
      (
        await app.request(`/v1/audit-logs?targetType=bundle_version&targetId=${bv.id}`, {
          headers: { cookie: reviewer2.cookie },
        })
      ).status,
      200,
    )

    // Non-owner admin cannot deactivate an owner (even when 2 owners exist).
    const adminDeactivateOwner = await app.request(`/v1/members/${secondOwner.memberId}/active`, {
      method: 'PATCH',
      headers: { cookie: adminUser.cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ active: false }),
    })
    assert.equal(adminDeactivateOwner.status, 403)

    // privacyPolicyUrl rejects javascript:, file:, and http:; accepts https:.
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'http://example.com/privacy']) {
      const res = await app.request('/v1/organization-settings', {
        method: 'PATCH',
        headers: { cookie: owner.cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ privacyPolicyUrl: bad }),
      })
      assert.equal(res.status, 400, bad)
    }
    const okPrivacy = await app.request('/v1/organization-settings', {
      method: 'PATCH',
      headers: { cookie: owner.cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ privacyPolicyUrl: 'https://example.com/privacy' }),
    })
    assert.equal(okPrivacy.status, 200)
  })
})
