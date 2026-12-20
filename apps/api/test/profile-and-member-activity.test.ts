import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'

const { prismaBase: db } = await import('../src/db.js')
const { env } = await import('../src/env.js')
const { auth } = await import('../src/auth.js')
const { describeUserAgent, me } = await import('../src/routes/me.js')
const { admin } = await import('../src/routes/admin.js')
const { home } = await import('../src/routes/home.js')
const { escapeLikePattern } = await import('../src/analytics/queries.js')

describe('describeUserAgent & escapeLikePattern (unit)', () => {
  it('summarizes common browser and OS combinations', () => {
    assert.equal(
      describeUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'),
      'Chrome on macOS',
    )
    assert.equal(
      describeUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'),
      'Safari on macOS',
    )
    assert.equal(
      describeUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0'),
      'Edge on Windows',
    )
    assert.equal(
      describeUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0'),
      'Firefox on Linux',
    )
    assert.equal(
      describeUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'),
      'Safari on iOS',
    )
    assert.equal(describeUserAgent(null), 'Web browser')
    assert.equal(describeUserAgent(''), 'Web browser')
  })

  it('escapes SQL LIKE wildcards', () => {
    assert.equal(escapeLikePattern('list_issues%100\\a'), 'list\\_issues\\%100\\\\a')
  })
})

