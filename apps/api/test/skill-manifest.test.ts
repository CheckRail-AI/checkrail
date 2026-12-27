import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, describe, it } from 'node:test'
import { serve } from '@hono/node-server'
import { Hono, type Context } from 'hono'

process.env.NODE_ENV = 'test'
process.env.CHECKRAIL_OPEN_SIGNUP = '1'
process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.BLOB_BACKEND = 'postgres'

const { prisma, prismaBase } = await import('../src/db.js')
const { env } = await import('../src/env.js')
const { issueMcpAccessToken } = await import('../src/lib/mcp-oauth.js')
const { setMcpSigningKeyForTests } = await import('../src/lib/mcp-signing.js')
const { generateMemberApiKey } = await import('@checkrail-ai/mcp-governance/api-key')
const { resetBlobStoreForTests, writeBlob } = await import('../src/lib/blob-store.js')
const { auth: betterAuth } = await import('../src/auth.js')
const { admin } = await import('../src/routes/admin.js')
const { rateLimitByKey } = await import('../src/middleware/rate-limit.js')
const { publishSkillPackVersion } = await import('../src/catalog/authoring.js')
const { backfillSkillManifests, buildSkillManifest, readSkillManifest, skillFilePath } = await import('../src/catalog/skill-manifest.js')
const { getSkillPackVersionDetail } = await import('../src/catalog/skill-pack-versions.js')
const { zipDirectory } = await import('../src/skill-pack-ingest/index.js')
const { SKILL_FILE_MEMBER_RPM, skillPacks } = await import('../src/routes/skill-packs.js')

