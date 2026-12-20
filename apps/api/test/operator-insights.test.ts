import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1' // the test operator signs up like any user

const { activationSteps, attentionFlags } = await import('../src/lib/operator-signals.js')
const { operatorInsights } = await import('../src/routes/operator-insights.js')
const { operator } = await import('../src/routes/operator.js')
const { prisma, prismaBase } = await import('../src/db.js')
const { auth } = await import('../src/auth.js')
const { grantPlatformOperator } = await import('../src/middleware/operator.js')

type Signals = Parameters<typeof attentionFlags>[0]
const now = new Date('2026-10-26T12:00:00Z')
const quiet: Signals = {
  now, status: 'active', trialEndsAt: null, seatLimit: 10, checkrailAgent: true,
  activeMembers: 3, pendingInvites: 0, expiredInvites: 0, activeDevices: 2, staleDevices: 0,
  enabledConnectors: 1, connectorsNeedingSetup: 0, connectedAiTools: 1, calls7d: 5, calls30d: 40,
  errorRate30d: 0, pendingReviews: 0, oldestPendingReviewAt: null, openAccessRequests: 0, unackedCatalogChanges: 0,
}
const texts = (s: Partial<Signals>) => attentionFlags({ ...quiet, ...s }).map((f) => f.text)

describe('operator signals', () => {
  it('a healthy org raises nothing and has every step done', () => {
    assert.deepEqual(attentionFlags(quiet), [])
    assert.ok(activationSteps(quiet).every((s) => s.done))
  })

  it('flags a trial about to end with no usage, and one that has ended', () => {
    const in3 = new Date(now.getTime() + 3 * 86_400_000)
    assert.deepEqual(texts({ status: 'trial', trialEndsAt: in3, calls30d: 0, calls7d: 0, enabledConnectors: 0 }), [
      'Trial ends in 3 days and they have made no MCP calls',
      'No connector is enabled yet',
    ])
    assert.deepEqual(texts({ status: 'trial', trialEndsAt: new Date(now.getTime() - 1000) }), ['Trial has ended'])
    assert.deepEqual(texts({ status: 'trial', trialEndsAt: new Date(now.getTime() + 9 * 86_400_000) }), [])
  })

  it('spots an org stuck before anyone joined, and one gone quiet', () => {
    assert.ok(texts({ activeMembers: 1, pendingInvites: 4 }).includes('Only one person has joined; 4 invitations are still pending'))
    assert.ok(texts({ calls7d: 0 }).includes('No MCP calls in the last 7 days'))
    assert.ok(texts({ calls30d: 0, calls7d: 0 }).includes('Connectors are enabled but there are no MCP calls in 30 days'))
  })

  it('needs enough calls before an error rate counts, and warns ahead of info', () => {
    assert.deepEqual(texts({ calls30d: 10, errorRate30d: 0.9 }), [])
    const flags = attentionFlags({ ...quiet, calls30d: 100, errorRate30d: 0.5, expiredInvites: 1 })
    assert.deepEqual(flags.map((f) => f.severity), ['warn', 'info'])
  })

  it('only escalates a review that has waited, and separates silent devices', () => {
    const waiting = (days: number) => attentionFlags({ ...quiet, pendingReviews: 1, oldestPendingReviewAt: new Date(now.getTime() - days * 86_400_000) })[0]
    assert.equal(waiting(0).severity, 'info')
    assert.equal(waiting(3).severity, 'warn')
    assert.deepEqual(texts({ activeDevices: 2, staleDevices: 2 }), ['No Device has checked in for 14 days'])
    assert.deepEqual(texts({ activeDevices: 2, staleDevices: 1 }), ['1 Device silent for 14+ days'])
  })

  it('leaves the Device step out when the CheckRail Agent is not licensed', () => {
    assert.ok(!activationSteps({ ...quiet, checkrailAgent: false }).some((s) => s.key === 'device'))
    assert.equal(activationSteps({ ...quiet, activeMembers: 1 }).find((s) => s.key === 'team')?.done, false)
  })
})

