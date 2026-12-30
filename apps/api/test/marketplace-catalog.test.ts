import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.CHECKRAIL_OPEN_SIGNUP = '1' // the route test's editor signs up like any user

const { CATEGORIES, CONNECTORS, SKILLS, curatedPin, curatedSkill, curatedSkillPin } = await import('../src/marketplace/catalog.js')
const { connectorDraftInput } = await import('../src/lib/connector-review.js')
const { buildPackArchiveFromDir, parseSkillMeta } = await import('../src/skill-pack-ingest/index.js')
const { buildConnectorRiskReport, buildSkillPackRiskReport } = await import('../src/review/risk-report.js')
const { deployableConnectors } = await import('../src/routes/marketplace.js')

it('every catalog connector is a valid Add connector draft', () => {
  for (const c of deployableConnectors('https://connector-host.example')) {
    const auth = c.signIn === 'headers' ? { type: 'static_headers', headerNames: ['Authorization'] } : { type: 'oauth', scopes: c.scopes.split(' ').filter(Boolean) }
    const parsed = connectorDraftInput.safeParse({ slug: c.slug, name: c.name, url: c.url, transport: c.transport, auth })
    assert.ok(parsed.success, `${c.slug}: ${parsed.success ? '' : parsed.error.issues[0]?.message}`)
  }
})

it('catalog entries are unique, categorised, documented and dated', () => {
  assert.equal(new Set(CONNECTORS.map((c) => c.slug)).size, CONNECTORS.length, 'duplicate slug')
  assert.equal(new Set(CONNECTORS.map((c) => c.url)).size, CONNECTORS.length, 'duplicate url')
  assert.equal(new Set(SKILLS.map((s) => s.slug)).size, SKILLS.length, 'duplicate skill slug')
  for (const c of [...CONNECTORS, ...SKILLS]) {
    assert.ok((CATEGORIES as readonly string[]).includes(c.category), `${c.slug}: unknown category ${c.category}`)
    assert.ok(c.description.length <= 60, `${c.slug}: description fits one card line`)
    assert.match(c.slug, /^[a-z0-9][a-z0-9-]{0,62}$/, `${c.slug}: slug`)
  }
  for (const c of CONNECTORS) {
    assert.ok(c.docsUrl.startsWith('https://'), `${c.slug}: docsUrl`)
    assert.match(c.verifiedAt, /^\d{4}-\d{2}-\d{2}$/, `${c.slug}: verifiedAt`)
    assert.equal(c.signIn === 'headers', Boolean(c.credential), `${c.slug}: a shared-key entry names its credential form, and only those do`)
    assert.equal(Boolean(c.hosted), c.url.startsWith('/'), `${c.slug}: hosted entries are connector-host paths, others full URLs`)
  }
  const slugs = new Set(CONNECTORS.map((c) => c.slug))
  for (const s of SKILLS) {
    for (const u of s.uses) assert.ok(slugs.has(u), `${s.slug}: uses unknown connector ${u}`)
    if (s.source.kind === 'git') {
      assert.match(s.source.ref, /^[0-9a-f]{40}$/, `${s.slug}: pinned to a full commit sha, never a branch`)
      assert.ok(s.source.repoUrl.startsWith('https://github.com/'), `${s.slug}: repoUrl`)
    }
  }
})

it('hosted entries are listed only where connector-host runs, resolved against it', () => {
  const hosted = CONNECTORS.filter((c) => c.hosted)
  assert.ok(hosted.length > 0)
  assert.equal(deployableConnectors(undefined).length, CONNECTORS.length - hosted.length)
  const resolved = deployableConnectors('https://host.example').find((c) => c.slug === hosted[0]!.slug)
  assert.equal(resolved?.url, `https://host.example${hosted[0]!.url}`)
})

it("CheckRail's own skills build, and their SKILL.md name is the catalog slug", async () => {
  for (const s of SKILLS.filter((x) => x.source.kind === 'first_party')) {
    const dir = fileURLToPath(new URL(`../${s.source.kind === 'first_party' ? s.source.path.replace('apps/api/', '') : ''}`, import.meta.url))
    const archive = await buildPackArchiveFromDir(dir)
    assert.equal(parseSkillMeta(archive.skillMd, 'x').skillName, s.slug)
  }
})

