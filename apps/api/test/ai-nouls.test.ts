import assert from 'node:assert/strict'
import { describe, it, before, after, beforeEach } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-000000000000000000000000'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-0000000000000000'
process.env.AI_PROVIDER = 'stub'

const {
  AiBudgetExceededError,
  AiDisabledError,
  AiProviderError,
  AiRateLimitedError,
  AiRedactionError,
  resetAiRateLimitBucketsForTests,
  resetTypeSafeStub,
  runNouls,
  setForceStubProvider,
  setTypeSafeStub,
} = await import('../src/lib/ai/index.js')
const { TYPESAFE_MEMBER_RATE } = await import('../src/lib/ai/rate-limit.js')
const { prisma } = await import('../src/db.js')

const suffix = Date.now()
const orgId = `ai-org-${suffix}`
const userId = `ai-user-${suffix}`
const memberId = `ai-member-${suffix}`

let dbAvailable = true

const question = { q: { type: 'noul' as const, instructions: 'Is this risky?' } }
const ask = (state: Record<string, unknown>) =>
  runNouls(orgId, memberId, { feature: 'skill_pack_risk', questionSet: 'test', version: '1', states: [state], questions: question })

describe('runNouls', () => {
  before(async () => {
    try {
      await prisma.$queryRaw`SELECT 1`
    } catch {
      dbAvailable = false
      return
    }
    setForceStubProvider(true)
    await prisma.organization.create({
      data: {
        id: orgId,
        name: 'AI Test Org',
        slug: `ai-test-${suffix}`,
        createdAt: new Date(),
      },
    })
    await prisma.organizationCommercial.create({
      data: {
        organizationId: orgId,
        status: 'active',
        deploymentMode: 'cloud',
        planTier: 'trial',
        seatLimit: 100,
      },
    })
    await prisma.organizationSettings.create({
      data: {
        organizationId: orgId,
        aiEnabled: true,
      },
    })
    await prisma.user.create({
      data: {
        id: userId,
        name: 'AI Tester',
        email: `ai-${suffix}@example.com`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    })
    await prisma.member.create({
      data: {
        id: memberId,
        organizationId: orgId,
        userId,
        role: 'admin',
        createdAt: new Date(),
      },
    })
  })

  after(async () => {
    if (!dbAvailable) return
    setForceStubProvider(false)
    resetTypeSafeStub()
    await prisma.aiUsageEvent.deleteMany({ where: { organizationId: orgId } })
    await prisma.member.deleteMany({ where: { organizationId: orgId } })
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.organizationSettings.deleteMany({ where: { organizationId: orgId } })
    await prisma.organizationCommercial.deleteMany({ where: { organizationId: orgId } })
    await prisma.organization.delete({ where: { id: orgId } }).catch(() => {})
  })

  beforeEach(() => {
    resetAiRateLimitBucketsForTests()
    resetTypeSafeStub()
    setForceStubProvider(true)
  })

  it('returns stub nouls and writes one ok usage row without the input', async () => {
    if (!dbAvailable) return
    setTypeSafeStub(() => ({ q: 0.25 }))
    const result = await ask({ body: 'safe content' })
    assert.deepEqual(result.nouls, [{ q: 0.25 }])
    const rows = await prisma.aiUsageEvent.findMany({
      where: { organizationId: orgId, status: 'ok' },
      orderBy: { createdAt: 'desc' },
      take: 1,
    })
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.provider, 'typesafe')
    assert.ok(!JSON.stringify(rows[0]).includes('safe content'))
  })

  it('kill switch: aiEnabled=false never calls TypeSafe', async () => {
    if (!dbAvailable) return
    let called = false
    setTypeSafeStub(() => {
      called = true
      throw new Error('stub should not be invoked')
    })
    await prisma.organizationSettings.update({ where: { organizationId: orgId }, data: { aiEnabled: false } })
    await assert.rejects(() => ask({ body: 'x' }), AiDisabledError)
    assert.equal(called, false)
    await prisma.organizationSettings.update({ where: { organizationId: orgId }, data: { aiEnabled: true } })
  })

  it('rejects redacted payloads before TypeSafe', async () => {
    if (!dbAvailable) return
    let called = false
    setTypeSafeStub(() => {
      called = true
      return { q: 0 }
    })
    await assert.rejects(() => ask({ secret: '${KEYCHAIN:FOO}' }), AiRedactionError)
    assert.equal(called, false)
  })

  it('hard-stops when budget exceeded', async () => {
    if (!dbAvailable) return
    await prisma.organizationSettings.update({
      where: { organizationId: orgId },
      data: { aiMonthlyBudgetUsd: 0.000001 },
    })
    await prisma.aiUsageEvent.create({
      data: {
        organizationId: orgId,
        memberId,
        feature: 'skill_pack_risk',
        promptTemplate: 'test',
        promptVersion: '1',
        provider: 'typesafe',
        model: 'stub',
        inputTokens: 0,
        outputTokens: 0,
        costMicros: 100,
        status: 'ok',
        durationMs: 1,
      },
    })
    let called = false
    setTypeSafeStub(() => {
      called = true
      return { q: 0 }
    })
    await assert.rejects(() => ask({ body: 'y' }), AiBudgetExceededError)
    assert.equal(called, false)
    await prisma.organizationSettings.update({
      where: { organizationId: orgId },
      data: { aiMonthlyBudgetUsd: null },
    })
  })

  it('rate limits after member ceiling', async () => {
    if (!dbAvailable) return
    setTypeSafeStub(() => ({ q: 0 }))
    for (let i = 0; i < TYPESAFE_MEMBER_RATE.max; i++) await ask({ body: `n${i}` })
    await assert.rejects(() => ask({ body: 'overflow' }), AiRateLimitedError)
  })

  it('TypeSafe failure becomes AiProviderError and ledgers provider_error', async () => {
    if (!dbAvailable) return
    setTypeSafeStub(() => {
      throw new Error('upstream timeout')
    })
    await assert.rejects(() => ask({ body: 'z' }), AiProviderError)
    const row = await prisma.aiUsageEvent.findFirst({
      where: { organizationId: orgId, status: 'provider_error' },
      orderBy: { createdAt: 'desc' },
    })
    assert.ok(row)
  })

  it('retries a transient failure at most once', async () => {
    if (!dbAvailable) return
    let calls = 0
    setTypeSafeStub(() => {
      calls++
      throw new Error('503 upstream')
    })
    await assert.rejects(() => ask({ body: 'retry' }), AiProviderError)
    assert.equal(calls, 2)
  })

  it('does not retry non-retryable errors (e.g. invalid key)', async () => {
    if (!dbAvailable) return
    let calls = 0
    setTypeSafeStub(() => {
      calls++
      throw Object.assign(new Error('401 invalid api key'), { isRetryable: false })
    })
    await assert.rejects(() => ask({ body: 'no-retry' }), AiProviderError)
    assert.equal(calls, 1)
  })
})
