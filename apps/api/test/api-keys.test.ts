import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

process.env.NODE_ENV = 'test'
process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'

const { prisma, prismaBase } = await import('../src/db.js')
const { auth } = await import('../src/auth.js')
const { env } = await import('../src/env.js')
const { apiKeys } = await import('../src/routes/api-keys.js')
const { authenticateAgent } = await import('../src/routes/checkrail-mcp.js')
const { visibleTools } = await import('../src/mcp/server.js')

// ADR-0025: Member API keys for the Org endpoint, off until an admin turns them on.
describe('Member API keys (HTTP + Postgres)', () => {
  const run = Date.now()
  const organizationId = `org-apikey-${run}`
  const memberId = `m-apikey-${run}`
  let cookie = ''
  let userId = ''

  const call = (method: string, path: string, body?: unknown) =>
    apiKeys.request(path, {
      method,
      headers: { cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const create = (body: unknown) => call('POST', '/v1/me/api-keys', body)

  before(async () => {
    const signUp = await auth.api.signUpEmail({
      body: { email: `owner-${run}@apikey.test`, password: 'Sup3rSecret!Pass', name: 'Owner' },
      asResponse: true,
    })
    cookie = signUp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    userId = ((await signUp.json()) as { user: { id: string } }).user.id
    await prismaBase.organization.create({ data: { id: organizationId, name: 'ApiKey', slug: `apikey-${run}`, createdAt: new Date() } })
    await prisma.member.create({ data: { id: memberId, organizationId, userId, role: 'owner', createdAt: new Date() } })
  })

  after(async () => {
    const where = { organizationId }
    await prisma.memberApiKey.deleteMany({ where })
    await prisma.auditLog.deleteMany({ where })
    await prisma.organizationSettings.deleteMany({ where })
    await prismaBase.organization.delete({ where: { id: organizationId } })
    await prisma.user.deleteMany({ where: { id: userId } })
  })

  it('refuses keys until an admin turns them on', async () => {
    const res = await create({ name: 'Raycast', expiresInDays: 30 })
    assert.equal(res.status, 403)
    assert.equal(((await res.json()) as { error: string }).error, 'api_keys_disabled')
  })

  let key = ''
  it('creates a key within the org cap, returns it once, and stores only its hash', async () => {
    assert.equal((await call('PATCH', '/v1/api-keys/settings', { enabled: true })).status, 200)
    assert.equal((await create({ name: 'Raycast', expiresInDays: 91 })).status, 400, 'past the default 90-day cap')
    assert.equal((await create({ name: 'Raycast', expiresInDays: null })).status, 400, 'never expires needs no cap')

    const res = await create({ name: 'Raycast', expiresInDays: 30 })
    assert.equal(res.status, 201, await res.clone().text())
    const body = (await res.json()) as { key: string; apiKey: { id: string; prefix: string } }
    key = body.key
    assert.match(key, /^smk_/)
    assert.equal(body.apiKey.prefix, key.slice(0, 12))

    const list = (await (await call('GET', '/v1/me/api-keys')).json()) as { keys: Record<string, unknown>[] }
    assert.equal(list.keys.length, 1)
    const [listed] = ((await (await call('GET', '/v1/api-keys')).json()) as { keys: Record<string, unknown>[] }).keys
    assert.deepEqual([listed!.memberId, listed!.memberName, listed!.memberEmail, listed!.lastUsedAt], [memberId, 'Owner', `owner-${run}@apikey.test`, null])
    assert.ok(!JSON.stringify(list).includes(key), 'the value is never listed')
    const audit = await prisma.auditLog.findMany({ where: { organizationId } })
    assert.ok(!JSON.stringify(audit).includes(key), 'or audited')
  })

  it('"never expires" is allowed only once the org removes the cap', async () => {
    assert.equal((await call('PATCH', '/v1/api-keys/settings', { maxDays: null })).status, 200)
    const res = await create({ name: 'Script', expiresInDays: null })
    assert.equal(res.status, 201)
    assert.equal(((await res.json()) as { apiKey: { expiresAt: null } }).apiKey.expiresAt, null)
  })

  it('a key reaches the CheckRail admin tools on /v1/mcp, capped by the live role', async () => {
    const principal = await authenticateAgent(`Bearer ${key}`)
    assert.equal(principal?.memberId, memberId)
    assert.ok(principal.apiKeyId)
    assert.ok(visibleTools(principal).some((t) => t.name === 'create_bundle_draft'))
    assert.equal(await authenticateAgent('Bearer smk_not-a-real-key'), null)
  })

  it('a revoked key stops at once, and turning keys off revokes every key', async () => {
    const [first] = (await (await call('GET', '/v1/api-keys')).json() as { keys: { id: string; name: string }[] }).keys.filter((k) => k.name === 'Raycast')
    assert.equal((await call('DELETE', `/v1/me/api-keys/${first!.id}`)).status, 200)
    assert.equal(await authenticateAgent(`Bearer ${key}`), null)
    assert.equal((await call('DELETE', `/v1/me/api-keys/${first!.id}`)).status, 404)

    const off = (await (await call('PATCH', '/v1/api-keys/settings', { enabled: false })).json()) as { revokedKeys: number }
    assert.equal(off.revokedKeys, 1)
    assert.equal(await prisma.memberApiKey.count({ where: { organizationId, revokedAt: null } }), 0)
  })
})
