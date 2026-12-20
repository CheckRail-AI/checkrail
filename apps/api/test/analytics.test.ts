import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { parseAnalyticsWindow } = await import('../src/analytics/window.js')
const { extractMcpServerIdsFromManifest } = await import('../src/analytics/catalog.js')
const { purgeExpiredInvocationEvents } = await import('../src/analytics/queries.js')
const { prisma } = await import('../src/db.js')

describe('parseAnalyticsWindow', () => {
  const now = new Date('2026-07-04T12:00:00.000Z')

  it('defaults to 7d when no params', () => {
    const w = parseAnalyticsWindow({}, 90, now)
    const days = (w.to.getTime() - w.from.getTime()) / 86_400_000
    assert.ok(Math.abs(days - 7) < 0.01)
  })

  it('honors preset days capped by retention', () => {
    const w = parseAnalyticsWindow({ preset: '30d' }, 14, now)
    const days = (w.to.getTime() - w.from.getTime()) / 86_400_000
    assert.ok(Math.abs(days - 14) < 0.01)
  })

  it('clamps from to retention boundary', () => {
    const w = parseAnalyticsWindow(
      { from: '2020-01-01T00:00:00.000Z', to: '2026-07-04T12:00:00.000Z' },
      90,
      now,
    )
    const earliest = new Date(now.getTime() - 90 * 86_400_000)
    assert.equal(w.from.toISOString(), earliest.toISOString())
  })

  it('parses explicit from/to', () => {
    const w = parseAnalyticsWindow(
      { from: '2026-07-01T00:00:00.000Z', to: '2026-07-04T00:00:00.000Z' },
      90,
      now,
    )
    assert.equal(w.from.toISOString(), '2026-07-01T00:00:00.000Z')
    assert.equal(w.to.toISOString(), '2026-07-04T00:00:00.000Z')
  })
})

describe('extractMcpServerIdsFromManifest', () => {
  it('returns ids from published manifest spec', () => {
    const ids = extractMcpServerIdsFromManifest({
      apiVersion: 'checkrail/v1',
      kind: 'Bundle',
      metadata: { name: 'test' },
      spec: {
        clientTargets: ['cursor'],
        mcpServers: [
          { id: 'github', transport: 'stdio' },
          { id: 'slack', transport: 'http', url: 'https://example.com' },
        ],
      },
    })
    assert.deepEqual(ids, ['github', 'slack'])
  })

  it('returns empty when no mcpServers', () => {
    const ids = extractMcpServerIdsFromManifest({
      apiVersion: 'checkrail/v1',
      kind: 'Bundle',
      metadata: { name: 'empty' },
      spec: { clientTargets: ['cursor'] },
    })
    assert.deepEqual(ids, [])
  })
})

