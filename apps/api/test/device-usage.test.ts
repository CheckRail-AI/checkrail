import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { buildDeviceUsageResponse } = await import('../src/routes/devices.js')
const { getUserDetail } = await import('../src/analytics/queries.js')
const { prisma } = await import('../src/db.js')

describe('buildDeviceUsageResponse', () => {
  it('maps user detail to device usage payload', () => {
    const payload = buildDeviceUsageResponse({
      member: { id: 'm1', email: 'a@b.com', name: 'A' },
      totalInvocations: 3,
      errorRate: 1 / 3,
      dailyTrend: [
        { date: '2026-07-01', count: 2, errorRate: 0 },
        { date: '2026-07-02', count: 1, errorRate: 1 },
      ],
      tools: [
        {
          mcpServerId: 'github',
          toolName: 'create_pr',
          count: 2,
          lastUsed: '2026-07-02T12:00:00.000Z',
          avgLatencyMs: 100,
          errorRate: 0,
        },
        {
          mcpServerId: 'github',
          toolName: 'search',
          count: 1,
          lastUsed: '2026-07-01T10:00:00.000Z',
          avgLatencyMs: 50,
          errorRate: 1,
        },
      ],
      window: { from: '2026-07-01T00:00:00.000Z', to: '2026-07-04T00:00:00.000Z' },
    })

    assert.equal(payload.totalInvocations, 3)
    assert.equal(payload.lastActive, '2026-07-02T12:00:00.000Z')
    assert.equal(payload.topTools.length, 2)
    assert.equal(payload.series.length, 2)
  })
})

describe('device usage integration (requires Postgres)', () => {
  const orgId = `test-device-usage-${Date.now()}`
  const memberId = `member-du-${Date.now()}`
  const deviceId = `device-du-${Date.now()}`
  const userId = `user-du-${Date.now()}`
  let dbAvailable = false

  it('setup org + member events', async () => {
    try {
      await prisma.$queryRaw`SELECT 1`
      dbAvailable = true
    } catch {
      console.log('skip: Postgres not available')
      return
    }

    await prisma.organization.create({
      data: {
        id: orgId,
        name: 'Device Usage Test',
        slug: `device-usage-${Date.now()}`,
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
        name: 'Device User',
        email: `device-usage-${Date.now()}@test.com`,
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
    await prisma.invocationEvent.createMany({
      data: [
        {
          organizationId: orgId,
          deviceId,
          memberId,
          mcpServerId: 'github',
          toolName: 'create_pr',
          startedAt: new Date('2026-07-03T10:00:00.000Z'),
          durationMs: 100,
          status: 'ok',
          proxyMode: 'local_proxy',
        },
        {
          organizationId: orgId,
          deviceId,
          memberId,
          mcpServerId: 'github',
          toolName: 'create_pr',
          startedAt: new Date('2026-07-03T11:00:00.000Z'),
          durationMs: 120,
          status: 'ok',
          proxyMode: 'local_proxy',
        },
      ],
    })
  })

  it('member-scoped usage matches device endpoint shape', async () => {
    if (!dbAvailable) return
    const detail = await getUserDetail(orgId, memberId, {
      from: new Date('2026-06-01T00:00:00.000Z'),
      to: new Date('2026-07-10T00:00:00.000Z'),
      retentionDays: 90,
    })
    assert.ok(detail)
    const payload = buildDeviceUsageResponse(detail!)
    assert.equal(payload.totalInvocations, 2)
    assert.equal(payload.topTools[0]?.invocations, 2)
  })

  it('cleanup', async () => {
    if (!dbAvailable) return
    await prisma.invocationEvent.deleteMany({ where: { organizationId: orgId } })
    await prisma.device.deleteMany({ where: { organizationId: orgId } })
    await prisma.member.deleteMany({ where: { organizationId: orgId } })
    await prisma.user.delete({ where: { id: userId } })
    await prisma.organizationSettings.deleteMany({ where: { organizationId: orgId } })
    await prisma.organizationCommercial.deleteMany({ where: { organizationId: orgId } })
    await prisma.organization.delete({ where: { id: orgId } })
  })
})