it('curated means the exact pin: same repository, commit and folder', () => {
  const pin = SKILLS.find((s) => s.source.kind === 'git')!
  const src = pin.source as { repoUrl: string; ref: string; skill: string }
  const ref = { gitUrl: src.repoUrl, ref: src.ref, sha: src.ref, skill: src.skill }
  assert.equal(curatedSkill('git', ref)?.slug, pin.slug)
  assert.equal(curatedSkill('git', { ...ref, sha: 'f'.repeat(40) }), undefined, 'another commit')
  assert.equal(curatedSkill('upload', ref), undefined, 'an upload claiming the same ref')
  assert.equal(curatedSkill('first_party', { path: 'apps/api/skill-packs/pr-review' })?.slug, 'pr-review')
  assert.equal(curatedSkill('first_party', { path: 'apps/api/skill-packs/authoring-checkrail-bundles' }), undefined)
  assert.deepEqual(curatedSkillPin('git', { ...ref, skill: 'other' }), {})
})

it('the curated finding is info only and never changes severity', () => {
  const connector = { slug: 'linear', url: 'https://mcp.linear.app/mcp', transport: 'http', authType: 'oauth' as const, scopes: [] }
  const base = { connector, signIn: { source: 'dcr' }, tools: null, access: { allMembers: true, teams: [] }, cap: 100 }
  const plain = buildConnectorRiskReport(base)
  const curated = buildConnectorRiskReport({ ...base, ...curatedPin(connector.url) })
  assert.equal(curated.severity, plain.severity)
  assert.equal(curated.findings.find((f) => f.code === 'connector.curated')?.severity, 'info')
  assert.equal(buildConnectorRiskReport({ ...base, ...curatedPin('https://mcp.linear.app/mcp/') }).findings.some((f) => f.code === 'connector.curated'), false)
  // A hosted entry is curated only on this deployment's connector-host.
  const hosted = CONNECTORS.find((c) => c.hosted)!
  assert.ok(curatedPin(`https://host.example${hosted.url}`, 'https://host.example').curated)
  assert.deepEqual(curatedPin(`https://evil.example${hosted.url}`, 'https://host.example'), {})
  assert.deepEqual(curatedPin(hosted.url), {})
  // A greyed-out entry is never curated, even at its exact URL.
  const unavailable = CONNECTORS.find((c) => c.unavailable)!
  assert.deepEqual(curatedPin(unavailable.url), {})

  const pack = { contentHash: 'h', files: [], texts: new Map(), previous: null }
  const skill = buildSkillPackRiskReport({ ...pack, ...curatedSkillPin('first_party', { path: 'apps/api/skill-packs/pr-review' }) })
  assert.equal(skill.severity, buildSkillPackRiskReport(pack).severity)
  assert.match(skill.findings.find((f) => f.code === 'skill_pack.curated')?.title ?? '', /CheckRail/)
})

