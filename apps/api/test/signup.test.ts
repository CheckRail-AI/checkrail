import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { prismaBase: db } = await import('../src/db.js')
const { env } = await import('../src/env.js')
const { auth } = await import('../src/auth.js')
const { me } = await import('../src/routes/me.js')
const { home } = await import('../src/routes/home.js')
const { signup } = await import('../src/routes/signup.js')
const lib = await import('../src/lib/org-domain.js')
const { signInLink } = await import('../src/lib/onboarding.js')

describe('org domain helpers', () => {
  it('normalizes what people type and rejects what is not a domain', () => {
    assert.equal(lib.normalizeDomain('https://www.Acme.com/about'), 'acme.com')
    assert.equal(lib.normalizeDomain('acme'), null)
    assert.equal(lib.normalizeDomain('a b.com'), null)
    assert.deepEqual(lib.splitDomainInput('acme.com, acme.co.uk\nacme.de; '), ['acme.com', 'acme.co.uk', 'acme.de'])
    assert.deepEqual(lib.domainAndParents('eu.acme.com'), ['eu.acme.com', 'acme.com'])
    assert.equal(lib.isFreeMailDomain('gmail.com'), true)
    assert.equal(lib.isReservedOrgSlug('admin'), true)
    assert.equal(lib.isReservedOrgSlug('checkrail'), true)
    assert.equal(lib.isReservedOrgSlug('checkrail-cloud'), true)
    assert.equal(lib.isReservedOrgSlug('acme'), false)
  })

  it('checks the TXT record, chunked or not, and treats a failed lookup as absent', async () => {
    const { host, value } = lib.domainRecord('acme.com', 'tok')
    assert.equal(host, '_checkrail-verify.acme.com')
    assert.equal(await lib.dnsHasRecord('acme.com', 'tok', async (h) => (h === host ? [['checkrail-verify=', 'tok']] : [])), true)
    assert.equal(await lib.dnsHasRecord('acme.com', 'tok', async () => [['checkrail-verify=other']]), false)
    assert.equal(await lib.dnsHasRecord('acme.com', 'tok', async () => { throw new Error('ENOTFOUND') }), false)
    assert.ok(value.endsWith('=tok'))
  })
})

