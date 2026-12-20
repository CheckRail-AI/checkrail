import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import type { Prisma } from '../src/generated/client.js'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { prisma } = await import('../src/db.js')
const { backfillConnectors } = await import('../src/lib/connectors.js')
const { revokeUnassignedLinkedAccounts } = await import('../src/lib/linked-accounts.js')
const { loadMemberServers } = await import('../src/sync/member-sync.js')

const run = Date.now()
const organizationId = `org-conn-${run}`
const teamId = `team-${run}`
const ids = { alice: `m-alice-${run}`, bob: `m-bob-${run}` }

const manifest = (servers: unknown[]) =>
  ({
    apiVersion: 'checkrail/v1',
    kind: 'Bundle',
    metadata: { name: 'b' },
    spec: { clientTargets: ['cursor'], mcpServers: servers },
  }) as Prisma.InputJsonValue

async function publishAndAssign(slug: string, servers: unknown[], target: { targetType: 'team' | 'all_members'; targetId?: string }) {
  const bundle = await prisma.bundle.create({ data: { organizationId, slug, displayName: slug, createdByMemberId: ids.alice } })
  const version = await prisma.bundleVersion.create({
    data: { organizationId, bundleId: bundle.id, version: 1, manifest: manifest(servers), status: 'published', createdByMemberId: ids.alice },
  })
  await prisma.syncAssignment.create({ data: { organizationId, bundleVersionId: version.id, targetType: target.targetType, targetId: target.targetId ?? null } })
}

/** What a Member reaches, as comparable text: slug and where it goes. */
async function reach(memberId: string) {
  return ((await loadMemberServers(organizationId, memberId)) ?? []).map((s) => `${s.id} ${s.transport} ${s.url ?? s.command}`).sort()
}

before(async () => {
  await prisma.organization.create({ data: { id: organizationId, name: 'Conn', slug: `conn-${run}`, createdAt: new Date() } })
  for (const [name, id] of Object.entries(ids)) {
    const userId = `u-${id}`
    await prisma.user.create({ data: { id: userId, name, email: `${id}@conn.test` } })
    await prisma.member.create({ data: { id, organizationId, userId, createdAt: new Date() } })
  }
  await prisma.team.create({ data: { id: teamId, name: 'Platform', organizationId, createdAt: new Date() } })
  await prisma.teamMember.create({ data: { id: randomUUID(), teamId, userId: `u-${ids.alice}`, createdAt: new Date() } })
  await publishAndAssign(
    'platform',
    [
      { id: 'github', transport: 'http', url: 'https://api.githubcopilot.com/mcp/', auth: { type: 'oauth', scopes: ['repo'] } },
      { id: 'fs', transport: 'stdio', command: 'npx' },
      { id: 'vault', transport: 'http', url: 'https://vault.example/mcp', auth: { type: 'static_headers', headers: { authorization: '${KEYCHAIN:vault}' } } },
      { id: 'direct', transport: 'http', url: 'https://direct.example/mcp', proxy: false },
    ],
    { targetType: 'team', targetId: teamId },
  )
  await publishAndAssign('everyone', [{ id: 'jira', transport: 'sse', url: 'https://jira.example/sse' }], { targetType: 'all_members' })
})

after(async () => {
  const where = { organizationId }
  await prisma.linkedAccount.deleteMany({ where })
  await prisma.upstreamOAuthApp.deleteMany({ where })
  await prisma.mcpServerAccess.deleteMany({ where })
  await prisma.mcpServer.deleteMany({ where })
  await prisma.syncAssignment.deleteMany({ where })
  await prisma.bundleVersion.deleteMany({ where })
  await prisma.bundle.deleteMany({ where })
  await prisma.auditLog.deleteMany({ where })
  await prisma.teamMember.deleteMany({ where: { teamId } })
  await prisma.team.deleteMany({ where })
  await prisma.member.deleteMany({ where })
  await prisma.user.deleteMany({ where: { id: { in: Object.values(ids).map((id) => `u-${id}`) } } })
  await prisma.organization.delete({ where: { id: organizationId } })
  await prisma.$disconnect()
})

describe('connectors (ADR-0022)', () => {
  it('backfill turns remote servers into connectors with mirrored grants, and no Member gains or loses a server', async () => {
    const beforeAlice = await reach(ids.alice)
    const beforeBob = await reach(ids.bob)
    const { created } = await backfillConnectors(organizationId)
    assert.deepEqual(created.sort(), ['github', 'jira'], 'stdio, keychain and proxy:false servers stay laptop-only')
    const rows = await prisma.mcpServer.findMany({ where: { organizationId }, include: { access: true }, orderBy: { slug: 'asc' } })
    assert.deepEqual(
      rows.map((r) => [r.slug, r.status, r.createdByActorType, r.authType, r.scopes, r.access.map((a) => `${a.targetType}:${a.targetId}`)]),
      [
        ['github', 'enabled', 'system', 'oauth', ['repo'], [`team:${teamId}`]],
        ['jira', 'enabled', 'system', 'none', [], ['all_members:']],
      ],
    )
    assert.deepEqual(await reach(ids.alice), beforeAlice)
    assert.deepEqual(await reach(ids.bob), beforeBob)
    assert.deepEqual((await backfillConnectors(organizationId)).created, [], 'a second run adds nothing')
  })

  it('a direct grant reaches its Members; removing it revokes their linked account', async () => {
    const slack = await prisma.mcpServer.create({
      data: { organizationId, slug: 'slack', name: 'Slack', url: 'https://slack.example/mcp', transport: 'http', authType: 'oauth', status: 'enabled' },
    })
    await prisma.mcpServerAccess.create({ data: { organizationId, mcpServerId: slack.id, targetType: 'team', targetId: teamId } })
    assert.ok((await reach(ids.alice)).includes('slack http https://slack.example/mcp'))
    assert.ok(!(await reach(ids.bob)).some((s) => s.startsWith('slack ')))

    const app = await prisma.upstreamOAuthApp.create({
      data: { organizationId, mcpServerId: 'slack', issuer: 'https://slack.example', authorizationEndpoint: 'https://slack.example/a', tokenEndpoint: 'https://slack.example/t', clientId: 'c' },
    })
    await prisma.linkedAccount.create({ data: { organizationId, memberId: ids.alice, appId: app.id } })
    assert.equal(await revokeUnassignedLinkedAccounts(organizationId), 0, 'still granted: nothing revoked')

    await prisma.mcpServerAccess.deleteMany({ where: { mcpServerId: slack.id } })
    assert.equal(await revokeUnassignedLinkedAccounts(organizationId), 1)
    assert.equal(await prisma.linkedAccount.count({ where: { organizationId } }), 0)
  })

  it('disabling a connector removes its slug everywhere, including a Bundle that still defines it inline', async () => {
    await prisma.mcpServer.update({ where: { organizationId_slug: { organizationId, slug: 'jira' } }, data: { status: 'disabled' } })
    assert.ok(!(await reach(ids.alice)).some((s) => s.startsWith('jira ')))
    assert.ok(!(await reach(ids.bob)).some((s) => s.startsWith('jira ')))
    // A connectorRef to it drops out of sync too.
    await publishAndAssign('refs', [{ connectorRef: 'jira' }, { connectorRef: 'github' }], { targetType: 'all_members' })
    const bob = await reach(ids.bob)
    assert.ok(bob.includes('github http https://api.githubcopilot.com/mcp/'), 'an enabled ref resolves to the connector')
    assert.ok(!bob.some((s) => s.startsWith('jira ')))
  })
})