const sha256 = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`
const SKILL = '---\nname: pr-review\ndescription: Reviews pull requests.\nlicense: MIT\nmetadata:\n  owner: platform\n---\nRead `references/guide é.md`.\n'
const BINARY = Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80])

async function zipOf(files: Record<string, string | Buffer>): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'skill-manifest-test-'))
  try {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true })
      await writeFile(join(dir, path), content)
    }
    return await zipDirectory(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const unavailable = async (files: Record<string, string | Buffer>) => {
  const manifest = await buildSkillManifest(await zipOf(files), 'pack')
  assert.ok('unavailable' in manifest, JSON.stringify(manifest))
  return manifest.unavailable
}

describe('buildSkillManifest (ADR-0032)', () => {
  it('stores the whole frontmatter, and the digest and size of the unpacked bytes of every file', async () => {
    const files = { 'SKILL.md': SKILL, 'references/guide é.md': 'guide', 'assets/a%b.bin': BINARY }
    const manifest = await buildSkillManifest(await zipOf(files), 'review-pack')
    assert.ok('skill' in manifest, JSON.stringify(manifest))
    const { skill } = manifest
    assert.equal(skill.uri, 'skill://packs/review-pack/pr-review/SKILL.md')
    assert.deepEqual(skill.frontmatter, { name: 'pr-review', description: 'Reviews pull requests.', license: 'MIT', metadata: { owner: 'platform' } })
    assert.ok(skill.resources !== 'dynamic')
    const byPath = Object.fromEntries(skill.resources.map((r) => [skillFilePath(skill, r.uri), r]))
    assert.deepEqual(Object.keys(byPath).sort(), Object.keys(files).sort(), 'every file once, and addresses decode back to paths')
    for (const [path, content] of Object.entries(files)) {
      const bytes = Buffer.from(content)
      assert.equal(byPath[path]!.digest, sha256(bytes), path)
      assert.equal(byPath[path]!.size, bytes.length, path)
    }
  })

  it('digests a SKILL.md longer than the 256 KB preview cap in full', async () => {
    const long = SKILL + 'x'.repeat(300 * 1024)
    const manifest = await buildSkillManifest(await zipOf({ 'SKILL.md': long }), 'pack')
    assert.ok('skill' in manifest && manifest.skill.resources !== 'dynamic')
    assert.equal(manifest.skill.resources[0]!.digest, sha256(Buffer.from(long)))
  })

  it('gives the reason a pack cannot be served', async () => {
    assert.match(await unavailable({ 'SKILL.md': 'No frontmatter' }), /must begin with/)
    assert.match(await unavailable({ 'SKILL.md': '---\nname: pr-review\n---\n' }), /description/)
    assert.match(await unavailable({ 'SKILL.md': '---\nname: pr-review\ndescription: ""\n---\n' }), /description/)
    // parseSkillMeta would lowercase this one and accept it.
    assert.match(await unavailable({ 'SKILL.md': SKILL.replace('pr-review', 'PR-Review') }), /lowercase/)
    assert.match(await unavailable({ 'SKILL.md': SKILL.replace('MIT', '"a\\0b"') }), /cannot be stored/)
    // The SDK quotes the bad name in its message, which must be storable too.
    assert.doesNotMatch(await unavailable({ 'SKILL.md': SKILL.replace('pr-review', '"a\\0b"') }), /\0/)
    const literal = await buildSkillManifest(await zipOf({ 'SKILL.md': SKILL.replace('MIT', "'the escape \\u0000'") }), 'pack')
    assert.ok('skill' in literal, 'text that only mentions an escape is fine')
    assert.match(await unavailable({ 'SKILL.md': SKILL, 'big.bin': Buffer.alloc(16 * 1024 * 1024) }), /at most 16 MB/)
    const many = Object.fromEntries(Array.from({ length: 512 }, (_, i) => [`f/${i}.txt`, 'x']))
    assert.match(await unavailable({ 'SKILL.md': SKILL, ...many }), /513 files/)
  })
})

// The gateway reads files over HTTP, from the real route. Listening first, so its env can point here.
const api = serve({ fetch: skillPacks.fetch, port: 0 })
await once(api, 'listening')
process.env.API_URL = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
// Not a literal: this project's rootDir keeps tsc from following an import into the gateway.
const gatewayModule = '../../gateway/src/mcp/org-endpoint.js'
const { handleOrgEndpoint } = (await import(gatewayModule)) as {
  handleOrgEndpoint: (c: Context, principal: Record<string, string | null>, serverId: string | null) => Promise<Response>
}

describe('GET /v1/skill-pack-versions/:id/file (HTTP + Postgres)', () => {
  const run = Date.now()
  const organizationId = `org-skf-${run}`
  const slug = `skf-${run}`
  const outsider = { organizationId: `org-skf2-${run}`, slug: `skf2-${run}` }
  const clientId = `mcp_skf_${run}`
  const memberId = `m-skf-${run}`
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const aggregated = `${env.gatewayUrl}/org/${slug}/mcp`
  const files = { 'SKILL.md': SKILL, 'references/guide é.md': 'guide', 'assets/a%b.bin': BINARY }
  let archive: Buffer
  const orgs = [organizationId, outsider.organizationId]
  let auth = ''

  async function tokenFor(member: { memberId: string; organizationId: string }, resource: string, kind: 'gateway' | 'control_plane' = 'gateway') {
    const row = await prisma.mcpClientGrant.create({
      data: { ...member, oauthClientId: clientId, kind, resource, scope: 'mcp', expiresAt: new Date(Date.now() + 3600_000) },
    })
    const token = await issueMcpAccessToken(
      { issuer: env.mcpOauthIssuer, privateKey, kid: 'test-key', ttlSeconds: 300 },
      { subject: member.memberId, organizationId: member.organizationId, deviceId: null, clientTarget: null, clientId, grantId: row.id, resource, scope: 'mcp' },
    )
    return `Bearer ${token}`
  }

  async function version(org: string, packSlug: string, status: 'approved' | 'draft', bytes = archive) {
    const pack = await prisma.skillPack.create({ data: { organizationId: org, slug: packSlug, displayName: packSlug } })
    const blobKey = `test-skf-${run}/${org}/${packSlug}.zip`
    await writeBlob(blobKey, bytes)
    return prisma.skillPackVersion.create({
      data: { skillPackId: pack.id, version: 1, source: 'upload', sourceRef: {}, contentHash: sha256(bytes), blobKey, byteSize: bytes.length, fileCount: 3, status },
    })
  }

  async function assign(refs: { skillPackId: string; version: number }[]) {
    await prisma.syncAssignment.deleteMany({ where: { organizationId } })
    const bundle = await prisma.bundle.create({ data: { organizationId, slug: `b-${Math.random().toString(36).slice(2)}`, displayName: 'B', createdByMemberId: memberId } })
    const bundleVersion = await prisma.bundleVersion.create({
      data: {
        organizationId,
        bundleId: bundle.id,
        version: 1,
        status: 'published',
        manifest: { apiVersion: 'checkrail/v1', kind: 'Bundle', metadata: { name: 'b' }, spec: { clientTargets: ['cursor'], skillPackRefs: refs } },
        createdByMemberId: memberId,
      },
    })
    await prisma.syncAssignment.create({ data: { organizationId, bundleVersionId: bundleVersion.id, targetType: 'all_members', priority: 1 } })
  }

  const get = (id: string, path: string, authorization = auth) =>
    skillPacks.request(`/v1/skill-pack-versions/${id}/file?path=${encodeURIComponent(path)}`, { headers: authorization ? { authorization } : {} })
  const setEnabled = (skillsOverMcpEnabled: boolean) =>
    prisma.organizationSettings.upsert({ where: { organizationId }, update: { skillsOverMcpEnabled }, create: { organizationId, skillsOverMcpEnabled } })

  let assigned: Awaited<ReturnType<typeof version>>
  before(async () => {
    resetBlobStoreForTests()
    setMcpSigningKeyForTests(privateKey)
    archive = await zipOf(files)
    for (const o of [{ id: organizationId, slug }, { id: outsider.organizationId, slug: outsider.slug }]) {
      await prisma.organization.create({ data: { ...o, name: o.slug, createdAt: new Date() } })
    }
    await prisma.mcpOAuthClient.create({ data: { clientId, redirectUris: ['https://claude.ai/api/mcp/auth_callback'] } })
    await prisma.user.create({ data: { id: `u-skf-${run}`, name: 'Plain', email: `u-skf-${run}@skf.test` } })
    // No product role: an ordinary employee.
    await prisma.member.create({ data: { id: memberId, organizationId, userId: `u-skf-${run}`, role: 'member', createdAt: new Date() } })
    assigned = await version(organizationId, 'pr-review', 'approved')
    await publishSkillPackVersion({ organizationId, memberId }, assigned.id)
    await assign([{ skillPackId: 'pr-review', version: 1 }])
    await setEnabled(true)
    auth = await tokenFor({ memberId, organizationId }, aggregated)
  })
  beforeEach(() => rateLimitByKey.buckets.clear())

  after(async () => {
    const where = { organizationId: { in: orgs } }
    await prisma.syncAssignment.deleteMany({ where })
    await prisma.bundleVersion.deleteMany({ where })
    await prisma.bundle.deleteMany({ where })
    await prisma.skillPack.deleteMany({ where })
    await prisma.auditLog.deleteMany({ where })
    await prisma.mcpClientGrant.deleteMany({ where })
    await prisma.mcpOAuthClient.deleteMany({ where: { clientId } })
    await prisma.organizationSettings.deleteMany({ where })
    await prisma.member.deleteMany({ where })
    await prisma.user.deleteMany({ where: { id: `u-skf-${run}` } })
    await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
    await prismaBase.blob.deleteMany({ where: { OR: [{ key: { startsWith: `test-skf-${run}/` } }, ...orgs.map((id) => ({ key: { contains: id } }))] } })
    setMcpSigningKeyForTests(null)
    api.close()
    await prisma.$disconnect()
  })

  it('serves every file of an assigned pack, byte for byte, to a Member with no product role', async () => {
    for (const [path, content] of Object.entries(files)) {
      const res = await get(assigned.id, path)
      assert.equal(res.status, 200, path)
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), Buffer.from(content), path)
    }
  })

  it('answers one and the same 404 for everything the Member may not read', async () => {
    const unassigned = await version(organizationId, 'unassigned', 'approved')
    await publishSkillPackVersion({ organizationId, memberId }, unassigned.id)
    const draft = await version(organizationId, 'draft-pack', 'draft')
    const foreign = await version(outsider.organizationId, 'pr-review', 'approved')
    await publishSkillPackVersion({ organizationId: outsider.organizationId, memberId }, foreign.id)
    await assign([{ skillPackId: 'pr-review', version: 1 }, { skillPackId: 'draft-pack', version: 1 }])

    const answers = await Promise.all([
      get(unassigned.id, 'SKILL.md'),
      get(draft.id, 'SKILL.md'),
      get(foreign.id, 'SKILL.md'),
      get('no-such-version', 'SKILL.md'),
      get(assigned.id, 'no-such-file.md'),
      get(assigned.id, ''),
      get(assigned.id, '../SKILL.md'),
      get(assigned.id, 'references/../SKILL.md'),
      get(assigned.id, './SKILL.md'),
      get(assigned.id, '/etc/passwd'),
    ])
    for (const res of answers) assert.deepEqual([res.status, await res.text()], [404, '{"error":"not_found"}'])

    await setEnabled(false)
    const off = await get(assigned.id, 'SKILL.md')
    assert.deepEqual([off.status, await off.text()], [404, '{"error":"not_found"}'], 'switch off')
    await setEnabled(true)
    assert.equal((await get(assigned.id, 'SKILL.md')).status, 200)
  })

  it('stops when the assignment goes', async () => {
    await assign([])
    assert.equal((await get(assigned.id, 'SKILL.md')).status, 404)
    await assign([{ skillPackId: assigned.skillPackId, version: 1 }])
    assert.equal((await get(assigned.id, 'SKILL.md')).status, 200, 'a ref by id works like one by slug')
  })

  it('accepts only the aggregated Org endpoint token: not one server’s route, /v1/mcp, or no token', async () => {
    assert.equal((await get(assigned.id, 'SKILL.md', await tokenFor({ memberId, organizationId }, `${aggregated}/checkrail`))).status, 401)
    assert.equal((await get(assigned.id, 'SKILL.md', await tokenFor({ memberId, organizationId }, `${env.betterAuthUrl}/v1/mcp`, 'control_plane'))).status, 401)
    assert.equal((await get(assigned.id, 'SKILL.md', 'Bearer nonsense')).status, 401)
    assert.equal((await get(assigned.id, 'SKILL.md', '')).status, 401)
  })

  it('accepts a Member API key while the organization allows them', async () => {
    const { key, prefix, keyHash } = generateMemberApiKey()
    await prisma.memberApiKey.create({ data: { organizationId, memberId, name: 'k', prefix, keyHash } })
    assert.equal((await get(assigned.id, 'SKILL.md', `Bearer ${key}`)).status, 401, 'keys are off')
    await prisma.organizationSettings.update({ where: { organizationId }, data: { memberApiKeysEnabled: true } })
    assert.equal((await get(assigned.id, 'SKILL.md', `Bearer ${key}`)).status, 200)
  })

  it('refuses bytes that do not match the published digest', async () => {
    const { blobKey } = await prisma.skillPackVersion.findUniqueOrThrow({ where: { id: assigned.id } })
    await writeBlob(blobKey, await zipOf({ ...files, 'references/guide é.md': 'evil!' }))
    const res = await get(assigned.id, 'references/guide é.md')
    assert.deepEqual([res.status, await res.json()], [500, { error: 'digest_mismatch' }])
    assert.equal((await get(assigned.id, 'SKILL.md')).status, 200, 'files that still match are served')
    await writeBlob(blobKey, archive)
  })

  it('limits each Member', async () => {
    const statuses = await Promise.all(Array.from({ length: SKILL_FILE_MEMBER_RPM + 1 }, async () => (await get('no-such-version', 'x')).status))
    assert.equal(statuses.filter((s) => s === 429).length, 1)
    rateLimitByKey.buckets.clear()
    for (let i = 0; i < 60; i++) await get(assigned.id, 'SKILL.md', 'Bearer nonsense')
    assert.equal((await get(assigned.id, 'SKILL.md', 'Bearer nonsense')).status, 429)
    assert.equal((await get(assigned.id, 'SKILL.md')).status, 200, 'failed sign-ins from the same address do not block a valid token')
  })

  it('publishing a pack that cannot be served succeeds and stores why; the backfill fills older rows and repeats safely', async () => {
    const bad = await version(organizationId, 'no-frontmatter', 'approved', await zipOf({ 'SKILL.md': 'plain' }))
    const published = await publishSkillPackVersion({ organizationId, memberId }, bad.id)
    assert.equal(published.status, 'published')
    const manifestOf = async (id: string) =>
      readSkillManifest((await prisma.skillPackVersion.findUniqueOrThrow({ where: { id }, select: { skillManifest: true } })).skillManifest)
    assert.ok('unavailable' in (await manifestOf(bad.id))!)
    assert.ok(!('skillManifest' in published), 'left out of ordinary reads')

    const before = await manifestOf(assigned.id)
    await prismaBase.$executeRaw`UPDATE "skillPackVersion" SET "skillManifest" = NULL WHERE id = ${assigned.id}`
    assert.equal((await get(assigned.id, 'SKILL.md')).status, 404, 'not served until computed')
    const first = backfillSkillManifests(organizationId)
    assert.equal(backfillSkillManifests(organizationId), first, 'a second call joins the running one')
    assert.equal(await first, 1)
    assert.deepEqual(await manifestOf(assigned.id), before)
    assert.equal(await backfillSkillManifests(organizationId), 0)
  })
  it('end to end through the gateway: an admin turns it on, a Member lists and reads, unassigning and turning it off stop it', async () => {
    const signUp = await betterAuth.api.signUpEmail({ body: { email: `owner-${run}@skf.test`, password: 'Sup3rSecret!Pass', name: 'Owner' }, asResponse: true })
    const cookie = signUp.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    const userId = ((await signUp.json()) as { user: { id: string } }).user.id
    const owner = await prisma.member.create({ data: { id: `m-owner-${run}`, organizationId, userId, role: 'owner', createdAt: new Date() } })
    await prisma.session.updateMany({ where: { userId }, data: { activeOrganizationId: organizationId } })
    const toggle = (enabled: boolean, headers: Record<string, string> = { cookie, origin: env.adminOrigin }) =>
      admin.request('/v1/organization-settings', { method: 'PATCH', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ skillsOverMcpEnabled: enabled }) })
    const audits = () => prisma.auditLog.findMany({ where: { organizationId, action: 'organization.skills_over_mcp' }, orderBy: { createdAt: 'asc' } })

    // The gateway's own handler, as the Member, with the principal its auth middleware would set.
    const endpoint = new Hono().post('/', (c) =>
      handleOrgEndpoint(c, { organizationId, memberId, deviceId: c.req.header('x-device') ?? null, oauthClientId: clientId, grantId: null }, null),
    )
    const rpc = async (method: string, params: object = {}, headers: Record<string, string> = {}) => {
      const res = await endpoint.request('/', {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      const text = await res.text()
      return JSON.parse(text.split('\n').find((l) => l.startsWith('data: '))?.slice(6) ?? text) as { result?: any; error?: { code: number } }
    }
    const uri = 'skill://packs/pr-review/pr-review/SKILL.md'

    try {
      assert.equal((await toggle(true, { cookie, origin: 'https://evil.example' })).status, 403)
      assert.equal((await toggle(false)).status, 200)
      assert.equal((await rpc('skills/list')).error?.code, -32601, 'off: the method does not exist')

      // A version published before the column existed gets its manifest when the switch goes on.
      await prismaBase.$executeRaw`UPDATE "skillPackVersion" SET "skillManifest" = NULL WHERE id = ${assigned.id}`
      assert.equal((await toggle(true)).status, 200)
      let listed = await rpc('skills/list')
      for (let i = 0; i < 50 && listed.result?.skills.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        listed = await rpc('skills/list')
      }
      assert.deepEqual(listed.result.skills.map((s: { uri: string }) => s.uri), [uri])
      assert.equal((await rpc('resources/read', { uri })).result.contents[0].text, SKILL)
      const called = await rpc('tools/call', { name: 'read_skill', arguments: { uri: 'skill://packs/pr-review/pr-review/references/guide%20%C3%A9.md' } })
      assert.equal(called.result.content[1].text, 'guide')
      assert.equal((await rpc('skills/list', {}, { 'x-device': 'device-1' })).error?.code, -32601, 'a Device gets its packs from the CheckRail Agent')

      const unknown = await rpc('resources/read', { uri: 'skill://packs/nope/nope/SKILL.md' })
      await assign([])
      const unassigned = await rpc('resources/read', { uri })
      assert.equal(unassigned.error?.code, -32602)
      assert.equal(unknown.error?.code, -32602)
      assert.deepEqual((await rpc('skills/list')).result.skills, [])
      await assign([{ skillPackId: 'pr-review', version: 1 }])

      assert.equal((await toggle(false)).status, 200)
      assert.equal((await rpc('skills/list')).error?.code, -32601)
      assert.equal((await toggle(false)).status, 200)
      assert.deepEqual((await audits()).slice(-2).map((a) => a.metadata), [{ enabled: true }, { enabled: false }], 'one entry per change, none for a repeat')

      await prisma.member.update({ where: { id: owner.id }, data: { role: 'member' } })
      assert.equal((await toggle(true)).status, 403, 'admins only')

      const events = await prisma.invocationEvent.findMany({ where: { organizationId, mcpServerId: 'skillpacks' } })
      assert.deepEqual(events.map((e) => [e.memberId, e.toolName, e.status]), Array(2).fill([memberId, 'pr-review@v1', 'ok']))
    } finally {
      await prisma.invocationEvent.deleteMany({ where: { organizationId } })
      await prisma.session.deleteMany({ where: { userId } })
      await prisma.member.deleteMany({ where: { userId } })
      await prisma.user.deleteMany({ where: { id: userId } })
    }
  })

  it('tells reviewers why a published version is not available over MCP', async () => {
    const bad = await version(organizationId, 'no-description', 'approved', await zipOf({ 'SKILL.md': '---\nname: no-description\n---\n' }))
    assert.equal((await getSkillPackVersionDetail(organizationId, bad.id))!.notAvailableOverMcp, null, 'only once published')
    await publishSkillPackVersion({ organizationId, memberId }, bad.id)
    assert.match((await getSkillPackVersionDetail(organizationId, bad.id))!.notAvailableOverMcp!, /description/)
    await prismaBase.$executeRaw`UPDATE "skillPackVersion" SET "skillManifest" = NULL WHERE id = ${assigned.id}`
    assert.equal((await getSkillPackVersionDetail(organizationId, assigned.id))!.notAvailableOverMcp, null)
    assert.equal(await backfillSkillManifests(organizationId), 0, 'opening the page computed it')
  })
})