describe('operator insight routes (HTTP + Postgres)', () => {
  const run = Date.now()
  const orgId = `org-opins-${run}`
  const base = `/v1/operator/organizations/${orgId}`
  const ids = { owner: `m-owner-${run}`, bob: `m-bob-${run}` }
  const team = `team-${run}`
  let cookie = ''
  let operatorUserId = ''

  const get = (path: string, org = base) => operatorInsights.request(org + path, { headers: { cookie } })
  const json = async <T>(path: string) => {
    const res = await get(path)
    assert.equal(res.status, 200, path)
    return (await res.json()) as T
  }

  before(async () => {
    const signUp = await auth.api.signUpEmail({
      body: { email: `opins-${run}@platform.test`, password: 'Sup3rSecret!Pass', name: 'Op' },
      asResponse: true,
    })
    cookie = signUp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    operatorUserId = ((await signUp.json()) as { user: { id: string } }).user.id
    await grantPlatformOperator(operatorUserId, 'test')

    await prismaBase.organization.create({ data: { id: orgId, name: 'OpIns', slug: `opins-${run}`, createdAt: new Date() } })
    await prisma.organizationCommercial.create({
      data: { organizationId: orgId, status: 'trial', deploymentMode: 'cloud', planTier: 'trial', seatLimit: 10, trialEndsAt: new Date(Date.now() + 2 * 86_400_000) },
    })
    for (const [name, id] of Object.entries(ids)) {
      await prisma.user.create({ data: { id: `u-${id}`, name, email: `${name}-${run}@opins.test` } })
      await prisma.member.create({ data: { id, organizationId: orgId, userId: `u-${id}`, role: name === 'owner' ? 'owner' : 'member', createdAt: new Date() } })
    }
    await prisma.team.create({ data: { id: team, name: 'Eng', organizationId: orgId, createdAt: new Date() } })
    await prisma.teamMember.create({ data: { id: `tm-${run}`, teamId: team, userId: `u-${ids.bob}` } })

    await prisma.device.create({
      data: { organizationId: orgId, memberId: ids.bob, hostname: 'bob-mbp', os: 'macos', agentVersion: '0.1.0', lastSeenAt: new Date(Date.now() - 20 * 86_400_000) },
    })
    await prisma.mcpServer.create({
      data: {
        organizationId: orgId, slug: 'github', name: 'GitHub', url: 'https://mcp.example.com/secret-path?token=abc',
        transport: 'http', status: 'enabled', enabledAt: new Date(),
        access: { create: { organizationId: orgId, targetType: 'team', targetId: team } },
      },
    })
    await prisma.mcpOAuthClient.create({ data: { clientId: `c-${run}`, clientName: 'Claude', redirectUris: [] } })
    await prisma.mcpClientGrant.create({
      data: { organizationId: orgId, memberId: ids.bob, oauthClientId: `c-${run}`, resource: 'https://gw.test/mcp', expiresAt: new Date(Date.now() + 3600_000) },
    })
    await prisma.toolPolicyRule.create({
      data: { organizationId: orgId, mcpServerId: 'github', selectorKind: 'destructive', subjectKind: 'team', subjectId: team, effect: 'deny', reason: 'no writes' },
    })
    const event = (status: string) => ({
      organizationId: orgId, memberId: ids.bob, mcpServerId: 'github', toolName: 'search', startedAt: new Date(Date.now() - 3600_000),
      durationMs: 50, status, oauthClientId: `c-${run}`,
    })
    await prisma.invocationEvent.createMany({ data: [event('ok'), event('ok'), event('error')] })
    await prisma.agentClientAllowlistEntry.create({ data: { organizationId: orgId, kind: 'client_id', value: `c-${run}`, label: 'Claude' } })
  })

  after(async () => {
    await prismaBase.organization.delete({ where: { id: orgId } })
    await prisma.mcpOAuthClient.delete({ where: { clientId: `c-${run}` } })
    await prisma.user.deleteMany({ where: { id: { in: [`u-gone-${run}`, operatorUserId, ...Object.values(ids).map((id) => `u-${id}`)] } } })
  })

  it('needs a platform operator, and a real organization', async () => {
    assert.equal((await operatorInsights.request(`${base}/overview`)).status, 401)
    assert.equal((await get('/overview', '/v1/operator/organizations/nope')).status, 404)
  })

  it('overview counts what the org has done and says what looks stuck', async () => {
    const { stats, attention, activation } = await json<{
      stats: { members: { active: number }; devices: { active: number; stale: number }; usage: { calls30d: number; activeMembers7d: number }; connectors: { enabled: number }; aiTools: { connected: number }; policies: { deny: number } }
      attention: { text: string }[]
      activation: { key: string; done: boolean }[]
    }>('/overview')
    assert.equal(stats.members.active, 2)
    assert.deepEqual(stats.devices, { active: 1, seenLast7d: 0, stale: 1 })
    assert.equal(stats.usage.calls30d, 3)
    assert.equal(stats.usage.activeMembers7d, 1)
    assert.equal(stats.connectors.enabled, 1)
    assert.equal(stats.aiTools.connected, 1)
    assert.equal(stats.policies.deny, 1)
    assert.ok(attention.some((a) => /^Trial ends in 2 days/.test(a.text)))
    assert.ok(attention.some((a) => a.text === 'No Device has checked in for 14 days'))
    assert.equal(activation.every((s) => s.done), true)
  })

  it('last sign-in ignores deactivated members, and the commercial view reports the retention behind the 30-day figures', async () => {
    await prisma.user.create({ data: { id: `u-gone-${run}`, name: 'gone', email: `gone-${run}@opins.test` } })
    await prisma.member.create({ data: { id: `m-gone-${run}`, organizationId: orgId, userId: `u-gone-${run}`, active: false, createdAt: new Date() } })
    await prisma.session.create({ data: { id: `s-gone-${run}`, token: `t-gone-${run}`, userId: `u-gone-${run}`, expiresAt: new Date(Date.now() + 3600_000) } })
    const { stats } = await json<{ stats: { lastSignInAt: string | null } }>('/overview')
    assert.equal(stats.lastSignInAt, null)

    await prisma.organizationSettings.upsert({ where: { organizationId: orgId }, update: { telemetryRetentionDays: 7 }, create: { organizationId: orgId, telemetryRetentionDays: 7 } })
    const res = await operator.request(`${base}/commercial`, { headers: { cookie } })
    assert.equal(((await res.json()) as { telemetryRetentionDays: number }).telemetryRetentionDays, 7)
  })

  it('members-activity, teams, devices, connectors, ai-tools, policies and activity answer', async () => {
    const m = await json<{ members: { memberId: string; lastSignInAt: string | null; calls30d: number; devices: number }[] }>('/members-activity')
    const bob = m.members.find((x) => x.memberId === ids.bob)
    assert.deepEqual([bob?.calls30d, bob?.devices, bob?.lastSignInAt], [3, 1, null])

    const t = await json<{ teams: { name: string; members: number; connectors: number; policyRules: number; calls30d: number }[] }>('/teams')
    assert.deepEqual(t.teams.map((x) => [x.name, x.members, x.connectors, x.policyRules, x.calls30d]), [['Eng', 1, 1, 1, 3]])

    const d = await json<{ devices: { hostname: string; memberEmail: string }[] }>('/devices')
    assert.deepEqual(d.devices.map((x) => [x.hostname, x.memberEmail]), [['bob-mbp', `bob-${run}@opins.test`]])

    const c = await json<{ connectors: { slug: string; host: string; access: string; calls30d: number; errors30d: number }[] }>('/connectors')
    assert.deepEqual(c.connectors.map((x) => [x.slug, x.host, x.access, x.calls30d, x.errors30d]), [['github', 'mcp.example.com', '1 team', 3, 1]])
    assert.ok(!JSON.stringify(c).includes('secret-path'), 'a connector URL path never leaves the API')

    const a = await json<{ tools: { name: string; members: number; calls30d: number }[]; allowlist: unknown[] }>('/ai-tools')
    assert.deepEqual(a.tools.map((x) => [x.name, x.members, x.calls30d]), [['Claude', 1, 3]])
    assert.equal(a.allowlist.length, 1)

    const p = await json<{ rules: { subject: string; effect: string; selector: string }[] }>('/policies')
    assert.deepEqual(p.rules.map((x) => [x.selector, x.subject, x.effect]), [['destructive', 'team: Eng', 'deny']])

    const act = await json<{ totals: { calls: number }; audit: unknown[] }>('/activity')
    assert.equal(act.totals.calls, 3)
    assert.ok(Array.isArray(act.audit))
  })

  it('AI Assist: spend per org against a budget only an operator sets (ADR-0030)', async () => {
    await prisma.aiUsageEvent.create({
      data: {
        organizationId: orgId, memberId: ids.bob, feature: 'skill_pack_risk', promptTemplate: 'q', promptVersion: '1',
        provider: 'typesafe', model: 'jev-1', inputTokens: 1000, costMicros: 250_000, status: 'ok', durationMs: 1,
      },
    })
    type Ai = { budget: { overrideUsd: number | null; effectiveUsd: number; spentUsd: number; overBudget: boolean }; thisMonth: { feature: string; calls: number }[]; history: { spentUsd: number }[] }
    const before = await json<Ai>('/ai')
    assert.deepEqual([before.budget.overrideUsd, before.budget.spentUsd, before.budget.overBudget], [null, 0.25, false])
    assert.deepEqual(before.thisMonth.map((r) => [r.feature, r.calls]), [['skill_pack_risk', 1]])
    assert.equal(before.history.length, 6)
    assert.equal(before.history[0]!.spentUsd, 0.25)

    const patch = (body: unknown) =>
      operator.request(`${base}/ai-budget`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal((await patch({ aiMonthlyBudgetUsd: -1 })).status, 400)
    assert.equal((await patch({ aiMonthlyBudgetUsd: 0.1 })).status, 200)
    const after = await json<Ai>('/ai')
    assert.deepEqual([after.budget.overrideUsd, after.budget.overBudget], [0.1, true])
    assert.equal((await patch({ aiMonthlyBudgetUsd: null })).status, 200)
  })
})