// Self-serve sign-up: anyone may start an org after confirming their email; a verified domain has one owner.
describe('self-serve sign-up (HTTP + Postgres)', () => {
  const run = Date.now()
  const domain = `acme-${run}.example`
  const saved = { selfServeSignup: env.selfServeSignup, openSignup: env.openSignup }
  const userIds: string[] = []
  const orgIds: string[] = []
  let annCookie = ''

  // No passwords: a new account comes from following an email sign-in link.
  async function newUser(email: string) {
    const res = await auth.handler(new Request(await signInLink(email, 600)))
    assert.equal(res.status, 302, `sign-in link for ${email}`)
    assert.doesNotMatch(res.headers.get('location') ?? '', /error=/)
    const user = await db.user.findUniqueOrThrow({ where: { email } })
    assert.equal(user.emailVerified, true)
    userIds.push(user.id)
    return { id: user.id, cookie: res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') }
  }
  let reqSeq = 0
  const call = (cookie: string, method: string, path: string, body?: unknown) =>
    signup.request(path, {
      method,
      headers: { cookie, origin: env.adminOrigin, 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${++reqSeq}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const create = async (cookie: string, body: Record<string, unknown>) => {
    const res = await call(cookie, 'POST', '/v1/signup/organization', { acceptTerms: true, ...body })
    const json = (await res.json()) as { organizationId?: string; record?: { host: string; value: string }; error?: string }
    if (json.organizationId) orgIds.push(json.organizationId)
    return { status: res.status, ...json }
  }

  before(() => {
    // Production shape: self-serve on, the dev escape hatch off.
    Object.assign(env, { selfServeSignup: true, openSignup: false })
  })
  after(async () => {
    lib.setDnsResolver(null)
    Object.assign(env, saved)
    await db.ssoProvider.deleteMany({ where: { id: `sso-${run}` } })
    await db.organization.deleteMany({ where: { id: { in: orgIds } } })
    await db.user.deleteMany({ where: { id: { in: userIds } } })
  })

  it('refuses a new account from an email link when sign-up is invite-only', async () => {
    Object.assign(env, { selfServeSignup: false })
    try {
      const res = await auth.handler(new Request(await signInLink(`nobody-${run}@${domain}`, 600)))
      assert.equal(res.status, 302)
      assert.match(res.headers.get('location') ?? '', /error=invitation_required/)
      assert.equal(await db.user.findUnique({ where: { email: `nobody-${run}@${domain}` } }), null)
    } finally {
      Object.assign(env, { selfServeSignup: true })
    }
  })

  it('takes no invitation to sign up, and an email link confirms the address to create an org', async () => {
    const u = await newUser(`ann-${run}@gmail.com`)
    annCookie = u.cookie
    // A free-mail address has to name the company domain, and reserved slugs are refused.
    assert.equal((await create(u.cookie, { name: 'Acme', slug: `acme-${run}` })).error, 'domain_required')
    assert.equal((await create(u.cookie, { name: 'Acme', slug: `acme-${run}`, domain: 'gmail.com' })).error, 'free_mail_domain')
    assert.equal((await create(u.cookie, { name: 'Admin', slug: 'admin', domain })).error, 'slug_reserved')
    assert.equal((await create(u.cookie, { name: 'CheckRail', slug: 'checkrail-corp', domain })).error, 'slug_reserved')

    const ok = await create(u.cookie, { name: 'Acme', slug: `acme-${run}`, domain: `https://${domain}/` })
    assert.equal(ok.status, 201)
    const [settings, commercial, member] = await Promise.all([
      db.organizationSettings.findUniqueOrThrow({ where: { organizationId: ok.organizationId! } }),
      db.organizationCommercial.findUniqueOrThrow({ where: { organizationId: ok.organizationId! } }),
      db.member.findFirstOrThrow({ where: { organizationId: ok.organizationId!, userId: u.id } }),
    ])
    assert.equal(settings.domain, domain)
    assert.equal(settings.verifiedDomain, null)
    assert.deepEqual(ok.record, lib.domainRecord(domain, settings.domainToken!))
    assert.equal(commercial.planTier, 'trial')
    assert.equal(member.role, 'owner')

    // Signed-in user in an active org still sees canCreateOrganization when self-serve is on.
    const meRes = await me.request('/v1/me', { headers: { cookie: u.cookie } })
    assert.equal(meRes.status, 200)
    assert.equal(((await meRes.json()) as { canCreateOrganization?: boolean }).canCreateOrganization, true)

    // Unverified domain appears as an unfinished step on Get started, with its TXT record.
    const ob1 = await me.request('/v1/me/onboarding', { headers: { cookie: u.cookie } })
    assert.equal(ob1.status, 200)
    const body1 = (await ob1.json()) as {
      domainRecord: { domain: string; host: string; value: string } | null
      steps: Record<string, { done: boolean; note: string | null }>
    }
    assert.equal(body1.steps.domain?.done, false)
    assert.deepEqual(body1.domainRecord, { domain, ...ok.record! })
  })

  it('lets a second org claim an unverified domain, but not a verified one or its subdomain', async () => {
    const bob = await newUser(`bob-${run}@${domain}`)
    await db.user.update({ where: { id: bob.id }, data: { emailVerified: true } })
    // Work email: the domain defaults to the email's.
    const second = await create(bob.cookie, { name: 'Acme Two', slug: `acme2-${run}` })
    assert.equal(second.status, 201)
    assert.equal((await db.organizationSettings.findUniqueOrThrow({ where: { organizationId: second.organizationId! } })).domain, domain)

    await db.organizationSettings.update({ where: { organizationId: orgIds[0]! }, data: { verifiedDomain: domain } })
    // Once verified, the Get started domain step ticks done and clears the pending record.
    const ob2 = await me.request('/v1/me/onboarding', { headers: { cookie: annCookie } })
    assert.equal(ob2.status, 200)
    const body2 = (await ob2.json()) as {
      domainRecord: unknown
      steps: Record<string, { done: boolean; note: string | null }>
    }
    assert.equal(body2.steps.domain?.done, true)
    assert.equal(body2.steps.domain?.note, `${domain} verified`)
    assert.equal(body2.domainRecord, null)
    const cat = await newUser(`cat-${run}@gmail.com`)
    await db.user.update({ where: { id: cat.id }, data: { emailVerified: true } })
    assert.equal((await create(cat.cookie, { name: 'Acme Three', slug: `acme3-${run}`, domain })).error, 'domain_owned')
    assert.equal((await create(cat.cookie, { name: 'Acme EU', slug: `acmeeu-${run}`, domain: `eu.${domain}` })).error, 'domain_owned')

    const req = await call(cat.cookie, 'POST', '/v1/signup/request-access', { domain })
    assert.equal(req.status, 202)
    assert.ok(await db.auditLog.findFirst({ where: { organizationId: orgIds[0]!, action: 'organization.access_request' } }))
    // The second org's admin cannot move its claim onto the verified domain either.
    assert.equal((await call(bob.cookie, 'PUT', '/v1/organization-domain', { domain })).status, 409)
  })

  it('treats a verified subdomain or a verified SSO provider as the owner too', async () => {
    const eve = await newUser(`eve-${run}@gmail.com`)
    await db.user.update({ where: { id: eve.id }, data: { emailVerified: true } })
    // Org 0 has verified a subdomain: the parent is taken as well.
    await db.organizationSettings.update({ where: { organizationId: orgIds[0]! }, data: { verifiedDomain: `eu.sub-${run}.example` } })
    assert.equal((await create(eve.cookie, { name: 'Sub', slug: `sub-${run}`, domain: `sub-${run}.example` })).error, 'domain_owned')
    await db.organizationSettings.update({ where: { organizationId: orgIds[0]! }, data: { verifiedDomain: domain } })
    // Another org signs this domain in with verified SSO: same owner rule.
    await db.ssoProvider.create({
      data: { id: `sso-${run}`, issuer: 'https://idp.example', providerId: `p-${run}`, organizationId: orgIds[0]!, domain: `sso-${run}.example`, domainVerified: true },
    })
    assert.equal((await create(eve.cookie, { name: 'Sso', slug: `sso-${run}`, domain: `sso-${run}.example` })).error, 'domain_owned')
    assert.equal(await lib.domainOwner(db, `sso-${run}.example`, orgIds[0]!), null, 'the owner itself is not in conflict')
  })

  it('gives one trial per account: a second org from the same owner starts on Free', async () => {
    const second = await create(annCookie, { name: 'Acme Labs', slug: `acmelabs-${run}`, domain: `labs-${run}.example` })
    assert.equal(second.status, 201)
    assert.equal((second as { trial?: boolean }).trial, false)
    const c = await db.organizationCommercial.findUniqueOrThrow({ where: { organizationId: second.organizationId! } })
    assert.deepEqual([c.planTier, c.seatLimit, c.status, c.trialEndsAt], ['free', 5, 'active', null])
  })

  it('lets an admin rename the org but not change its ID', async () => {
    const update = (data: Record<string, string>) =>
      auth.handler(
        new Request(`${env.betterAuthUrl}/api/auth/organization/update`, {
          method: 'POST',
          headers: { cookie: annCookie, origin: env.adminOrigin, 'content-type': 'application/json' },
          body: JSON.stringify({ organizationId: orgIds[0], data }),
        }),
      )
    const blocked = await update({ slug: 'admin' })
    assert.equal(blocked.status, 403)
    assert.equal(((await blocked.json()) as { code?: string }).code, 'SLUG_CHANGE_FORBIDDEN')
    assert.equal((await update({ name: 'Acme Renamed' })).status, 200)
    assert.equal((await db.organization.findUniqueOrThrow({ where: { id: orgIds[0]! } })).name, 'Acme Renamed')
  })

  it('refuses org creation over HTTP outside the sign-up flow', async () => {
    const dan = await newUser(`dan-${run}@gmail.com`)
    const res = await auth.handler(
      new Request(`${env.betterAuthUrl}/api/auth/organization/create`, {
        method: 'POST',
        headers: { cookie: dan.cookie, origin: env.adminOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Sneaky', slug: `sneaky-${run}` }),
      }),
    )
    assert.equal(res.status, 403)
    assert.equal(((await res.json()) as { code?: string }).code, 'USE_SIGNUP_FLOW')
  })

  it('releases an unverified claim once the trial period has passed', async () => {
    const oldDate = new Date(Date.now() - 31 * 86_400_000)
    await db.organization.update({ where: { id: orgIds[1]! }, data: { createdAt: oldDate } })
    await db.organizationDomain.updateMany({ where: { organizationId: orgIds[1]! }, data: { createdAt: oldDate } })
    await lib.expireUnverifiedDomains(db)
    assert.equal((await db.organizationSettings.findUniqueOrThrow({ where: { organizationId: orgIds[1]! } })).domain, null)
    assert.equal(await db.organizationDomain.count({ where: { organizationId: orgIds[1]! } }), 0)
    assert.equal((await db.organizationSettings.findUniqueOrThrow({ where: { organizationId: orgIds[0]! } })).verifiedDomain, domain)
  })

  it('counts Google Workspace on a verified domain as company sign-in, and lets an admin skip steps and hide Home sections', async () => {
    const dom = `gws-${run}.example`
    const u = await newUser(`gws-${run}@${dom}`)
    const org = (await create(u.cookie, { name: 'Gws', slug: `gws-${run}` })).organizationId!
    const steps = async () => {
      const res = await me.request('/v1/me/onboarding', { headers: { cookie: u.cookie } })
      return ((await res.json()) as { steps: Record<string, { done: boolean; skipped?: boolean; note: string | null }> }).steps
    }
    const put = (path: string, body: unknown, cookie = u.cookie) =>
      me.request(path, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const idToken = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
    const account = await db.account.create({
      data: { id: `gws-${run}`, accountId: `g-${run}`, providerId: 'google', userId: u.id, idToken: idToken({ hd: dom }) },
    })

    assert.equal((await steps()).sso!.done, false, 'the domain is not verified yet')
    await db.organizationDomain.updateMany({ where: { organizationId: org }, data: { verifiedDomain: dom, verifiedAt: new Date() } })
    assert.deepEqual((await steps()).sso, { done: true, skipped: false, note: `Signed in with Google Workspace at ${dom}` })
    const homeData = async () =>
      (await (await home.request('/v1/home', { headers: { cookie: u.cookie } })).json()) as {
        members: { sso: string | null }
        week: { calls: number; denied: number; people: number }
      }
    assert.equal((await homeData()).members.sso, 'Google Workspace')
    await db.account.update({ where: { id: account.id }, data: { idToken: idToken({}) } })
    assert.equal((await steps()).sso!.done, false, 'a personal Google account on a work address does not count')

    // Skips are the org's, and only for the optional steps.
    assert.equal((await put('/v1/me/onboarding/steps/connector', { skipped: true })).status, 400)
    assert.equal((await put('/v1/me/onboarding/steps/team', { skipped: true })).status, 200)
    assert.equal((await put('/v1/me/onboarding/steps/sso', { skipped: true })).status, 200)
    assert.equal((await put('/v1/me/onboarding/steps/team', { skipped: false })).status, 200)
    const after = await steps()
    assert.deepEqual([after.sso!.skipped, after.team!.skipped], [true, false])

    // Hidden Home sections are the Member's own; a plain Member cannot skip the org's steps.
    const mate = await newUser(`mate-${run}@${dom}`)
    await db.member.create({ data: { id: `mate-${run}`, organizationId: org, userId: mate.id, role: 'member', createdAt: new Date() } })
    assert.equal((await put('/v1/me/onboarding/steps/team', { skipped: true }, mate.cookie)).status, 403)
    assert.equal((await put('/v1/me/home', { hidden: ['nope'] })).status, 400)
    assert.equal((await put('/v1/me/home', { hidden: ['guide'] })).status, 200)
    const hidden = async (cookie: string) =>
      ((await (await me.request('/v1/me', { headers: { cookie } })).json()) as { homeHidden: string[] }).homeHidden
    assert.deepEqual(await hidden(u.cookie), ['guide'])
    assert.deepEqual(await hidden(mate.cookie), [])

    // Home's week: every call counted, people once each, nothing older than 7 days.
    const [owner] = await db.member.findMany({ where: { organizationId: org, userId: u.id } })
    const event = (memberId: string, status: string, daysAgo: number) => ({
      organizationId: org, memberId, mcpServerId: 'github', toolName: 't', durationMs: 1, status, startedAt: new Date(Date.now() - daysAgo * 86_400_000),
    })
    await db.invocationEvent.createMany({
      data: [event(owner!.id, 'ok', 1), event(owner!.id, 'denied', 6), event(`mate-${run}`, 'ok', 2), event(`mate-${run}`, 'denied', 8)],
    })
    assert.deepEqual((await homeData()).week, { calls: 3, denied: 1, people: 2 })
    await db.invocationEvent.deleteMany({ where: { organizationId: org } })

    // A team of two is done when both have connected, not at three.
    const client = await db.mcpOAuthClient.create({ data: { clientId: `gws-${run}`, clientName: 'Test', redirectUris: [] } })
    try {
      const grant = (memberId: string) =>
        db.mcpClientGrant.create({
          data: { organizationId: org, memberId, oauthClientId: client.clientId, kind: 'gateway', resource: 'r', expiresAt: new Date(Date.now() + 60_000) },
        })
      await grant(owner!.id)
      assert.equal((await steps()).team!.done, false)
      await grant(`mate-${run}`)
      assert.equal((await steps()).team!.done, true)
    } finally {
      await db.mcpClientGrant.deleteMany({ where: { organizationId: org } })
      await db.mcpOAuthClient.delete({ where: { clientId: client.clientId } })
    }
  })

  it('adds multiple domains, verifies them individually or all at once, and handles removal', async () => {
    const u = await newUser(`multi-${run}@gmail.com`)
    const d1 = `multi1-${run}.example`
    const d2 = `multi2-${run}.example`
    const d3 = `multi3-${run}.example`
    const d4 = `multi4-${run}.example`

    // Can claim multiple comma-separated domains at org creation.
    const created = await create(u.cookie, { name: 'Multi Corp', slug: `multi-${run}`, domain: `${d1}, ${d2}` })
    assert.equal(created.status, 201)

    // Onboarding shows both pending records until verified.
    const ob = await me.request('/v1/me/onboarding', { headers: { cookie: u.cookie } })
    assert.equal(ob.status, 200)
    const obBody = (await ob.json()) as { domainRecords: { domain: string }[]; steps: { domain?: { done: boolean } } }
    assert.equal(obBody.steps.domain?.done, false)
    assert.deepEqual(obBody.domainRecords.map((r) => r.domain), [d1, d2])

    // Add more domains via POST (comma-separated and deduplicated).
    const addRes = await call(u.cookie, 'POST', '/v1/organization-domain', { domain: `${d3}, ${d4}, ${d3}` })
    assert.equal(addRes.status, 201)
    const addedState = (await addRes.json()) as { domains: { id: string; domain: string; verified: boolean; record: { host: string; value: string } | null }[] }
    assert.deepEqual(addedState.domains.map((d) => d.domain), [d1, d2, d3, d4])

    // Duplicate in the same org is refused with 409 domain_exists.
    const dupRes = await call(u.cookie, 'POST', '/v1/organization-domain', { domain: d1 })
    assert.equal(dupRes.status, 409)
    assert.equal(((await dupRes.json()) as { error: string }).error, 'domain_exists')

    // Mock DNS TXT records dynamically.
    const published = new Map<string, string>()
    lib.setDnsResolver(async (host) => (published.has(host) ? [[published.get(host)!]] : []))
    try {
      const byName = new Map(addedState.domains.map((d) => [d.domain, d]))

      // Verify-all when nothing is published yet fails with 400 and lists all failed domains.
      const noneRes = await call(u.cookie, 'POST', '/v1/organization-domain/verify', {})
      assert.equal(noneRes.status, 400)
      const noneBody = (await noneRes.json()) as { error: string; failed: { domain: string }[] }
      assert.equal(noneBody.error, 'record_not_found')
      assert.equal(noneBody.failed.length, 4)

      // Publish d1 only and verify it individually by domainId.
      published.set(byName.get(d1)!.record!.host, byName.get(d1)!.record!.value)
      const oneRes = await call(u.cookie, 'POST', '/v1/organization-domain/verify', { domainId: byName.get(d1)!.id })
      assert.equal(oneRes.status, 200)
      const oneBody = (await oneRes.json()) as { verifiedNow: string[]; failed: unknown[]; allVerified: boolean }
      assert.deepEqual(oneBody.verifiedNow, [d1])
      assert.equal(oneBody.allVerified, false)

      // Publish d2 and d3 (not d4), then verify-all: verifies d2 & d3 and reports d4 still pending.
      published.set(byName.get(d2)!.record!.host, byName.get(d2)!.record!.value)
      published.set(byName.get(d3)!.record!.host, byName.get(d3)!.record!.value)
      const partialRes = await call(u.cookie, 'POST', '/v1/organization-domain/verify', {})
      assert.equal(partialRes.status, 200)
      const partialBody = (await partialRes.json()) as {
        verifiedNow: string[]
        failed: { domain: string; error: string }[]
        allVerified: boolean
      }
      assert.deepEqual(partialBody.verifiedNow.sort(), [d2, d3])
      assert.deepEqual(partialBody.failed.map((f) => f.domain), [d4])
      assert.equal(partialBody.allVerified, false)

      // Secondary verified domain blocks another org from claiming it.
      assert.equal(await lib.domainOwner(db, d2), created.organizationId)
      assert.equal(await lib.domainOwner(db, `sub.${d3}`), created.organizationId)

      // Publish d4 and verify-all: finishes verification.
      published.set(byName.get(d4)!.record!.host, byName.get(d4)!.record!.value)
      const finalRes = await call(u.cookie, 'POST', '/v1/organization-domain/verify', {})
      assert.equal(finalRes.status, 200)
      const finalBody = (await finalRes.json()) as { verifiedNow: string[]; failed: unknown[]; allVerified: boolean }
      assert.deepEqual(finalBody.verifiedNow, [d4])
      assert.equal(finalBody.failed.length, 0)
      assert.equal(finalBody.allVerified, true)

      // Enable auto-join, then remove domains one by one; removing the last verified domain turns auto-join off.
      const ajOn = await call(u.cookie, 'PUT', '/v1/organization-domain/auto-join', { enabled: true })
      assert.equal(ajOn.status, 200)
      assert.equal(((await ajOn.json()) as { autoJoin: boolean }).autoJoin, true)

      for (const name of [d1, d2, d3]) {
        const del = await call(u.cookie, 'DELETE', `/v1/organization-domain/${byName.get(name)!.id}`)
        assert.equal(del.status, 200)
        assert.equal(((await del.json()) as { autoJoin: boolean }).autoJoin, true)
      }
      // Removing the last verified domain releases ownership and disables auto-join.
      const delLast = await call(u.cookie, 'DELETE', `/v1/organization-domain/${byName.get(d4)!.id}`)
      assert.equal(delLast.status, 200)
      const afterLast = (await delLast.json()) as { domains: unknown[]; verified: boolean; autoJoin: boolean }
      assert.equal(afterLast.domains.length, 0)
      assert.equal(afterLast.verified, false)
      assert.equal(afterLast.autoJoin, false)
      assert.equal(await lib.domainOwner(db, d4), null)
    } finally {
      lib.setDnsResolver(null)
    }
  })

  it('verifies and removes legacy organizationSettings-only claims, and keeps fresh claims on older orgs', async () => {
    const u = await newUser(`legacy-${run}@gmail.com`)
    const legacyDom = `legacy-${run}.example`
    const legacyDel = `legacydel-${run}.example`
    const freshDom = `fresh-${run}.example`

    const created = await create(u.cookie, { name: 'Legacy Corp', slug: `legacy-${run}`, domain: legacyDom })
    assert.equal(created.status, 201)
    const orgId = created.organizationId!

    // Simulate a legacy-only claim (present only in organizationSettings, not in organizationDomain).
    await db.organizationDomain.deleteMany({ where: { organizationId: orgId } })
    const legacyToken = lib.newDomainToken()
    await db.organizationSettings.update({
      where: { organizationId: orgId },
      data: { domain: legacyDom, domainToken: legacyToken, verifiedDomain: null },
    })

    // GET surfaces id: 'legacy', and verifying with { domainId: 'legacy' } succeeds.
    const stateRes = await call(u.cookie, 'GET', '/v1/organization-domain')
    assert.equal(stateRes.status, 200)
    const stateBody = (await stateRes.json()) as { domains: { id: string; domain: string; verified: boolean; record: { host: string; value: string } | null }[] }
    assert.equal(stateBody.domains.length, 1)
    assert.equal(stateBody.domains[0]!.id, 'legacy')

    const { host, value } = lib.domainRecord(legacyDom, legacyToken)
    lib.setDnsResolver(async (h) => (h === host ? [[value]] : []))
    try {
      const verifyLegacy = await call(u.cookie, 'POST', '/v1/organization-domain/verify', { domainId: 'legacy' })
      assert.equal(verifyLegacy.status, 200)
      const verifiedBody = (await verifyLegacy.json()) as { verifiedNow: string[]; domains: { domain: string; verified: boolean }[] }
      assert.deepEqual(verifiedBody.verifiedNow, [legacyDom])
      assert.equal(verifiedBody.domains[0]!.verified, true)
    } finally {
      lib.setDnsResolver(null)
    }

    // Removing a legacy-only claim via DELETE /v1/organization-domain/legacy clears it.
    await db.organizationDomain.deleteMany({ where: { organizationId: orgId } })
    await db.organizationSettings.update({
      where: { organizationId: orgId },
      data: { domain: legacyDel, domainToken: lib.newDomainToken(), verifiedDomain: null },
    })
    const delLegacy = await call(u.cookie, 'DELETE', '/v1/organization-domain/legacy')
    assert.equal(delLegacy.status, 200)
    assert.equal(((await delLegacy.json()) as { domains: unknown[] }).domains.length, 0)
    assert.equal((await db.organizationSettings.findUniqueOrThrow({ where: { organizationId: orgId } })).domain, null)

    // An org older than 30 days adding a fresh unverified domain must NOT have it expired.
    await db.organization.update({ where: { id: orgId }, data: { createdAt: new Date(Date.now() - 45 * 86_400_000) } })
    const addFresh = await call(u.cookie, 'POST', '/v1/organization-domain', { domain: freshDom })
    assert.equal(addFresh.status, 201)
    await lib.expireUnverifiedDomains(db)
    assert.equal(await db.organizationDomain.count({ where: { organizationId: orgId, domain: freshDom } }), 1)
    assert.equal((await db.organizationSettings.findUniqueOrThrow({ where: { organizationId: orgId } })).domain, freshDom)
  })
})
