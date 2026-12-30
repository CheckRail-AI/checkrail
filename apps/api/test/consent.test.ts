import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { prismaBase: db } = await import('../src/db.js')
const { env } = await import('../src/env.js')
const { auth } = await import('../src/auth.js')
const { me } = await import('../src/routes/me.js')
const { signup } = await import('../src/routes/signup.js')
const { issueSignInLink, signInLink } = await import('../src/lib/onboarding.js')
const { signInForm } = await import('../src/lib/sign-in-form.js')

describe('terms and marketing consent', () => {
  const run = Date.now()
  const saved = { selfServeSignup: env.selfServeSignup, openSignup: env.openSignup, deploymentMode: env.deploymentMode }
  const users: string[] = []
  const orgs: string[] = []

  async function newUser(name: string) {
    const email = `${name}-${run}@consent-${run}.example`
    const res = await auth.handler(new Request(await signInLink(email, 600)))
    const user = await db.user.findUniqueOrThrow({ where: { email } })
    users.push(user.id)
    return { id: user.id, cookie: res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') }
  }
  const headers = (cookie: string) => ({ cookie, origin: env.adminOrigin, 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.77' })
  const createOrg = async (cookie: string, slug: string, extra: object = {}) => {
    const res = await signup.request('/v1/signup/organization', {
      method: 'POST',
      headers: headers(cookie),
      body: JSON.stringify({ name: slug, slug: `${slug}-${run}`, domain: `${slug}-${run}.example`, ...extra }),
    })
    const body = (await res.json()) as { organizationId?: string; error?: string }
    if (body.organizationId) orgs.push(body.organizationId)
    return { status: res.status, ...body }
  }
  const consent = async (cookie: string) =>
    ((await (await me.request('/v1/me', { headers: { cookie } })).json()) as { consent: { termsRequired: boolean; marketing: boolean } | null }).consent
  const post = (cookie: string, body: object) => me.request('/v1/me/consent', { method: 'POST', headers: headers(cookie), body: JSON.stringify(body) })
  const join = (userId: string, organizationId: string, role: string) =>
    db.member.create({ data: { id: crypto.randomUUID(), userId, organizationId, role, createdAt: new Date() } })

  before(() => {
    Object.assign(env, { selfServeSignup: true, openSignup: false, deploymentMode: 'cloud' })
  })
  after(async () => {
    Object.assign(env, saved)
    await db.organization.deleteMany({ where: { id: { in: orgs } } })
    await db.user.deleteMany({ where: { id: { in: users } } })
  })

  it('creates no organization without the Terms, and records them for it', async () => {
    const ann = await newUser('ann')
    assert.deepEqual(await consent(ann.cookie), { termsRequired: false, marketing: false })
    assert.deepEqual(await createOrg(ann.cookie, 'one'), { status: 400, error: 'terms_required' })
    assert.equal((await createOrg(ann.cookie, 'one', { acceptTerms: false })).error, 'terms_required')

    const ok = await createOrg(ann.cookie, 'one', { acceptTerms: true })
    assert.equal(ok.status, 201)
    const rows = await db.userConsent.findMany({ where: { userId: ann.id } })
    // An unticked marketing box leaves no consent behind.
    assert.deepEqual(rows.map((r) => [r.kind, r.granted, r.organizationId]), [['terms', true, ok.organizationId]])
    assert.deepEqual(await consent(ann.cookie), { termsRequired: false, marketing: false })
  })

  it('asks everyone who joined another way once, and an owner for each organization', async () => {
    const bob = await newUser('bob')
    const [first, second] = [`org-a-${run}`, `org-b-${run}`]
    for (const id of [first, second]) await db.organization.create({ data: { id, name: id, slug: id, createdAt: new Date() } })
    orgs.push(first, second)
    await join(bob.id, first, 'member')
    assert.equal((await consent(bob.cookie))?.termsRequired, true)
    assert.equal((await post(bob.cookie, { terms: true })).status, 200)
    assert.equal((await consent(bob.cookie))?.termsRequired, false)

    await db.member.deleteMany({ where: { userId: bob.id } })
    await join(bob.id, second, 'owner')
    assert.equal((await consent(bob.cookie))?.termsRequired, true)
    // They saw the wording for someone who binds no organization, or for another one: nothing is recorded.
    assert.equal((await post(bob.cookie, { terms: true })).status, 409)
    assert.equal((await post(bob.cookie, { terms: true, organizationId: first })).status, 409)
    assert.equal((await consent(bob.cookie))?.termsRequired, true)
    assert.equal((await post(bob.cookie, { terms: true, organizationId: second })).status, 200)
    assert.equal((await consent(bob.cookie))?.termsRequired, false)
    assert.equal(await db.userConsent.count({ where: { userId: bob.id, organizationId: second } }), 1)
  })

  it('records a marketing opt-in given while creating an organization', async () => {
    const eve = await newUser('eve')
    const ok = await createOrg(eve.cookie, 'eve', { acceptTerms: true, marketing: true })
    assert.equal(ok.status, 201)
    const rows = await db.userConsent.findMany({ where: { userId: eve.id }, orderBy: { kind: 'asc' } })
    assert.deepEqual(rows.map((r) => [r.kind, r.granted, r.organizationId]), [['marketing_email', true, null], ['terms', true, ok.organizationId]])
    assert.deepEqual(await consent(eve.cookie), { termsRequired: false, marketing: true })
  })

  it('never asks, or takes an answer from, someone on a link passed on by hand', async () => {
    const fay = await newUser('fay')
    const id = `org-fay-${run}`
    await db.organization.create({ data: { id, name: id, slug: id, createdAt: new Date() } })
    orgs.push(id)
    await join(fay.id, id, 'member')
    const { email } = await db.user.findUniqueOrThrow({ where: { id: fay.id } })
    const issued = await issueSignInLink({ id: fay.id, email }, id, { emailEnabled: false })
    const res = await auth.handler(new Request(issued.link!))
    const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    assert.equal(await consent(cookie), null)
    const refused = await post(cookie, { terms: true })
    assert.equal(refused.status, 403)
    assert.equal(((await refused.json()) as { error: string }).error, 'session_scoped')
    assert.equal((await consent(fay.cookie))?.termsRequired, true)
  })

  it('takes marketing opt-in only from a confirmed address, keeps the history, and lets anyone withdraw', async () => {
    const cat = await newUser('cat')
    assert.equal((await me.request('/v1/me/consent', { method: 'POST', headers: { cookie: cat.cookie }, body: '{"marketing":true}' })).status, 403)
    assert.equal((await post('', { marketing: true })).status, 401)
    assert.equal((await post(cat.cookie, {})).status, 400)
    assert.equal((await post(cat.cookie, { terms: false })).status, 400)
    assert.equal((await post(cat.cookie, { marketing: true })).status, 200)
    assert.equal((await consent(cat.cookie))?.marketing, true)

    await db.user.update({ where: { id: cat.id }, data: { emailVerified: false } })
    assert.equal((await post(cat.cookie, { marketing: false })).status, 200)
    assert.equal((await consent(cat.cookie))?.marketing, false)
    assert.equal((await post(cat.cookie, { marketing: true })).status, 403)
    assert.equal(await db.userConsent.count({ where: { userId: cat.id, kind: 'marketing_email' } }), 2)

    // An opt-in and a withdrawal in the same millisecond: the withdrawal counts.
    await db.userConsent.updateMany({ where: { userId: cat.id, kind: 'marketing_email' }, data: { createdAt: new Date() } })
    assert.equal((await consent(cat.cookie))?.marketing, false)
  })

  it('asks for nothing on a self-hosted install', async () => {
    const dan = await newUser('dan')
    const page = () => signInForm({ heading: 'Sign in', intro: '', returnTo: '/', errorReturn: '/', error: '' })
    assert.match(page(), /checkrail\.ai\/privacy/)
    Object.assign(env, { deploymentMode: 'self_hosted' })
    try {
      assert.equal(await consent(dan.cookie), null)
      assert.equal((await post(dan.cookie, { terms: true })).status, 404)
      assert.doesNotMatch(page(), /checkrail\.ai/)
    } finally {
      Object.assign(env, { deploymentMode: 'cloud' })
    }
  })
})