describe('profile, org settings, and member activity (HTTP + Postgres)', () => {
  const run = Date.now()
  const orgId = `org-pma-${run}`
  const slug = `pma-${run}`
  const adminEmail = `admin-pma-${run}@acme.test`
  const memberEmail = `member-pma-${run}@acme.test`
  let dbAvailable = false
  let adminUserId = ''
  let memberUserId = ''
  let adminMemberId = ''
  let memberId = ''
  let adminCookie = ''
  let adminSecondCookie = ''
  let memberCookie = ''
  let adminSecondSessionId = ''

  before(async () => {
    try {
      await db.$queryRaw`SELECT 1`
      dbAvailable = true
    } catch {
      console.log('skip: Postgres not available')
      return
    }

    const signUpAdmin = await auth.api.signUpEmail({
      body: { email: adminEmail, password: 'Sup3rSecret!Pass', name: 'Admin Person' },
      asResponse: true,
    })
    adminCookie = signUpAdmin.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    adminUserId = ((await signUpAdmin.json()) as { user: { id: string } }).user.id

    const signInSecond = await auth.api.signInEmail({
      body: { email: adminEmail, password: 'Sup3rSecret!Pass' },
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/130.0.0.0' },
      asResponse: true,
    })
    adminSecondCookie = signInSecond.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')

    const signUpMember = await auth.api.signUpEmail({
      body: { email: memberEmail, password: 'Sup3rSecret!Pass', name: 'Member Person' },
      asResponse: true,
    })
    memberCookie = signUpMember.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    memberUserId = ((await signUpMember.json()) as { user: { id: string } }).user.id

    await db.organization.create({
      data: { id: orgId, name: 'Acme Original', slug, createdAt: new Date() },
    })
    await db.organizationSettings.create({ data: { organizationId: orgId } })

    adminMemberId = `m-adm-${run}`
    memberId = `m-mem-${run}`
    await db.member.createMany({
      data: [
        { id: adminMemberId, organizationId: orgId, userId: adminUserId, role: 'owner', createdAt: new Date(), active: true },
        { id: memberId, organizationId: orgId, userId: memberUserId, role: 'member', createdAt: new Date(), active: true },
      ],
    })
    await db.productRoleAssignment.create({
      data: { organizationId: orgId, memberId: adminMemberId, role: 'admin' },
    })
    await db.session.updateMany({
      where: { userId: { in: [adminUserId, memberUserId] } },
      data: { activeOrganizationId: orgId },
    })

    const sessions = await db.session.findMany({
      where: { userId: adminUserId },
      orderBy: { createdAt: 'asc' },
    })
    adminSecondSessionId = sessions[1]!.id

    const now = Date.now()
    await db.mcpServer.create({
      data: {
        organizationId: orgId,
        slug: 'github',
        name: 'GitHub',
        url: 'https://api.githubcopilot.com/mcp/',
        transport: 'http',
        status: 'enabled',
      },
    })
    await db.invocationEvent.createMany({
      data: [
        {
          organizationId: orgId,
          memberId,
          mcpServerId: 'github',
          toolName: 'list_issues',
          startedAt: new Date(now - 60_000),
          durationMs: 42,
          status: 'ok',
          clientTarget: 'claude',
        },
        {
          organizationId: orgId,
          memberId,
          mcpServerId: 'github',
          toolName: 'delete_repo',
          startedAt: new Date(now - 120_000),
          durationMs: 5,
          status: 'denied',
          clientTarget: 'cursor',
        },
        {
          organizationId: orgId,
          memberId,
          mcpServerId: 'slack',
          toolName: 'post_message',
          startedAt: new Date(now - 180_000),
          durationMs: 88,
          status: 'not_linked',
          clientTarget: 'claude',
        },
        {
          organizationId: orgId,
          memberId: adminMemberId,
          mcpServerId: 'github',
          toolName: 'admin_only_tool',
          startedAt: new Date(now - 30_000),
          durationMs: 12,
          status: 'ok',
          clientTarget: 'cursor',
        },
      ],
    })
    await db.auditLog.create({
      data: {
        organizationId: orgId,
        actorMemberId: memberId,
        actorUserId: memberUserId,
        action: 'agent_client.refused',
        targetType: 'agent_client',
        targetId: `entry-${run}`,
        createdAt: new Date(now - 90_000),
      },
    })
  })

  after(async () => {
    if (!dbAvailable) return
    await db.invocationEvent.deleteMany({ where: { organizationId: orgId } })
    await db.auditLog.deleteMany({ where: { organizationId: orgId } })
    await db.mcpServer.deleteMany({ where: { organizationId: orgId } })
    await db.organization.deleteMany({ where: { id: orgId } })
    await db.user.deleteMany({ where: { id: { in: [adminUserId, memberUserId].filter(Boolean) } } })
  })

  it('serves profile without exposing session tokens and updates display name', async () => {
    if (!dbAvailable) return
    const res = await me.request('/v1/me/profile', { headers: { cookie: adminCookie } })
    assert.equal(res.status, 200)
    const raw = await res.text()
    assert.equal(raw.includes('"token"'), false)
    const body = JSON.parse(raw) as {
      user: { name: string; email: string }
      sessions: { id: string; current: boolean; browser: string }[]
      memberships: { organizationId: string; productRoles: string[]; current: boolean }[]
    }
    assert.equal(body.user.email, adminEmail)
    assert.equal(body.sessions.length, 2)
    assert.equal(body.sessions.filter((s) => s.current).length, 1)
    assert.equal(body.memberships[0]?.organizationId, orgId)
    assert.ok(body.memberships[0]?.productRoles.includes('admin'))

    // Missing Origin is rejected on mutation
    const noOrigin = await me.request('/v1/me/profile', {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Hacker' }),
    })
    assert.equal(noOrigin.status, 403)

    const updated = await me.request('/v1/me/profile', {
      method: 'PATCH',
      headers: { cookie: adminCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Admin Updated' }),
    })
    assert.equal(updated.status, 200)
    assert.equal(((await updated.json()) as { user: { name: string } }).user.name, 'Admin Updated')
  })

  it('refuses revoking current or another user session, and revokes secondary own session', async () => {
    if (!dbAvailable) return
    const profRes = await me.request('/v1/me/profile', { headers: { cookie: adminCookie } })
    const prof = (await profRes.json()) as { sessions: { id: string; current: boolean }[] }
    const currentId = prof.sessions.find((s) => s.current)!.id

    const selfRevoke = await me.request(`/v1/me/sessions/${currentId}/revoke`, {
      method: 'POST',
      headers: { cookie: adminCookie, origin: env.adminOrigin },
    })
    assert.equal(selfRevoke.status, 400)

    const crossRevoke = await me.request(`/v1/me/sessions/${adminSecondSessionId}/revoke`, {
      method: 'POST',
      headers: { cookie: memberCookie, origin: env.adminOrigin },
    })
    assert.equal(crossRevoke.status, 404)

    const okRevoke = await me.request(`/v1/me/sessions/${adminSecondSessionId}/revoke`, {
      method: 'POST',
      headers: { cookie: adminCookie, origin: env.adminOrigin },
    })
    assert.equal(okRevoke.status, 200)

    // Revoked cookie no longer authenticates
    const afterRevoke = await me.request('/v1/me/profile', { headers: { cookie: adminSecondCookie } })
    assert.equal(afterRevoke.status, 401)
  })

  it('updates organization name with audit trail and clears privacyPolicyUrl', async () => {
    if (!dbAvailable) return
    const forbidden = await admin.request('/v1/organization', {
      method: 'PATCH',
      headers: { cookie: memberCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Nope' }),
    })
    assert.equal(forbidden.status, 403)

    const renameRes = await admin.request('/v1/organization', {
      method: 'PATCH',
      headers: { cookie: adminCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Acme Renamed' }),
    })
    assert.equal(renameRes.status, 200)
    assert.equal(((await renameRes.json()) as { organization: { name: string } }).organization.name, 'Acme Renamed')

    const auditRow = await db.auditLog.findFirst({
      where: { organizationId: orgId, action: 'organization.update' },
    })
    assert.ok(auditRow)

    const clearPrivacy = await admin.request('/v1/organization-settings', {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ privacyPolicyUrl: '' }),
    })
    assert.equal(clearPrivacy.status, 200)
    assert.equal(((await clearPrivacy.json()) as { settings: { privacyPolicyUrl: string | null } }).settings.privacyPolicyUrl, null)

    const getSettings = await admin.request('/v1/organization-settings', { headers: { cookie: adminCookie } })
    assert.equal(getSettings.status, 200)
    const gsBody = (await getSettings.json()) as { organization: { name: string; slug: string; mcpUrl: string }; maxRetentionDays: number }
    assert.equal(gsBody.organization.name, 'Acme Renamed')
    assert.equal(gsBody.organization.slug, slug)
    assert.ok(gsBody.organization.mcpUrl.endsWith('/v1/mcp'))
    assert.ok(gsBody.maxRetentionDays >= 30)
  })

  it('paginates, searches, and filters member activity without leaking other members', async () => {
    if (!dbAvailable) return
    const page1Res = await home.request('/v1/me/activity?preset=7d&limit=2&offset=0', {
      headers: { cookie: memberCookie },
    })
    assert.equal(page1Res.status, 200)
    const page1 = (await page1Res.json()) as {
      rows: { toolName: string | null; outcome: string }[]
      total: number
      facets: { connectors: { slug: string; name: string }[]; aiTools: { client: string; name: string }[] }
    }
    assert.equal(page1.total, 4)
    assert.equal(page1.rows.length, 2)
    assert.equal(page1.rows[0]?.toolName, 'list_issues')
    assert.equal(page1.rows[1]?.outcome, 'not_approved')
    assert.ok(page1.facets.connectors.some((c) => c.slug === 'github' && c.name === 'GitHub'))

    // Literal underscore search matches `list_issues` only, not `admin_only_tool` or `delete_repo`
    const searchRes = await home.request('/v1/me/activity?preset=7d&q=list_issues', {
      headers: { cookie: memberCookie },
    })
    const searchBody = (await searchRes.json()) as { total: number; rows: { toolName: string | null }[] }
    assert.equal(searchBody.total, 1)
    assert.equal(searchBody.rows[0]?.toolName, 'list_issues')

    // Never leaks adminMemberId's `admin_only_tool`
    const adminLeakRes = await home.request('/v1/me/activity?preset=7d&q=admin_only_tool', {
      headers: { cookie: memberCookie },
    })
    const adminLeakBody = (await adminLeakRes.json()) as { total: number }
    assert.equal(adminLeakBody.total, 0)

    // Outcome filter + server filter
    const deniedRes = await home.request('/v1/me/activity?preset=7d&outcome=denied&mcpServerId=github', {
      headers: { cookie: memberCookie },
    })
    const deniedBody = (await deniedRes.json()) as { total: number; rows: { toolName: string | null; outcome: string }[] }
    assert.equal(deniedBody.total, 1)
    assert.equal(deniedBody.rows[0]?.toolName, 'delete_repo')
  })
})