describe('POST /v1/marketplace/skills/:slug', async () => {
  const { prisma } = await import('../src/db.js')
  const { auth } = await import('../src/auth.js')
  const { marketplace } = await import('../src/routes/marketplace.js')
  const run = Date.now()
  const organizationId = `org-mkt-${run}`

  after(async () => {
    await prisma.skillPackVersion.deleteMany({ where: { skillPack: { organizationId } } })
    await prisma.skillPack.deleteMany({ where: { organizationId } })
    await prisma.productRoleAssignment.deleteMany({ where: { organizationId } })
    await prisma.member.deleteMany({ where: { organizationId } })
    await prisma.organization.delete({ where: { id: organizationId } }).catch(() => undefined)
  })

  it("adds CheckRail's own skill as a curated draft, and adding it again reuses that draft", async () => {
    await prisma.organization.create({ data: { id: organizationId, name: 'Mkt', slug: `mkt-${run}`, createdAt: new Date() } })
    const signUp = await auth.api.signUpEmail({ body: { email: `mkt-${run}@mkt.test`, password: 'Sup3rSecret!Pass', name: 'Mkt' }, asResponse: true })
    const cookie = signUp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    const userId = ((await signUp.json()) as { user: { id: string } }).user.id
    const memberId = `m-mkt-${run}`
    await prisma.member.create({ data: { id: memberId, organizationId, userId, role: 'member', createdAt: new Date() } })
    const post = (slug: string) => marketplace.request(`/v1/marketplace/skills/${slug}`, { method: 'POST', headers: { cookie } })

    assert.equal((await post('pr-review')).status, 403, 'security alone may browse but not add')
    await prisma.productRoleAssignment.create({ data: { organizationId, memberId, role: 'editor' } })
    assert.equal((await post('no-such-skill')).status, 404)

    const first = await post('pr-review')
    assert.equal(first.status, 201)
    const body = (await first.json()) as { skillPackId: string; skillPackVersion: { id: string; status: string; source: string } }
    assert.equal(body.skillPackVersion.status, 'draft')
    const version = await prisma.skillPackVersion.findUniqueOrThrow({ where: { id: body.skillPackVersion.id } })
    assert.equal(curatedSkill(version.source, version.sourceRef)?.slug, 'pr-review')
    assert.equal(version.skillName, 'pr-review')

    const again = await post('pr-review')
    assert.equal(again.status, 200)
    assert.equal(((await again.json()) as { skillPackVersion: { id: string } }).skillPackVersion.id, body.skillPackVersion.id)
    assert.equal(await prisma.skillPackVersion.count({ where: { skillPackId: body.skillPackId } }), 1)

    // A double-click: both requests succeed and only one pack and one draft exist.
    const [a, b] = await Promise.all([post('weekly-status'), post('weekly-status')])
    assert.deepEqual([a.status, b.status].sort(), [200, 201])
    const packs = await prisma.skillPack.findMany({ where: { organizationId, slug: 'weekly-status' }, select: { id: true } })
    assert.equal(packs.length, 1)
    assert.equal(await prisma.skillPackVersion.count({ where: { skillPackId: packs[0]!.id } }), 1)

    // The org's own pack that shares the slug is not handed the curated content.
    const own = await prisma.skillPack.create({ data: { organizationId, slug: 'incident-triage', displayName: 'Ours' } })
    await prisma.skillPackVersion.create({
      data: { skillPackId: own.id, version: 1, source: 'upload', sourceRef: {}, contentHash: 'sha256:own', blobKey: 'k', byteSize: 1, fileCount: 1, entrypoint: 'SKILL.md', status: 'draft' },
    })
    const taken = await post('incident-triage')
    assert.equal(taken.status, 409)
    assert.equal(((await taken.json()) as { error: string }).error, 'slug_taken_by_other_pack')
    assert.equal(await prisma.skillPackVersion.count({ where: { skillPackId: own.id } }), 1)

    // An archived pack says so.
    await prisma.skillPack.update({ where: { id: body.skillPackId }, data: { archivedAt: new Date() } })
    const archived = await post('pr-review')
    assert.equal(archived.status, 409)
    assert.equal(((await archived.json()) as { error: string }).error, 'pack_archived')
  })
})

