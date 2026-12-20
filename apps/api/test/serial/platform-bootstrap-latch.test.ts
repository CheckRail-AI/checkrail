import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'

// Runs after the parallel suite (package.json "test"): it empties the whole platformOperator and
// platformBootstrapState tables, which would pull the operator out from under tests in other files.
process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'

const { prismaBase: db } = await import('../../src/db.js')
const { env } = await import('../../src/env.js')
const { auth } = await import('../../src/auth.js')
const { buildApp } = await import('../../src/app.js')
const { grantFirstPlatformOperator, isPlatformBootstrapped } = await import('../../src/lib/platform-bootstrap.js')
const { BOOTSTRAP_SIGN_IN_PREFIX } = await import('../../src/lib/onboarding.js')

describe('platform bootstrap latch (HTTP + Postgres, serial)', () => {
  const run = Date.now()
  const app = buildApp()
  const ids = [0, 1, 2].map((i) => `u-latch-${i}-${run}`)

  before(async () => {
    for (const [i, id] of ids.entries()) {
      await db.user.create({ data: { id, name: `Latch ${i}`, email: `latch-${i}-${run}@latch.test`, emailVerified: true } })
    }
  })

  after(async () => {
    await db.user.deleteMany({ where: { id: { in: ids } } })
  })

  it('persists a one-way bootstrap latch that prevents reopening even if operator count drops to 0', async () => {
    const existingOps = await db.platformOperator.findMany()
    const existingState = await db.platformBootstrapState.findMany()
    try {
      await db.platformOperator.deleteMany()
      await db.platformBootstrapState.deleteMany()

      assert.equal(await isPlatformBootstrapped(), false)

      // Bootstrap sign-in link uses dedicated bootstrap-sign-in: prefix and works only before bootstrap completes.
      const prevMode = env.deploymentMode
      const prevSecret = env.platformBootstrapSecret
      const prevOpen = env.openSignup
      const bootEmail = `boot-op-${run}@latch.test`
      try {
        env.deploymentMode = 'cloud'
        env.platformBootstrapSecret = 's'.repeat(40)
        env.openSignup = false

        const linkRes = await app.request('/v1/bootstrap/sign-in-link', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-platform-bootstrap-secret': 's'.repeat(40),
          },
          body: JSON.stringify({ email: bootEmail }),
        })
        assert.equal(linkRes.status, 200)
        const { url: bootUrl } = (await linkRes.json()) as { url: string }
        const bootstrapRows = await db.verification.count({
          where: { identifier: { startsWith: BOOTSTRAP_SIGN_IN_PREFIX } },
        })
        assert.ok(bootstrapRows >= 1, 'bootstrap link uses dedicated bootstrap-sign-in: prefix')

        // Mint a second link to test that redeeming after bootstrap completes is rejected.
        const staleLinkRes = await app.request('/v1/bootstrap/sign-in-link', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-platform-bootstrap-secret': 's'.repeat(40),
          },
          body: JSON.stringify({ email: `stale-${run}@latch.test` }),
        })
        assert.equal(staleLinkRes.status, 200)
        const { url: staleUrl } = (await staleLinkRes.json()) as { url: string }

        const redeemRes = await auth.handler(new Request(bootUrl))
        assert.equal(redeemRes.status, 302)
        assert.ok(redeemRes.headers.getSetCookie().some((c) => c.includes('session_token')))

        const [g1, g2] = await Promise.all([
          grantFirstPlatformOperator(ids[0]!, 'bootstrap'),
          grantFirstPlatformOperator(ids[1]!, 'bootstrap'),
        ])
        assert.deepEqual([g1, g2].sort(), ['already_bootstrapped', 'granted'])
        assert.equal(await isPlatformBootstrapped(), true)

        // Pre-issued bootstrap link is refused once platform is bootstrapped.
        const staleRedeem = await auth.handler(new Request(staleUrl))
        assert.equal(staleRedeem.status, 302)
        assert.match(staleRedeem.headers.get('location') ?? '', /error=ALREADY_BOOTSTRAPPED/)
        assert.equal(staleRedeem.headers.getSetCookie().some((c) => c.includes('session_token')), false)

        // Deleting every PlatformOperator row MUST NOT reopen bootstrap.
        await db.platformOperator.deleteMany()
        assert.equal(await isPlatformBootstrapped(), true)
        assert.equal(await grantFirstPlatformOperator(ids[2]!, 'bootstrap'), 'already_bootstrapped')

        const res = await app.request('/v1/bootstrap/sign-in-link', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-platform-bootstrap-secret': 's'.repeat(40),
          },
          body: JSON.stringify({ email: `latch-0-${run}@latch.test` }),
        })
        assert.equal(res.status, 409)
        assert.equal(((await res.json()) as { error?: string }).error, 'already_bootstrapped')
      } finally {
        env.deploymentMode = prevMode
        env.platformBootstrapSecret = prevSecret
        env.openSignup = prevOpen
        await db.user.deleteMany({ where: { email: { in: [bootEmail, `stale-${run}@latch.test`] } } })
      }
    } finally {
      await db.platformOperator.deleteMany()
      await db.platformBootstrapState.deleteMany()
      if (existingOps.length) await db.platformOperator.createMany({ data: existingOps })
      if (existingState.length) await db.platformBootstrapState.createMany({ data: existingState })
    }
  })
})
