import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

process.env.NODE_ENV = 'test'
process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { prisma } = await import('../src/db.js')
const { env } = await import('../src/env.js')
const { issueMcpAccessToken } = await import('../src/lib/mcp-oauth.js')
const { setMcpSigningKeyForTests } = await import('../src/lib/mcp-signing.js')
const { authenticateAgent } = await import('../src/routes/checkrail-mcp.js')
const { visibleTools } = await import('../src/mcp/server.js')

// ADR-0023: /v1/mcp accepts the Org endpoint's own token, forwarded by the gateway, capped by the live role.
const run = Date.now()
const organizationId = `org-sorg-${run}`
const slug = `sorg-${run}`
const other = { id: `org-sorg2-${run}`, slug: `sorg2-${run}` }
const clientId = `mcp_sorg_${run}`
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const aggregated = `${env.gatewayUrl}/org/${slug}/mcp`
const people = {
  owner: { memberId: `m-own-${run}`, userId: `u-own-${run}`, role: 'owner' },
  plain: { memberId: `m-pln-${run}`, userId: `u-pln-${run}`, role: 'member' },
}

async function grant(memberId: string, resource: string, kind: 'gateway' | 'control_plane' = 'gateway') {
  const row = await prisma.mcpClientGrant.create({
    data: { organizationId, memberId, oauthClientId: clientId, kind, resource, scope: 'mcp', expiresAt: new Date(Date.now() + 3600_000) },
  })
  const token = await issueMcpAccessToken(
    { issuer: env.mcpOauthIssuer, privateKey, kid: 'test-key', ttlSeconds: 300 },
    { subject: memberId, organizationId, deviceId: null, clientTarget: null, clientId, grantId: row.id, resource, scope: 'mcp' },
  )
  return { row, auth: `Bearer ${token}` }
}

before(async () => {
  setMcpSigningKeyForTests(privateKey)
  await prisma.organization.create({ data: { id: organizationId, name: 'Sorg', slug, createdAt: new Date() } })
  await prisma.organization.create({ data: { id: other.id, name: 'Other', slug: other.slug, createdAt: new Date() } })
  await prisma.mcpOAuthClient.create({ data: { clientId, redirectUris: ['https://claude.ai/api/mcp/auth_callback'] } })
  for (const p of Object.values(people)) {
    await prisma.user.create({ data: { id: p.userId, name: p.role, email: `${p.userId}@sorg.test` } })
    await prisma.member.create({ data: { id: p.memberId, organizationId, userId: p.userId, role: p.role, createdAt: new Date() } })
  }
})

after(async () => {
  await prisma.mcpClientGrant.deleteMany({ where: { organizationId } })
  await prisma.mcpOAuthClient.deleteMany({ where: { clientId } })
  await prisma.productRoleAssignment.deleteMany({ where: { organizationId } })
  await prisma.member.deleteMany({ where: { organizationId } })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((p) => p.userId) } } })
  await prisma.organization.deleteMany({ where: { id: { in: [organizationId, other.id] } } })
  setMcpSigningKeyForTests(null)
  await prisma.$disconnect()
})

describe('Org endpoint tokens on /v1/mcp (ADR-0023)', () => {
  let ownerAuth = ''
  it('an owner gets every CheckRail tool with no extra scope; a plain member gets none until promoted', async () => {
    ownerAuth = (await grant(people.owner.memberId, aggregated)).auth
    const owner = await authenticateAgent(ownerAuth)
    assert.ok(owner?.viaOrgEndpoint)
    assert.equal(visibleTools(owner!).length, visibleTools({ productRoles: ['admin'], scopes: owner!.scopes }).length)
    assert.ok(visibleTools(owner!).some((t) => t.name === 'create_bundle_draft'))

    const plain = (await grant(people.plain.memberId, `${aggregated}/checkrail`)).auth
    assert.deepEqual(visibleTools((await authenticateAgent(plain))!), [])
    await prisma.productRoleAssignment.create({ data: { organizationId, memberId: people.plain.memberId, role: 'editor' } })
    assert.ok(visibleTools((await authenticateAgent(plain))!).some((t) => t.name === 'create_bundle_draft'), 'the same token, no reconnect')
  })

  it('refuses a revoked grant, an inactive member, a control_plane grant on a gateway audience, and another org', async () => {
    const { row, auth } = await grant(people.owner.memberId, `${aggregated}/checkrail`)
    await prisma.mcpClientGrant.update({ where: { id: row.id }, data: { revokedAt: new Date() } })
    assert.equal(await authenticateAgent(auth), null)

    const mixed = await grant(people.plain.memberId, aggregated, 'control_plane')
    assert.equal(await authenticateAgent(mixed.auth), null)

    // A grant in this org whose audience names another org's endpoint.
    const foreign = await grant(people.owner.memberId, `${env.gatewayUrl}/org/${other.slug}/mcp`)
    assert.equal(await authenticateAgent(foreign.auth), null)

    await prisma.member.update({ where: { id: people.owner.memberId }, data: { active: false } })
    assert.equal(await authenticateAgent(ownerAuth), null)
  })
})