describe('analytics integration (requires Postgres)', () => {
  const orgId = `test-analytics-${Date.now()}`
  const memberId = `member-${Date.now()}`
  const deviceId = `device-${Date.now()}`
  const userId = `user-${Date.now()}`
  let dbAvailable = false

  it('setup org + 10 synthetic events', async () => {
    try {
      await prisma.$queryRaw`SELECT 1`
      dbAvailable = true
    } catch {
      console.log('skip: Postgres not available')
      return
    }

    const email = `analytics-${Date.now()}@test.com`

    await prisma.organization.create({
      data: {
        id: orgId,
        name: 'Analytics Test',
        slug: `analytics-${Date.now()}`,
        createdAt: new Date(),
      },
    })
    await prisma.organizationSettings.create({
      data: { organizationId: orgId, telemetryRetentionDays: 90 },
    })
    await prisma.organizationCommercial.create({
      data: {
        organizationId: orgId,
        status: 'active',
        deploymentMode: 'cloud',
        planTier: 'enterprise',
        seatLimit: 1000,
      },
    })
    await prisma.user.create({
      data: {
        id: userId,
        name: 'Test User',
        email,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    })

    await prisma.member.create({
      data: {
        id: memberId,
        organizationId: orgId,
        userId,
        createdAt: new Date(),
      },
    })
    await prisma.device.create({
      data: {
        id: deviceId,
        organizationId: orgId,
        memberId,
        hostname: 'test',
        os: 'macos',
        agentVersion: '0.1.0',
      },
    })

    const base = new Date('2026-07-01T10:00:00.000Z')
    const events = [
      { toolName: 'create_pr', status: 'ok', durationMs: 100 },
      { toolName: 'create_pr', status: 'ok', durationMs: 200 },
      { toolName: 'create_pr', status: 'error', durationMs: 50 },
      { toolName: 'list_repos', status: 'ok', durationMs: 300 },
      { toolName: 'list_repos', status: 'ok', durationMs: 150 },
      { toolName: 'search', status: 'ok', durationMs: 80 },
      { toolName: 'search', status: 'ok', durationMs: 90 },
      { toolName: 'search', status: 'error', durationMs: 40 },
      { toolName: 'merge', status: 'ok', durationMs: 500 },
      { toolName: 'merge', status: 'ok', durationMs: 600 },
    ]

    await prisma.invocationEvent.createMany({
      data: events.map((e, i) => ({
        organizationId: orgId,
        deviceId,
        memberId,
        mcpServerId: 'github',
        toolName: e.toolName,
        startedAt: new Date(base.getTime() + i * 3_600_000),
        durationMs: e.durationMs,
        status: e.status,
        proxyMode: 'local_proxy' as const,
      })),
    })
  })

  it('user detail shows correct counts after 10 events', async () => {
    if (!dbAvailable) return
    const { getUserDetail } = await import('../src/analytics/queries.js')
    const detail = await getUserDetail(
      orgId,
      memberId,
      {
        from: new Date('2026-06-01T00:00:00.000Z'),
        to: new Date('2026-07-10T00:00:00.000Z'),
        retentionDays: 90,
      },
    )
    assert.ok(detail)
    assert.equal(detail!.totalInvocations, 10)
    assert.equal(detail!.errorRate, 0.2)
    const createPr = detail!.tools.find((t) => t.toolName === 'create_pr')
    assert.ok(createPr)
    assert.equal(createPr!.count, 3)
    assert.equal(createPr!.errorRate, 1 / 3)
  })

  it('retention purge deletes old rows', async () => {
    if (!dbAvailable) return
    const oldId = `old-event-${Date.now()}`
    await prisma.invocationEvent.create({
      data: {
        id: oldId,
        organizationId: orgId,
        deviceId,
        memberId,
        mcpServerId: 'github',
        toolName: 'stale',
        startedAt: new Date('2020-01-01T00:00:00.000Z'),
        durationMs: 1,
        status: 'ok',
        proxyMode: 'local_proxy',
      },
    })

    const results = await purgeExpiredInvocationEvents()
    const orgResult = results.find((r) => r.organizationId === orgId)
    assert.ok(orgResult)
    assert.ok(orgResult!.deletedCount >= 1)

    const stale = await prisma.invocationEvent.findUnique({ where: { id: oldId } })
    assert.equal(stale, null)
  })

  it('retention purge deletes old AiUsageEvent rows', async () => {
    if (!dbAvailable) return
    const { purgeExpiredAiUsageEvents } = await import('../src/analytics/queries.js')
    const oldId = `old-ai-${Date.now()}`
    await prisma.aiUsageEvent.create({
      data: {
        id: oldId,
        organizationId: orgId,
        memberId,
        feature: 'skill_pack_risk',
        promptTemplate: 'skill_pack_risk',
        promptVersion: '1',
        provider: 'typesafe',
        model: 'stub',
        inputTokens: 1,
        outputTokens: 1,
        costMicros: 1,
        status: 'ok',
        durationMs: 1,
        createdAt: new Date('2020-01-01T00:00:00.000Z'),
      },
    })
    const results = await purgeExpiredAiUsageEvents()
    const orgResult = results.find((r) => r.organizationId === orgId)
    assert.ok(orgResult)
    assert.ok(orgResult!.deletedCount >= 1)
    const stale = await prisma.aiUsageEvent.findUnique({ where: { id: oldId } })
    assert.equal(stale, null)
  })

  it('cleanup test org', async () => {
    if (!dbAvailable) return
    await prisma.aiUsageEvent.deleteMany({ where: { organizationId: orgId } })
    await prisma.invocationEvent.deleteMany({ where: { organizationId: orgId } })
    await prisma.device.deleteMany({ where: { organizationId: orgId } })
    await prisma.member.deleteMany({ where: { organizationId: orgId } })
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.organizationSettings.deleteMany({ where: { organizationId: orgId } })
    await prisma.organizationCommercial.deleteMany({ where: { organizationId: orgId } })
    await prisma.organization.delete({ where: { id: orgId } })
  })
})
