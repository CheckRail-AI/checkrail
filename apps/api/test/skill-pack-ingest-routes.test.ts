import { strict as assert } from 'node:assert'
import { after, before, beforeEach, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'ci-better-auth-secret-0000000000000000'
process.env.DEVICE_JWT_SECRET ??= 'ci-device-secret-0000000000000000'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'

const { prismaBase: db } = await import('../src/db.js')
const { auth } = await import('../src/auth.js')
const { rateLimitByKey } = await import('../src/middleware/rate-limit.js')
const { marketplace } = await import('../src/routes/marketplace.js')
const { skillPacks } = await import('../src/routes/skill-packs.js')
const { withGitCloneSlot } = await import('../src/skill-pack-ingest/git-clone.js')

describe('skill-packs route hardening (HTTP + Postgres)', () => {
  const run = Date.now()
  const orgId = `org-sp-sec-${run}`
  const packId = `sp-sec-${run}`
  let cookie = ''
  let userId = ''

  before(async () => {
    const signUp = await auth.api.signUpEmail({
      body: { email: `sp-sec-${run}@ingest.test`, password: 'Sup3rSecret!Pass', name: 'SecTester' },
      asResponse: true,
    })
    cookie = signUp.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ')
    userId = ((await signUp.json()) as { user: { id: string } }).user.id
    await db.organization.create({
      data: { id: orgId, name: 'SP Sec Org', slug: `sp-sec-${run}`, createdAt: new Date() },
    })
    await db.member.create({
      data: {
        id: `m-sp-sec-${run}`,
        organizationId: orgId,
        userId,
        role: 'owner',
        createdAt: new Date(),
        active: true,
      },
    })
    await db.session.updateMany({ where: { userId }, data: { activeOrganizationId: orgId } })
    await db.skillPack.create({
      data: {
        id: packId,
        organizationId: orgId,
        slug: `sec-pack-${run}`,
        displayName: 'Sec Pack',
      },
    })
  })

  beforeEach(() => {
    // Keep every test self-contained regardless of execution order or --test-name-pattern.
    rateLimitByKey.buckets.clear()
  })

  after(async () => {
    await db.skillPack.delete({ where: { id: packId } }).catch(() => {})
    await db.organization.delete({ where: { id: orgId } }).catch(() => {})
    await db.user.delete({ where: { id: userId } }).catch(() => {})
  })

  it('rejects oversized uploads with 413 payload_too_large via bodyLimit', async () => {
    const prev = process.env.SKILL_PACK_MAX_BYTES
    process.env.SKILL_PACK_MAX_BYTES = '1024'
    try {
      // Exceeds maxSkillPackBytes (1024) + UPLOAD_MULTIPART_OVERHEAD_BYTES (1 MiB)
      const bigBody = Buffer.alloc(1024 * 1024 + 4096, 0x61)
      const res = await skillPacks.request(`/v1/skill-packs/${packId}/versions/upload`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/octet-stream',
          'x-forwarded-for': '198.51.100.10',
        },
        body: bigBody,
      })
      assert.equal(res.status, 413)
      const json = (await res.json()) as { error?: string }
      assert.equal(json.error, 'payload_too_large')
    } finally {
      if (prev === undefined) delete process.env.SKILL_PACK_MAX_BYTES
      else process.env.SKILL_PACK_MAX_BYTES = prev
    }
  })

  it('rate-limits GET /v1/skill-packs/registry/search and rejects overly long queries', async () => {
    const tooLong = await skillPacks.request(
      `/v1/skill-packs/registry/search?q=${'x'.repeat(201)}`,
      {
        headers: { cookie, 'x-forwarded-for': '198.51.100.20' },
      },
    )
    assert.equal(tooLong.status, 400)

    // 29 more calls fill the 30/min budget (empty query returns [] without hitting upstream).
    for (let i = 0; i < 29; i++) {
      const res = await skillPacks.request('/v1/skill-packs/registry/search?q=', {
        headers: { cookie, 'x-forwarded-for': '198.51.100.20' },
      })
      assert.equal(res.status, 200)
    }

    const limited = await skillPacks.request('/v1/skill-packs/registry/search?q=', {
      headers: { cookie, 'x-forwarded-for': '198.51.100.20' },
    })
    assert.equal(limited.status, 429)
    assert.ok(limited.headers.get('retry-after'))
  })

  it('enforces per-org upload rateLimit BEFORE bodyLimit across distinct client IPs', async () => {
    const prev = process.env.SKILL_PACK_MAX_BYTES
    process.env.SKILL_PACK_MAX_BYTES = '1024'
    try {
      // 30 requests across distinct IPs fill the per-org upload bucket (30/min).
      for (let i = 0; i < 30; i++) {
        const res = await skillPacks.request(`/v1/skill-packs/${packId}/versions/upload`, {
          method: 'POST',
          headers: {
            cookie,
            'x-forwarded-for': `198.51.100.${100 + i}`,
          },
          body: new FormData(),
        })
        assert.equal(res.status, 400)
      }

      // 31st request with an oversized payload still hits 429 BEFORE bodyLimit buffers it.
      const bigBody = Buffer.alloc(1024 * 1024 + 4096, 0x61)
      const limited = await skillPacks.request(`/v1/skill-packs/${packId}/versions/upload`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/octet-stream',
          'x-forwarded-for': '198.51.100.199',
        },
        body: bigBody,
      })
      assert.equal(limited.status, 429)
      assert.ok(limited.headers.get('retry-after'))
    } finally {
      if (prev === undefined) delete process.env.SKILL_PACK_MAX_BYTES
      else process.env.SKILL_PACK_MAX_BYTES = prev
    }
  })

  it('returns 429 git_ingest_busy on /versions/from-git and /v1/marketplace/skills/:slug when clone slot is busy', async () => {
    const prev = process.env.SKILL_PACK_MAX_CONCURRENT_CLONES
    process.env.SKILL_PACK_MAX_CONCURRENT_CLONES = '1'
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve
    })

    const active = withGitCloneSlot(async () => {
      entered()
      await hold
    })
    await enteredPromise

    try {
      // Public IPv4 literal passes assertAllowedGitRepoUrl without DNS, then hits concurrency cap.
      const res = await skillPacks.request(`/v1/skill-packs/${packId}/versions/from-git`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.250',
        },
        body: JSON.stringify({ repoUrl: 'https://1.1.1.1/org/repo.git', ref: 'main' }),
      })
      assert.equal(res.status, 429)
      const json = (await res.json()) as { error?: string }
      assert.equal(json.error, 'git_ingest_busy')
      assert.equal(res.headers.get('retry-after'), '5')

      // Marketplace git skill also returns 429 git_ingest_busy (not 422) when busy.
      const mktRes = await marketplace.request('/v1/marketplace/skills/claude-api', {
        method: 'POST',
        headers: {
          cookie,
          'x-forwarded-for': '198.51.100.251',
        },
      })
      if (mktRes.status !== 404) {
        assert.equal(mktRes.status, 429)
        const mktJson = (await mktRes.json()) as { error?: string }
        assert.equal(mktJson.error, 'git_ingest_busy')
      }
    } finally {
      release()
      await active
      if (prev === undefined) delete process.env.SKILL_PACK_MAX_CONCURRENT_CLONES
      else process.env.SKILL_PACK_MAX_CONCURRENT_CLONES = prev
    }
  })

  it('maps disallowed git URLs to a single generic message and enforces per-org rateLimit on /versions/from-git', async () => {
    const disallowedUrls = [
      'https://127.0.0.1/org/repo.git',
      'https://github.com:8443/org/repo.git',
      'https://does-not-exist-checkrail-test.invalid/org/repo.git',
    ]
    for (let i = 0; i < 15; i++) {
      const repoUrl = disallowedUrls[i % disallowedUrls.length]!
      const res = await skillPacks.request(`/v1/skill-packs/${packId}/versions/from-git`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          'x-forwarded-for': `198.51.100.${30 + i}`,
        },
        body: JSON.stringify({ repoUrl, ref: 'main' }),
      })
      assert.equal(res.status, 422)
      const body = (await res.json()) as { error?: string; detail?: string }
      assert.equal(body.error, 'git_ingest_failed')
      assert.equal(body.detail, 'Invalid or disallowed repository URL')
    }

    // 16th call from a brand-new IP still hits the per-org rateLimitByKey cap (15/min).
    const orgLimited = await skillPacks.request(`/v1/skill-packs/${packId}/versions/from-git`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.99',
      },
      body: JSON.stringify({ repoUrl: 'https://127.0.0.1/org/repo.git', ref: 'main' }),
    })
    assert.equal(orgLimited.status, 429)
    assert.ok(orgLimited.headers.get('retry-after'))
  })
})
