import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'

const { prisma } = await import('../src/db.js')
const { AuthoringError } = await import('../src/catalog/authoring.js')
const { auth } = await import('../src/auth.js')
const { env } = await import('../src/env.js')
const { connectors } = await import('../src/routes/connectors.js')
const { changeConnectorUrl, createConnectorDraft, deleteConnectorDraft, enableConnectorInline, reenableConnector, submitConnectorForReview } = await import(
  '../src/lib/connector-review.js'
)

const run = Date.now()
const organizationId = `org-crev-${run}`
const sec = { organizationId, memberId: `m-sec-${run}`, userId: `u-sec-${run}` }
const agentOfSec = { ...sec, agent: { clientId: 'mcp_claude', grantId: 'grant-1' } }
const draft = (slug: string, auth: { type: 'none' } | { type: 'oauth' } = { type: 'none' }) => ({
  slug,
  name: slug,
  url: `https://${slug}.example/mcp`,
  transport: 'http' as const,
  auth,
})
const code = (e: unknown) => (e instanceof AuthoringError ? e.code : String(e))

before(async () => {
  await prisma.organization.create({ data: { id: organizationId, name: 'Crev', slug: `crev-${run}`, createdAt: new Date() } })
  await prisma.user.create({ data: { id: sec.userId, name: 'Sam', email: `${sec.userId}@crev.test` } })
  await prisma.member.create({ data: { id: sec.memberId, organizationId, userId: sec.userId, createdAt: new Date() } })
})

after(async () => {
  const where = { organizationId }
  await prisma.reviewRequest.deleteMany({ where })
  await prisma.toolPolicyRule.deleteMany({ where })
  await prisma.bundleVersion.deleteMany({ where })
  await prisma.bundle.deleteMany({ where })
  await prisma.upstreamOAuthApp.deleteMany({ where })
  await prisma.mcpServer.deleteMany({ where })
  await prisma.auditLog.deleteMany({ where })
  await prisma.member.deleteMany({ where })
  await prisma.user.deleteMany({ where: { id: sec.userId } })
  await prisma.organization.delete({ where: { id: organizationId } })
  await prisma.$disconnect()
})

