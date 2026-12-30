import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'
process.env.CHECKRAIL_CREDENTIAL_KEK ??= randomBytes(32).toString('base64')
// The fake provider below listens on 127.0.0.1.
process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = '1'

const { prisma, prismaBase } = await import('../src/db.js')
const { auth } = await import('../src/auth.js')
const { env } = await import('../src/env.js')
const { linkedAccounts } = await import('../src/routes/linked-accounts.js')
const { revocationEndsOthers } = await import('../src/lib/linked-accounts.js')

/**
 * A provider per path prefix, advertising the token endpoint auth methods given:
 * `ph` like PostHog (no client_secret_basic), `jwt` with only private_key_jwt,
 * `cimd` like ElevenLabs (CIMD, no registration endpoint), `both` CIMD and DCR (Vercel, Canva),
 * `cjwt` CIMD only with private_key_jwt.
 */
const advertised: Record<string, string[]> = {
  ph: ['none', 'client_secret_post', 'private_key_jwt'],
  jwt: ['private_key_jwt'],
  cimd: ['none', 'client_secret_post', 'private_key_jwt'],
  both: ['client_secret_basic', 'none'],
  cjwt: ['private_key_jwt'],
}
const cimdPrefixes = ['cimd', 'both', 'cjwt']
const registrations: { prefix: string; method: string }[] = []
let provider: Server
let origin = ''