describe('marketplace icons', async () => {
  const { siteOf, ICON_SITES } = await import('../src/marketplace/catalog.js')
  const { cachedIcon, fetchIcon, marketplace } = await import('../src/routes/marketplace.js')
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  const reply = (body: BodyInit, type: string, status = 200) => new Response(body, { status, headers: { 'content-type': type } })

  it('every entry has an icon domain; docs hosts trim to the vendor', () => {
    assert.equal(siteOf({ docsUrl: 'https://docs.sentry.io/product/sentry-mcp/' }), 'sentry.io')
    assert.equal(siteOf({ docsUrl: 'https://linear.app/docs/mcp' }), 'linear.app')
    assert.equal(siteOf({ site: 'mail.google.com', docsUrl: 'https://developers.google.com/x' }), 'mail.google.com')
    for (const c of CONNECTORS) assert.ok(siteOf(c), `${c.slug}: no icon domain`)
  })

  it("an org connector gets its Marketplace entry's icon by host, else by slug; the org's own servers get none", async () => {
    const { connectorIcon } = await import('../src/marketplace/catalog.js')
    assert.equal(connectorIcon({ slug: 'my-github', url: 'https://api.githubcopilot.com/mcp/' }), '/v1/public/marketplace-icons/github.com')
    assert.equal(connectorIcon({ slug: 'mailjet-eu', url: 'https://connectors.example/mailjet-eu/mcp' }), '/v1/public/marketplace-icons/mailjet.com')
    assert.equal(connectorIcon({ slug: 'hunter', url: 'https://mcp.hunter.io/mcp' }), '/v1/public/marketplace-icons/hunter.io')
    assert.equal(connectorIcon({ slug: 'internal', url: 'https://backyard.example.com/mcp' }), null)
    assert.equal(connectorIcon({ slug: 'internal', url: 'not a url' }), null)
    // A second copy of a hosted entry has its own id, so only its connector-host URL tells what it is.
    const copy = { slug: 'mailjet-brand-b', url: 'https://connectors.example/mailjet/mcp' }
    assert.equal(connectorIcon(copy, 'https://connectors.example'), '/v1/public/marketplace-icons/mailjet.com')
    assert.equal(connectorIcon(copy, 'https://other.example'), null)
  })

  it('the route serves catalog domains only, so it cannot be pointed at another host', async () => {
    assert.equal(ICON_SITES.has('internal.example'), false)
    assert.ok(ICON_SITES.has('claude.ai'), 'AI tool icons are allowed too')
    assert.equal((await marketplace.request('/v1/public/marketplace-icons/internal.example')).status, 404)
    assert.equal((await marketplace.request('/v1/public/marketplace-icons/169.254.169.254')).status, 404)
  })

  it('takes the first real image: skips HTML pages and oversized files', async () => {
    const seen: string[] = []
    const icon = await fetchIcon('example.com', async (url) => {
      seen.push(String(url))
      if (String(url).endsWith('apple-touch-icon.png')) return reply('<html>not found</html>', 'text/html')
      if (String(url).endsWith('favicon.ico')) return reply(new Uint8Array(300 * 1024), 'image/x-icon')
      return reply(png, 'image/png')
    })
    assert.deepEqual(icon && { type: icon.type, size: icon.bytes.byteLength }, { type: 'image/png', size: 4 })
    assert.equal(seen.length, 3)
    assert.equal(await fetchIcon('example.com', async () => { throw new Error('no egress') }), null)
  })

  it('never buffers an oversized body: a declared length is refused up front, an undeclared one is cut at the cap', async () => {
    let pulled = 0
    // An endless "image" with no Content-Length: reading must stop just past 256 KB.
    const endless = () =>
      new Response(new ReadableStream({ pull(ctl) { pulled += 64 * 1024; ctl.enqueue(new Uint8Array(64 * 1024)) } }), { headers: { 'content-type': 'image/png' } })
    assert.equal(await fetchIcon('example.com', async () => endless()), null)
    // Per attempt (3 candidates): the cap, the chunk that crossed it, and one chunk the stream reads ahead.
    assert.ok(pulled <= 3 * (256 * 1024 + 2 * 64 * 1024), `read ${pulled} bytes`)
    const declared = await fetchIcon('example.com', async () => new Response(png, { headers: { 'content-type': 'image/png', 'content-length': String(10 * 1024 * 1024) } }))
    assert.equal(declared, null)
  })

  it("follows redirects by hand, only to https on the same site, a subdomain, or Google's icon hosts", async () => {
    const moved = (location: string) => new Response(null, { status: 302, headers: { location } })
    const seen: string[] = []
    const icon = await fetchIcon('example.com', async (url, init) => {
      assert.equal(init?.redirect, 'manual')
      const u = String(url)
      seen.push(u)
      if (u === 'https://example.com/apple-touch-icon.png') return moved('http://example.com/a.png') // downgrade
      if (u === 'https://example.com/favicon.ico') return moved('https://169.254.169.254/latest') // another host
      if (u.startsWith('https://www.google.com/')) return moved('https://t0.gstatic.com/faviconV2?x=1')
      if (u === 'https://t0.gstatic.com/faviconV2?x=1') return reply(png, 'image/png')
      throw new Error(`unexpected ${u}`)
    })
    assert.equal(icon?.type, 'image/png')
    assert.ok(!seen.some((u) => u.startsWith('http://') || u.includes('169.254')), seen.join(' '))
    // Subdomains are fine; a loop stops after three redirects.
    let hops = 0
    const sub = await fetchIcon('example.com', async (url) =>
      String(url).startsWith('https://cdn.example.com/') ? reply(png, 'image/png') : moved('https://cdn.example.com/i.png'),
    )
    assert.equal(sub?.type, 'image/png')
    assert.equal(await fetchIcon('example.com', async (url) => (hops++, moved(String(url)))), null)
    assert.equal(hops, 3 * 4, 'one request plus three redirects per candidate, Google included')
  })

  it('an unparsable Location is not followed: the next candidate is tried', async () => {
    const seen: string[] = []
    const icon = await fetchIcon('example.com', async (url) => {
      seen.push(String(url))
      if (seen.length === 1) return new Response(null, { status: 302, headers: { location: 'http://[bad' } })
      return reply(png, 'image/png')
    })
    assert.equal(icon?.type, 'image/png')
    assert.equal(seen.length, 2)
  })

  it('a cold cache fetches each site once, however many requests arrive together', async () => {
    let calls = 0
    const slow: typeof fetch = async () => {
      calls++
      await new Promise((r) => setTimeout(r, 10))
      return reply(png, 'image/png')
    }
    const icons = await Promise.all([1, 2, 3, 4, 5].map(() => cachedIcon('dedupe.example', slow)))
    assert.ok(icons.every((i) => i?.type === 'image/png'))
    assert.equal(calls, 1)
    await cachedIcon('dedupe.example', slow)
    assert.equal(calls, 1, 'cached')
  })
})