describe('connector review (ADR-0014 amendment)', () => {
  it('inline enable is a review decided at once, by the person who clicked, with the report frozen', async () => {
    await createConnectorDraft(sec, draft('jira'))
    const { reviewRequest } = await enableConnectorInline(sec, 'jira')
    assert.equal(reviewRequest.status, 'approved')
    assert.equal(reviewRequest.artifactType, 'connector')
    assert.equal(reviewRequest.decidedByMemberId, sec.memberId)
    assert.equal((reviewRequest.riskReport as { artifactType?: string }).artifactType, 'connector')
    const row = await prisma.mcpServer.findUniqueOrThrow({ where: { organizationId_slug: { organizationId, slug: 'jira' } } })
    assert.equal(row.status, 'enabled')
    assert.ok(row.enabledAt)
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { organizationId, action: 'review.approved', targetId: 'jira' } })
    assert.deepEqual(
      { inline: (audit.metadata as Record<string, unknown>).inline, selfApproved: (audit.metadata as Record<string, unknown>).selfApproved },
      { inline: true, selfApproved: true },
    )
    await assert.rejects(enableConnectorInline(sec, 'jira'), (e) => code(e) === 'invalid_state')
  })

  it('a connector an AI tool drafted always goes to the inbox, even for a security Member', async () => {
    const created = await createConnectorDraft(agentOfSec, draft('notion'))
    assert.equal(created.createdByActorType, 'agent')
    assert.equal(created.createdByOauthClientId, 'mcp_claude')
    await assert.rejects(enableConnectorInline(sec, 'notion'), (e) => code(e) === 'review_required')
    const { reviewRequest } = await submitConnectorForReview(agentOfSec, 'notion')
    assert.equal(reviewRequest.status, 'pending')
    assert.equal((await prisma.mcpServer.findUniqueOrThrow({ where: { id: created.id } })).status, 'in_review')
    await assert.rejects(enableConnectorInline(sec, 'notion'), (e) => code(e) === 'in_review', 'inline enable cannot skip the queue')
    const submitAudit = await prisma.auditLog.findFirstOrThrow({ where: { organizationId, action: 'review.submit', targetId: 'notion' } })
    assert.equal(submitAudit.actorType, 'agent')
    assert.equal((submitAudit.metadata as Record<string, unknown>).azp, 'mcp_claude')
  })

  it('an AI tool can never enable, whatever its Member holds', async () => {
    await createConnectorDraft(sec, draft('linear'))
    await assert.rejects(enableConnectorInline(agentOfSec, 'linear'), (e) => code(e) === 'forbidden')
  })

  it('sign-in setup comes first for oauth connectors, for submit and enable alike', async () => {
    await createConnectorDraft(sec, draft('github', { type: 'oauth' }))
    await assert.rejects(enableConnectorInline(sec, 'github'), (e) => code(e) === 'needs_sign_in_setup')
    await assert.rejects(submitConnectorForReview(sec, 'github'), (e) => code(e) === 'needs_sign_in_setup')
    await prisma.upstreamOAuthApp.create({
      data: { organizationId, mcpServerId: 'github', issuer: 'https://github.com', authorizationEndpoint: 'https://github.com/a', tokenEndpoint: 'https://github.com/t', clientId: 'c' },
    })
    const { reviewRequest } = await enableConnectorInline(sec, 'github')
    const report = reviewRequest.riskReport as { findings: { code: string }[] }
    assert.ok(report.findings.some((f) => f.code === 'connector.untested'), 'never tested: no catalog shown to the reviewer')
  })

  it('a disabled connector re-enables without review; a never-enabled one cannot use that path', async () => {
    await prisma.mcpServer.update({ where: { organizationId_slug: { organizationId, slug: 'jira' } }, data: { status: 'disabled' } })
    await assert.rejects(enableConnectorInline(sec, 'jira'), (e) => code(e) === 'invalid_state')
    await assert.rejects(reenableConnector(agentOfSec, 'jira'), (e) => code(e) === 'forbidden')
    const reviews = await prisma.reviewRequest.count({ where: { organizationId } })
    assert.equal((await reenableConnector(sec, 'jira')).status, 'enabled')
    assert.equal((await prisma.mcpServer.findUniqueOrThrow({ where: { organizationId_slug: { organizationId, slug: 'jira' } } })).status, 'enabled')
    assert.equal(await prisma.reviewRequest.count({ where: { organizationId } }), reviews, 'no new review')
    await assert.rejects(reenableConnector(sec, 'jira'), (e) => code(e) === 'invalid_state', 'already enabled')
    // A draft forced to disabled was never reviewed: it must not come on this way.
    await prisma.mcpServer.update({ where: { organizationId_slug: { organizationId, slug: 'linear' } }, data: { status: 'disabled' } })
    await assert.rejects(reenableConnector(sec, 'linear'), (e) => code(e) === 'invalid_state')
  })

  it('a reviewed connector changes URL by a new review; tokens never follow it to a new origin', async () => {
    const appWhere = { organizationId, mcpServerId: 'moved' }
    await createConnectorDraft(sec, draft('moved', { type: 'oauth' }))
    const app = await prisma.upstreamOAuthApp.create({
      data: {
        ...appWhere,
        issuer: 'https://m.example',
        authorizationEndpoint: 'https://m.example/a',
        tokenEndpoint: 'https://m.example/t',
        clientId: 'c',
        lockdownConfirmed: ['done'],
        accessTokenCiphertext: Buffer.from('cached'),
      },
    })
    await assert.rejects(changeConnectorUrl(sec, 'moved', 'https://other.example/mcp'), (e) => code(e) === 'invalid_state', 'a draft is edited, not moved')
    await enableConnectorInline(sec, 'moved')
    await assert.rejects(changeConnectorUrl(agentOfSec, 'moved', 'https://other.example/mcp'), (e) => code(e) === 'forbidden')
    await assert.rejects(changeConnectorUrl(sec, 'moved', 'https://moved.example/mcp'), (e) => code(e) === 'unchanged')

    // Same origin: linked accounts stay, the cached org token does not.
    await prisma.linkedAccount.create({ data: { organizationId, memberId: sec.memberId, appId: app.id } })
    assert.equal((await changeConnectorUrl(sec, 'moved', 'https://moved.example/v2/mcp')).linkedAccountsRevoked, 0)
    assert.equal(await prisma.linkedAccount.count({ where: { appId: app.id } }), 1)
    const kept = await prisma.upstreamOAuthApp.findUniqueOrThrow({ where: { id: app.id } })
    assert.equal(kept.accessTokenCiphertext, null)
    assert.deepEqual(kept.lockdownConfirmed, ['done'])

    // New origin: revoked, lock-down ticks cleared, recorded as a decided review of the new host.
    const moved = await changeConnectorUrl(sec, 'moved', 'https://other.example/mcp')
    assert.equal(moved.linkedAccountsRevoked, 1)
    assert.equal(await prisma.linkedAccount.count({ where: { appId: app.id } }), 0)
    assert.deepEqual((await prisma.upstreamOAuthApp.findUniqueOrThrow({ where: { id: app.id } })).lockdownConfirmed, [])
    const row = await prisma.mcpServer.findFirstOrThrow({ where: { organizationId, slug: 'moved' } })
    assert.equal(row.url, 'https://other.example/mcp')
    assert.equal(row.status, 'enabled')
    assert.equal(moved.reviewRequest.status, 'approved')
    assert.equal(moved.reviewRequest.decidedByMemberId, sec.memberId)
    const findings = (moved.reviewRequest.riskReport as { findings: { code: string; title: string }[] }).findings
    assert.ok(findings.some((f) => f.code === 'connector.host' && f.title.includes('other.example')))
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { organizationId, action: 'connector.url_change', targetId: 'moved' }, orderBy: { createdAt: 'desc' } })
    assert.equal((audit.metadata as Record<string, unknown>).to, 'https://other.example/mcp')

    // A self-registered app belongs to the old server's provider: it goes too. A disabled connector stays disabled.
    await prisma.upstreamOAuthApp.update({ where: { id: app.id }, data: { source: 'dcr' } })
    await prisma.mcpServer.update({ where: { id: row.id }, data: { status: 'disabled' } })
    assert.equal((await changeConnectorUrl(sec, 'moved', 'https://third.example/mcp')).oauthAppRemoved, true)
    assert.equal(await prisma.upstreamOAuthApp.count({ where: appWhere }), 0)
    assert.equal((await prisma.mcpServer.findUniqueOrThrow({ where: { id: row.id } })).status, 'disabled')
    // So does a CIMD one: its endpoints are the old provider's.
    await prisma.upstreamOAuthApp.create({
      data: { ...appWhere, source: 'cimd', issuer: 'https://third.example', authorizationEndpoint: 'https://third.example/a', tokenEndpoint: 'https://third.example/t', clientId: 'https://api.example/cimd.json', tokenEndpointAuthMethod: 'none' },
    })
    assert.equal((await changeConnectorUrl(sec, 'moved', 'https://fourth.example/mcp')).oauthAppRemoved, true)
    assert.equal(await prisma.upstreamOAuthApp.count({ where: appWhere }), 0)
  })

  it('a URL change on the same origin with new scopes starts sign-in over', async () => {
    const appWhere = { organizationId, mcpServerId: 'versioned' }
    await createConnectorDraft(sec, { ...draft('versioned'), url: 'https://v.example/v1/mcp', auth: { type: 'oauth', scopes: ['read:old', 'write:old'] } })
    const data = { ...appWhere, issuer: 'https://v.example', authorizationEndpoint: 'https://v.example/a', tokenEndpoint: 'https://v.example/t', clientId: 'c', scopes: ['read:old', 'write:old'] }
    const app = await prisma.upstreamOAuthApp.create({ data })
    await enableConnectorInline(sec, 'versioned')
    await prisma.linkedAccount.create({ data: { organizationId, memberId: sec.memberId, appId: app.id } })

    // The same scopes in another order are no change: members stay linked, and the app keeps its own snapshot.
    await prisma.upstreamOAuthApp.update({ where: { id: app.id }, data: { scopes: ['app:own'] } })
    assert.equal((await changeConnectorUrl(sec, 'versioned', 'https://v.example/v1/other', ['write:old', 'read:old'])).linkedAccountsRevoked, 0)
    assert.deepEqual((await prisma.upstreamOAuthApp.findUniqueOrThrow({ where: { id: app.id } })).scopes, ['app:own'])

    const moved = await changeConnectorUrl(sec, 'versioned', 'https://v.example/v2/mcp', ['read:new', 'read:new'])
    assert.equal(moved.linkedAccountsRevoked, 1)
    assert.equal(moved.oauthAppRemoved, false, "an admin's own app stays")
    assert.deepEqual((await prisma.mcpServer.findFirstOrThrow({ where: { organizationId, slug: 'versioned' } })).scopes, ['read:new'])
    // The gateway refreshes with the app's scopes, so they move too.
    assert.deepEqual((await prisma.upstreamOAuthApp.findUniqueOrThrow({ where: { id: app.id } })).scopes, ['read:new'])
    assert.match(moved.reviewRequest.decisionNote!, /read:new/)

    await prisma.upstreamOAuthApp.update({ where: { id: app.id }, data: { source: 'dcr' } })
    assert.equal((await changeConnectorUrl(sec, 'versioned', 'https://v.example/v3/mcp', ['read:newer'])).oauthAppRemoved, true)

    await createConnectorDraft(sec, draft('noauth'))
    await enableConnectorInline(sec, 'noauth')
    await assert.rejects(changeConnectorUrl(sec, 'noauth', 'https://noauth.example/v2', ['x']), (e) => code(e) === 'invalid_request')
  })

  it('a lost race on the URL swap rolls back: the self-registered app survives', async () => {
    await createConnectorDraft(sec, draft('raced', { type: 'oauth' }))
    const appWhere = { organizationId, mcpServerId: 'raced' }
    await prisma.upstreamOAuthApp.create({
      data: { ...appWhere, source: 'dcr', issuer: 'https://r.example', authorizationEndpoint: 'https://r.example/a', tokenEndpoint: 'https://r.example/t', clientId: 'c' },
    })
    await enableConnectorInline(sec, 'raced')
    // Hold the row with an uncommitted change, so the swap blocks on it and then finds the url moved.
    const outcome = await prisma.$transaction(async (tx) => {
      await tx.mcpServer.update({ where: { organizationId_slug: { organizationId, slug: 'raced' } }, data: { url: 'https://winner.example/mcp' } })
      const pending = changeConnectorUrl(sec, 'raced', 'https://loser.example/mcp').catch((e: unknown) => e)
      await new Promise((resolve) => setTimeout(resolve, 300))
      return { pending }
    })
    assert.equal(code(await outcome.pending), 'invalid_state')
    assert.equal(await prisma.upstreamOAuthApp.count({ where: appWhere }), 1)
    assert.equal((await prisma.mcpServer.findFirstOrThrow({ where: { organizationId, slug: 'raced' } })).url, 'https://winner.example/mcp')
  })

  it('POST /v1/connectors/:id/url: stored credentials need an admin, security alone gets 403', async () => {
    const signUp = await auth.api.signUpEmail({ body: { email: `route-${run}@crev.test`, password: 'Sup3rSecret!Pass', name: 'Route' }, asResponse: true })
    const cookie = signUp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    const userId = ((await signUp.json()) as { user: { id: string } }).user.id
    const memberId = `m-route-${run}`
    await prisma.member.create({ data: { id: memberId, organizationId, userId, role: 'member', createdAt: new Date() } })
    await prisma.productRoleAssignment.create({ data: { organizationId, memberId: memberId, role: 'security' } })
    const post = (slug: string, url: string) =>
      connectors.request(`/v1/connectors/${slug}/url`, { method: 'POST', headers: { cookie, origin: env.adminOrigin, 'content-type': 'application/json' }, body: JSON.stringify({ url }) })
    await prisma.mcpServer.create({
      data: { organizationId, slug: 'shared', name: 'shared', url: 'https://shared.example/mcp', transport: 'http', authType: 'static_headers', headerNames: ['Authorization'], headersCiphertext: Buffer.from('sealed'), status: 'enabled', enabledAt: new Date() },
    })
    await prisma.mcpServer.create({
      data: { organizationId, slug: 'open', name: 'open', url: 'https://open.example/mcp', transport: 'http', status: 'enabled', enabledAt: new Date() },
    })
    assert.equal((await post('shared', 'https://new.example/mcp')).status, 403)
    assert.equal((await prisma.mcpServer.findFirstOrThrow({ where: { organizationId, slug: 'shared' } })).url, 'https://shared.example/mcp')
    assert.equal((await post('open', 'https://new.example/mcp')).status, 200, 'no stored credential: security decides')
    await prisma.member.update({ where: { id: memberId }, data: { role: 'admin' } })
    assert.equal((await post('shared', 'https://new.example/mcp')).status, 200)
    await prisma.productRoleAssignment.deleteMany({ where: { memberId } })
    await prisma.member.delete({ where: { id: memberId } })
    await prisma.user.deleteMany({ where: { id: userId } })
  })

  it('a draft deletes with everything keyed on its slug, so the slug is free again; nothing else deletes', async () => {
    await createConnectorDraft(sec, draft('atlassian', { type: 'oauth' }))
    const bySlug = { organizationId, mcpServerId: 'atlassian' }
    const app = await prisma.upstreamOAuthApp.create({
      data: { ...bySlug, issuer: 'https://a.example', authorizationEndpoint: 'https://a.example/a', tokenEndpoint: 'https://a.example/t', clientId: 'c' },
    })
    await prisma.linkedAccount.create({ data: { organizationId, memberId: sec.memberId, appId: app.id } })
    await prisma.toolPolicyRule.create({ data: { ...bySlug, selectorKind: 'any', effect: 'deny', subjectKind: 'all_members' } })
    await assert.rejects(deleteConnectorDraft(agentOfSec, 'atlassian'), (e) => code(e) === 'forbidden')
    await deleteConnectorDraft(sec, 'atlassian')
    assert.equal(await prisma.mcpServer.count({ where: { organizationId, slug: 'atlassian' } }), 0)
    assert.equal(await prisma.upstreamOAuthApp.count({ where: bySlug }), 0)
    assert.equal(await prisma.linkedAccount.count({ where: { organizationId, appId: app.id } }), 0)
    assert.equal(await prisma.toolPolicyRule.count({ where: bySlug }), 0)
    assert.equal((await createConnectorDraft(sec, draft('atlassian'))).slug, 'atlassian', 'slug free again')
    await assert.rejects(deleteConnectorDraft(sec, 'jira'), (e) => code(e) === 'invalid_state', 'enabled: disable instead')
    await assert.rejects(deleteConnectorDraft(sec, 'notion'), (e) => code(e) === 'invalid_state', 'in review: decide it first')
  })

  it('a draft that shares its slug with a Bundle server (stdio may) leaves that server\'s policy alone', async () => {
    const bundle = await prisma.bundle.create({ data: { organizationId, slug: 'tools', displayName: 'Tools', createdByMemberId: sec.memberId } })
    const manifest = { apiVersion: 'checkrail/v1', kind: 'Bundle', metadata: { name: 'b' }, spec: { clientTargets: ['cursor'], mcpServers: [{ id: 'fs', transport: 'stdio', command: 'npx' }] } }
    await prisma.bundleVersion.create({ data: { organizationId, bundleId: bundle.id, version: 1, manifest, status: 'published', createdByMemberId: sec.memberId } })
    const bySlug = { organizationId, mcpServerId: 'fs' }
    await prisma.toolPolicyRule.create({ data: { ...bySlug, selectorKind: 'any', effect: 'deny', subjectKind: 'all_members' } })
    await createConnectorDraft(sec, draft('fs'))
    await deleteConnectorDraft(sec, 'fs')
    assert.equal(await prisma.mcpServer.count({ where: { organizationId, slug: 'fs' } }), 0)
    assert.equal(await prisma.toolPolicyRule.count({ where: bySlug }), 1, 'the Bundle server keeps its deny rule')
  })
})
