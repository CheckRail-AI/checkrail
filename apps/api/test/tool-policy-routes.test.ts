import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

process.env.NODE_ENV = 'test'
process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'

const { prisma } = await import('../src/db.js')
const { auth } = await import('../src/auth.js')
const { env } = await import('../src/env.js')
const { toolPolicy } = await import('../src/routes/tool-policy.js')
const { toolCatalog } = await import('../src/routes/tool-catalog.js')

interface Rule {
  id: string
  mcpServerId: string
  selectorKind: string
  toolName: string | null
  subjectKind: string
  subjectId: string
  effect: string
  reason: string | null
  createdBy: { memberId: string | null; name: string | null }
  createdAt: string
  updatedAt: string
}

describe('tool policy and catalog routes (HTTP + Postgres)', () => {
  const run = Date.now()
  const organizationId = `org-tpr-${run}`
  const other = `org-tpr-other-${run}`
  const memberId = `m-tpr-${run}`
  const team = `t-tpr-${run}`
  let cookie = ''
  let userId = ''
  let entryId = ''

  const call = async (app: typeof toolPolicy, method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as any }
  }
  const policy = (method: string, path: string, body?: unknown) => call(toolPolicy, method, `/v1/tool-policy/${path}`, body)
  const rules = async (query = ''): Promise<Rule[]> => (await policy('GET', `rules${query}`)).body.rules
  const lastAudit = () => prisma.auditLog.findFirstOrThrow({ where: { organizationId }, orderBy: { createdAt: 'desc' } })

  before(async () => {
    const signUp = await auth.api.signUpEmail({
      body: { email: `owner-${run}@tpr.test`, password: 'Sup3rSecret!Pass', name: 'Owner' },
      asResponse: true,
    })
    cookie = signUp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    userId = ((await signUp.json()) as { user: { id: string } }).user.id
    for (const id of [organizationId, other]) await prisma.organization.create({ data: { id, name: 'Tpr', slug: id, createdAt: new Date() } })
    await prisma.member.create({ data: { id: memberId, organizationId, userId, role: 'owner', createdAt: new Date() } })
    await prisma.team.create({ data: { id: team, name: 'Support', organizationId, createdAt: new Date() } })
    await prisma.team.create({ data: { id: `${team}-empty`, name: 'Empty', organizationId, createdAt: new Date() } })
    await prisma.team.create({ data: { id: `${team}-foreign`, name: 'Foreign', organizationId: other, createdAt: new Date() } })
    await prisma.teamMember.create({ data: { id: `tm-tpr-${run}`, teamId: team, userId } })
    entryId = (await prisma.agentClientAllowlistEntry.create({ data: { organizationId, kind: 'client_target', value: 'cursor', label: 'Cursor' } })).id
    await prisma.agentClientAllowlistEntry.create({ data: { organizationId, kind: 'client_id', value: 'pending', status: 'pending' } })
    await prisma.toolPolicyRule.create({
      data: { organizationId: other, mcpServerId: 'jira', selectorKind: 'any', subjectKind: 'all_members', effect: 'deny' },
    })
  })

  after(async () => {
    const where = { organizationId: { in: [organizationId, other] } }
    await prisma.toolPolicyRule.deleteMany({ where })
    await prisma.mcpToolCatalogChange.deleteMany({ where })
    await prisma.mcpToolCatalogEntry.deleteMany({ where })
    await prisma.auditLog.deleteMany({ where })
    await prisma.organization.deleteMany({ where: { id: where.organizationId } })
    await prisma.user.deleteMany({ where: { id: userId } })
  })

  it('lists whom a rule can name', async () => {
    const { status, body } = await policy('GET', 'subjects')
    assert.equal(status, 200)
    assert.deepEqual(body, {
      teams: [{ id: `${team}-empty`, name: 'Empty', memberCount: 0 }, { id: team, name: 'Support', memberCount: 1 }],
      members: [{ id: memberId, name: 'Owner', email: `owner-${run}@tpr.test` }],
      agentClients: [{ id: entryId, kind: 'client_target', value: 'cursor', label: 'Cursor' }],
    })
  })

  it('writes the same selector and subject as one rule, and keeps its reason unless given one', async () => {
    const input = { mcpServerId: 'jira', selectorKind: 'name', toolName: 'delete', subjectKind: 'team', subjectId: team, effect: 'deny' }
    const first = (await policy('POST', 'rules', { ...input, reason: 'careful' })).body.rule as Rule
    await prisma.toolPolicyRule.update({ where: { id: first.id }, data: { updatedAt: new Date(run) } })
    const again = (await policy('POST', 'rules', { ...input, effect: 'allow' })).body.rule as Rule
    assert.equal(again.id, first.id)
    assert.deepEqual([again.effect, again.reason, again.createdAt], ['allow', 'careful', first.createdAt])
    assert.ok(Date.parse(again.updatedAt) > run, 'updatedAt moves')
    const log = await lastAudit()
    assert.equal(log.action, 'tool_policy.rule_set')
    assert.equal(log.actorType, 'member')
    assert.equal((log.metadata as { ruleId: string }).ruleId, first.id)
    assert.equal((await policy('POST', 'rules', { ...input, effect: 'allow', reason: '' })).body.rule.reason, null)

    for (const subject of [{ subjectKind: 'team', subjectId: `${team}-foreign` }, { subjectKind: 'agent_client', subjectId: 'nope' }]) {
      assert.equal((await policy('POST', 'rules', { ...input, ...subject })).status, 404)
    }
  })

  it('filters rules, names who made them, and never shows another organization', async () => {
    await policy('POST', 'rules', { mcpServerId: 'asana', selectorKind: 'any', subjectKind: 'all_members', effect: 'allow' })
    const all = await rules()
    assert.deepEqual(all.map((r) => r.mcpServerId), ['asana', 'jira'])
    assert.deepEqual(all[0]!.createdBy, { memberId, name: 'Owner' })
    assert.equal(all[0]!.toolName, null)
    assert.deepEqual((await rules('?mcpServerId=jira')).map((r) => r.toolName), ['delete'])
    assert.equal((await rules(`?subjectKind=team&subjectId=${team}`)).length, 1)
    assert.equal((await rules('?subjectKind=agent_client')).length, 0)
  })

  it('changes and deletes only its own rules', async () => {
    const [rule] = await rules('?mcpServerId=asana')
    const foreign = (await prisma.toolPolicyRule.findFirstOrThrow({ where: { organizationId: other } })).id
    const changed = (await policy('PATCH', `rules/${rule!.id}`, { effect: 'deny', reason: 'why' })).body.rule as Rule
    assert.deepEqual([changed.effect, changed.reason], ['deny', 'why'])
    assert.ok(changed.updatedAt > rule!.updatedAt)
    assert.equal(((await lastAudit()).metadata as { previousEffect: string }).previousEffect, 'allow')
    assert.equal((await policy('PATCH', `rules/${rule!.id}`, {})).body.rule.reason, 'why', 'an empty change is allowed')
    assert.equal((await policy('PATCH', `rules/${foreign}`, { effect: 'allow' })).status, 404)
    assert.equal((await policy('DELETE', `rules/${foreign}`)).status, 404)
    assert.equal((await policy('DELETE', `rules/${rule!.id}`)).status, 200)
    assert.equal((await policy('DELETE', `rules/${rule!.id}`)).status, 404)
    assert.equal(await prisma.toolPolicyRule.count({ where: { id: foreign } }), 1)
  })

  it('a preset replaces the rules for everyone and keeps the exceptions', async () => {
    const first = (await policy('POST', 'presets', { mcpServerId: 'jira', preset: 'read_only' })).body.rules as Rule[]
    assert.ok(first.length > 0)
    const second = (await policy('POST', 'presets', { mcpServerId: 'jira', preset: 'block_destructive' })).body.rules as Rule[]
    const left = (await rules('?mcpServerId=jira')).map((r) => r.id)
    assert.ok(second.every((r) => left.includes(r.id)) && !first.some((r) => left.includes(r.id)))
    assert.equal(left.length, second.length + 1, 'the Team rule stays')
    await policy('POST', 'presets', { mcpServerId: 'jira', preset: 'everything' })
    assert.deepEqual((await rules('?mcpServerId=jira')).map((r) => r.subjectKind), ['team'])
  })

  it('checks a call with the Teams of the Member and the hints in the catalog', async () => {
    await policy('POST', 'presets', { mcpServerId: 'jira', preset: 'block_destructive' })
    const entry = { organizationId, mcpServerId: 'jira', descriptionHash: 'd', description: 'd', inputSchema: { type: 'object', list: [1, null] } }
    await prisma.mcpToolCatalogEntry.create({ data: { ...entry, toolName: 'wipe', schemaHash: 'a', destructiveHint: true } })
    await prisma.mcpToolCatalogEntry.create({ data: { ...entry, toolName: 'wipe', schemaHash: 'b', destructiveHint: false, retiredAt: new Date() } })
    await prisma.mcpToolCatalogEntry.create({ data: { ...entry, toolName: 'delete', schemaHash: 'a', destructiveHint: true } })
    const check = async (body: object) => (await policy('POST', 'check', { mcpServerId: 'jira', ...body })).body
    assert.deepEqual((await check({ toolName: 'wipe', memberId })).tool, { name: 'wipe', inCatalog: true, readOnlyHint: null, destructiveHint: true })
    assert.equal((await check({ toolName: 'wipe', memberId })).effect, 'deny')
    assert.equal((await check({ toolName: 'delete', memberId })).effect, 'allow', 'through their Team')
    assert.equal((await check({ toolName: 'delete', teamId: `${team}-empty` })).effect, 'deny')
    assert.equal((await check({ toolName: 'missing', agentClientEntryId: entryId })).tool.inCatalog, false)
    assert.equal((await policy('POST', 'check', { mcpServerId: 'jira', toolName: 'x', memberId: 'nope' })).status, 404)
  })

  it('shows what a server advertises and its changes, newest first', async () => {
    const catalog = (await call(toolCatalog, 'GET', '/v1/mcp-servers/jira/tool-catalog')).body
    assert.deepEqual(catalog.tools.map((t: { toolName: string }) => t.toolName), ['delete', 'wipe'])
    assert.deepEqual(catalog.tools[0].inputSchema, { type: 'object', list: [1, null] })
    assert.match(catalog.tools[0].firstSeenAt, /^\d{4}-.*Z$/)

    const [before] = await prisma.mcpToolCatalogEntry.findMany({ where: { organizationId, toolName: 'wipe' }, orderBy: { schemaHash: 'asc' } })
    const change = { organizationId, mcpServerId: 'jira', toolName: 'wipe' }
    await prisma.mcpToolCatalogChange.create({ data: { ...change, changeType: 'tool_removed', beforeEntryId: before!.id, detectedAt: new Date(run - 1000) } })
    const added = await prisma.mcpToolCatalogChange.create({ data: { ...change, changeType: 'tool_added', detectedAt: new Date(run) } })
    await prisma.mcpToolCatalogChange.create({ data: { ...change, organizationId: other, changeType: 'tool_added' } })
    const changes = async (query = '') => (await call(toolCatalog, 'GET', `/v1/tool-catalog-changes${query}`)).body.changes
    const listed = await changes()
    assert.deepEqual(listed.map((ch: { changeType: string }) => ch.changeType), ['tool_added', 'tool_removed'])
    assert.equal(listed[1].before.destructiveHint, true)
    assert.equal(listed[1].after, null)

    assert.equal((await call(toolCatalog, 'POST', `/v1/tool-catalog-changes/${added.id}/acknowledge`)).status, 200)
    assert.equal((await call(toolCatalog, 'POST', `/v1/tool-catalog-changes/${added.id}/acknowledge`)).status, 404)
    assert.deepEqual([(await changes()).length, (await changes('?all=1')).length, (await changes('?all=1&mcpServerId=asana')).length], [1, 2, 0])
    assert.equal((await prisma.mcpToolCatalogChange.findUniqueOrThrow({ where: { id: added.id } })).acknowledgedByMemberId, memberId)
  })
})