function startProvider(): Promise<void> {
  provider = createServer((req, res) => {
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    const url = new URL(req.url ?? '/', origin)
    const prm = url.pathname.match(/^\/\.well-known\/oauth-protected-resource\/(\w+)\/mcp$/)
    if (prm) return json(200, { resource: `${origin}/${prm[1]}/mcp`, authorization_servers: [`${origin}/${prm[1]}`] })
    const asm = url.pathname.match(/^\/\.well-known\/oauth-authorization-server\/(\w+)$/)
    if (asm) {
      const issuer = `${origin}/${asm[1]}`
      return json(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        ...(asm[1] === 'cimd' || asm[1] === 'cjwt' ? {} : { registration_endpoint: `${issuer}/register` }),
        ...(cimdPrefixes.includes(asm[1]) ? { client_id_metadata_document_supported: true } : {}),
        token_endpoint_auth_methods_supported: advertised[asm[1]],
      })
    }
    const reg = url.pathname.match(/^\/(\w+)\/register$/)
    if (reg && req.method === 'POST') {
      let raw = ''
      req.on('data', (chunk) => (raw += chunk))
      req.on('end', () => {
        const method = JSON.parse(raw).token_endpoint_auth_method as string
        registrations.push({ prefix: reg[1], method })
        if (!advertised[reg[1]].includes(method)) return json(400, { error: 'invalid_client_metadata' })
        json(201, { client_id: `dcr-${reg[1]}`, client_secret: 'dcr-secret', token_endpoint_auth_method: method })
      })
      return
    }
    json(404, {})
  })
  return new Promise((resolve) =>
    provider.listen(0, '127.0.0.1', () => {
      origin = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`
      resolve()
    }),
  )
}

describe('upstream OAuth app routes store the token endpoint auth method (HTTP + Postgres)', () => {
  const run = Date.now()
  const organizationId = `org-upapp-${run}`
  let cookie = ''
  let userId = ''

  const call = (method: string, path: string, body?: unknown) =>
    linkedAccounts.request(path, {
      method,
      headers: { cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const stored = (mcpServerId: string) =>
    prisma.upstreamOAuthApp.findUnique({
      where: { organizationId_mcpServerId: { organizationId, mcpServerId } },
      select: { clientId: true, source: true, tokenEndpointAuthMethod: true },
    })

  before(async () => {
    await startProvider()
    const signUp = await auth.api.signUpEmail({
      body: { email: `admin-${run}@upapp.test`, password: 'Sup3rSecret!Pass', name: 'Admin' },
      asResponse: true,
    })
    cookie = signUp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    userId = ((await signUp.json()) as { user: { id: string } }).user.id
    await prismaBase.organization.create({ data: { id: organizationId, name: 'UpApp', slug: `upapp-${run}`, createdAt: new Date() } })
    await prisma.member.create({ data: { id: `m-${run}`, organizationId, userId, role: 'owner', createdAt: new Date() } })
    for (const [slug, prefix] of [['posthog', 'ph'], ['jwtonly', 'jwt'], ['elevenlabs', 'cimd'], ['vercel', 'both'], ['cimdjwt', 'cjwt']]) {
      await prisma.mcpServer.create({
        data: { organizationId, slug, name: slug, url: `${origin}/${prefix}/mcp`, transport: 'http', authType: 'oauth', status: 'enabled' },
      })
    }
  })

  after(async () => {
    // First: the cleanup below throws if setup failed, and a listening server keeps this file's process alive forever.
    provider.close()
    const where = { organizationId }
    await prisma.upstreamOAuthApp.deleteMany({ where })
    await prisma.mcpServer.deleteMany({ where })
    await prisma.auditLog.deleteMany({ where })
    await prismaBase.organization.delete({ where: { id: organizationId } })
    await prisma.user.deleteMany({ where: { id: userId } })
  })

  it('Google is told to revoke only when the last link in its Cloud project goes, or the Member leaves', async () => {
    const google = 'https://oauth2.googleapis.com/revoke'
    const link = async (mcpServerId: string, clientId: string, revocationEndpoint: string) => {
      const app = await prisma.upstreamOAuthApp.create({
        data: { organizationId, mcpServerId, clientId, issuer: 'https://accounts.google.com', authorizationEndpoint: 'https://a.example/a', tokenEndpoint: 'https://a.example/t', revocationEndpoint, scopes: [], source: 'admin' },
      })
      return prisma.linkedAccount.create({
        data: { organizationId, memberId: `m-${run}`, appId: app.id, accessTokenCiphertext: new Uint8Array([1]) },
        include: { app: true },
      })
    }
    const gmail = await link('gmail', '111-a.apps.googleusercontent.com', google)
    const calendar = await link('calendar', '111-b.apps.googleusercontent.com', google)
    const otherProject = await link('drive', '1112-c.apps.googleusercontent.com', google)
    const slack = await link('slack', '111-x', 'https://slack.com/revoke')
    try {
      assert.equal(await revocationEndsOthers(gmail, 'member_unlink'), true, 'Calendar is in the same project')
      assert.equal(await revocationEndsOthers(gmail, 'member_deactivated'), false, 'a leaver loses everything')
      assert.equal(await revocationEndsOthers(otherProject, 'member_unlink'), false)
      assert.equal(await revocationEndsOthers(otherProject, 'relinked'), true, 'it would kill the tokens just issued')
      assert.equal(await revocationEndsOthers(slack, 'relinked'), false, 'other providers revoke one token')
      await prisma.linkedAccount.delete({ where: { id: calendar.id } })
      assert.equal(await revocationEndsOthers(gmail, 'member_unlink'), false, 'the last one is revoked')
    } finally {
      await prisma.linkedAccount.deleteMany({ where: { organizationId } })
      await prisma.upstreamOAuthApp.deleteMany({ where: { organizationId } })
    }
  })

  it('DCR asks for client_secret_post where basic is not advertised, and stores it', async () => {
    const res = await call('POST', '/v1/upstream-oauth-apps/posthog/register')
    assert.equal(res.status, 200, await res.clone().text())
    assert.deepEqual(registrations.at(-1), { prefix: 'ph', method: 'client_secret_post' })
    assert.deepEqual(await stored('posthog'), { clientId: 'dcr-ph', source: 'dcr', tokenEndpointAuthMethod: 'client_secret_post' })
  })

  it('DCR refuses a provider that accepts none of basic, post or none, without registering', async () => {
    const before = registrations.length
    const res = await call('POST', '/v1/upstream-oauth-apps/jwtonly/register')
    assert.equal(res.status, 422)
    assert.equal(((await res.json()) as { error: string }).error, 'dcr_unsupported')
    assert.equal(registrations.length, before, 'no registration attempted')
    assert.equal(await stored('jwtonly'), null)
  })

  it('an admin-entered app takes the discovered method; hand-typed endpoints default to basic', async () => {
    let res = await call('PUT', '/v1/upstream-oauth-apps/posthog', { clientId: 'admin-cid', clientSecret: 'admin-secret' })
    assert.equal(res.status, 200, await res.clone().text())
    assert.deepEqual(await stored('posthog'), { clientId: 'admin-cid', source: 'admin', tokenEndpointAuthMethod: 'client_secret_post' })

    res = await call('PUT', '/v1/upstream-oauth-apps/posthog', {
      clientId: 'admin-cid',
      authorizationEndpoint: 'https://auth.example.com/authorize',
      tokenEndpoint: 'https://auth.example.com/token',
    })
    assert.equal(res.status, 200, await res.clone().text())
    assert.equal((await stored('posthog'))?.tokenEndpointAuthMethod, 'client_secret_basic')
  })

  it('CIMD: serves the client metadata document, public, with the link callback as its only redirect', async () => {
    const res = await linkedAccounts.request('/v1/linked-accounts/client-metadata.json')
    assert.equal(res.status, 200)
    const doc = (await res.json()) as Record<string, unknown>
    assert.equal(doc.client_id, `${env.betterAuthUrl}/v1/linked-accounts/client-metadata.json`)
    assert.deepEqual(doc.redirect_uris, [`${env.betterAuthUrl}/v1/linked-accounts/callback`])
    assert.equal(doc.token_endpoint_auth_method, 'none')
  })

  it('CIMD: preferred over DCR when advertised; the client_id is the document URL, with no secret', async () => {
    const original = env.betterAuthUrl
    env.betterAuthUrl = 'https://api.checkrail.test'
    try {
      const before = registrations.length
      for (const slug of ['elevenlabs', 'vercel']) {
        const res = await call('POST', `/v1/upstream-oauth-apps/${slug}/register`)
        assert.equal(res.status, 200, await res.clone().text())
        assert.equal(((await res.json()) as { source: string }).source, 'cimd')
        assert.deepEqual(await stored(slug), {
          clientId: 'https://api.checkrail.test/v1/linked-accounts/client-metadata.json',
          source: 'cimd',
          tokenEndpointAuthMethod: 'none',
        })
        const row = await prisma.upstreamOAuthApp.findUnique({ where: { organizationId_mcpServerId: { organizationId, mcpServerId: slug } } })
        assert.equal(row?.clientSecretCiphertext, null)
      }
      const res = await call('POST', '/v1/upstream-oauth-apps/cimdjwt/register')
      assert.equal(res.status, 422)
      const body = (await res.json()) as { error: string; detail: string }
      assert.equal(body.error, 'dcr_unsupported')
      assert.match(body.detail, /private_key_jwt client authentication/, 'blames the auth method, not the API URL')
      assert.equal(await stored('cimdjwt'), null)
      assert.equal(registrations.length, before, 'no DCR when CIMD is on offer')
    } finally {
      env.betterAuthUrl = original
    }
  })

  it('CIMD needs a public https API: on http or loopback it falls back to DCR, or says why when there is none', async () => {
    const original = env.betterAuthUrl
    try {
      for (const url of ['http://localhost:3001', 'https://localhost:3001', 'https://127.0.0.1', 'https://[::1]:3001', 'https://api.localhost']) {
        env.betterAuthUrl = url
        await prisma.upstreamOAuthApp.deleteMany({ where: { organizationId, mcpServerId: { in: ['elevenlabs', 'vercel'] } } })
        let res = await call('POST', '/v1/upstream-oauth-apps/vercel/register')
        assert.equal(res.status, 200, await res.clone().text())
        assert.deepEqual(registrations.at(-1), { prefix: 'both', method: 'client_secret_basic' }, url)
        res = await call('POST', '/v1/upstream-oauth-apps/elevenlabs/register')
        assert.equal(res.status, 422, url)
        const body = (await res.json()) as { error: string; detail: string }
        assert.equal(body.error, 'dcr_unsupported')
        assert.match(body.detail, /public https URL/)
      }
    } finally {
      env.betterAuthUrl = original
    }
  })
})
