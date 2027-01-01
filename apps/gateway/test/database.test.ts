import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import 'dotenv/config'
import { Client } from 'pg'

// The gateway's own queries against a migrated Postgres. Fixtures go in as plain SQL, so nothing here
// depends on the client under test.
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-000000000000000'

const { db } = await import('@checkrail-ai/database')
const { apiKeyStore, catalogPinStore, catalogStore, policyStore } = await import('@checkrail-ai/database/governance')
const { authenticateMemberApiKey, generateMemberApiKey } = await import('@checkrail-ai/mcp-governance/api-key')
const { recordToolCatalog } = await import('@checkrail-ai/mcp-governance/catalog-store')
const { loadPinnedToolAnnotations, loadToolPolicy } = await import('@checkrail-ai/mcp-governance/policy-store')
const { emitInvocationEvents } = await import('../src/events/emit.js')
const { planAccessDeps } = await import('../src/lib/plan-access.js')
const { hasProductRole } = await import('../src/mcp/org-endpoint.js')
const { loadAssignedSkills } = await import('../src/mcp/skills.js')
const { defaultDeviceSessionDeps } = await import('../src/middleware/device.js')
const { deviceAttributionDeps, orgAuthDeps } = await import('../src/middleware/org.js')
const { brokerDeps } = await import('../src/upstream/broker.js')
const { resolveOrgServers, resolveOrgSlug, resolveUpstream } = await import('../src/upstream/resolve.js')

const sql = new Client({ connectionString: process.env.DATABASE_URL })
const id = randomUUID()
const [org, user, member, outsider, teamless, team, device] = ['org', 'user', 'member', 'outsider', 'teamless', 'team', 'device'].map((n) => `${n}-${id}`) as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
]
const users = [user, `other-${user}`, `teamless-${user}`]
const PAST = '2020-01-02T03:04:05.678Z'
const FUTURE = '2090-01-02T03:04:05.678Z'

/** Dates go in as ISO strings: pg would write a Date in the process's time zone. */
async function insert(table: string, row: Record<string, unknown>): Promise<void> {
  const columns = Object.keys(row)
  await sql.query(
    `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row),
  )
}

const connector = (slug: string, extra: Record<string, unknown> = {}) =>
  insert('mcpServer', {
    id: `${slug}-${id}`,
    organizationId: org,
    slug,
    name: slug,
    url: `https://${slug}.example.com/mcp`,
    transport: 'http',
    status: 'enabled',
    updatedAt: PAST,
    ...extra,
  })

const access = (slug: string, targetType: string, targetId = '') =>
  insert('mcpServerAccess', { id: `access-${slug}-${id}`, organizationId: org, mcpServerId: `${slug}-${id}`, targetType, targetId })

before(async () => {
  await sql.connect()
  await insert('organization', { id: org, name: 'Org', slug: org, createdAt: PAST })
  for (const u of users) await insert('user', { id: u, name: 'U', email: `${u}@example.com`, updatedAt: PAST })
  await insert('member', { id: member, organizationId: org, userId: user, role: 'member', createdAt: PAST })
  await insert('member', { id: outsider, organizationId: org, userId: `other-${user}`, role: 'admin', createdAt: PAST, active: false })
  await insert('member', { id: teamless, organizationId: org, userId: `teamless-${user}`, role: 'member', createdAt: PAST })
  await insert('team', { id: team, name: 'T', organizationId: org, createdAt: PAST })
  await insert('teamMember', { id: `tm-${id}`, teamId: team, userId: user })
  await insert('organizationSettings', { organizationId: org, memberApiKeysEnabled: true, skillsOverMcpEnabled: true, updatedAt: PAST })
  await insert('device', { id: device, organizationId: org, memberId: member, hostname: 'h', os: 'linux', agentVersion: '1' })
})

after(async () => {
  try {
    for (const table of ['invocationEvent', 'auditLog', 'mcpToolCatalogEntry', 'mcpToolCatalogChange', 'orgDataKey', 'toolPolicyRule', 'agentClientAllowlistEntry']) {
      await sql.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [org])
    }
    await sql.query('DELETE FROM "organization" WHERE id = $1', [org])
    await sql.query('DELETE FROM "mcpOAuthClient" WHERE id = $1', [`mcp_${id}`])
    await sql.query('DELETE FROM "user" WHERE id = ANY($1)', [users])
  } finally {
    await Promise.allSettled([sql.end(), db.close()])
  }
})

test('servers come from the Bundles and connector grants of the Member, with refs resolved', async () => {
  await connector('granted', { authType: 'oauth', scopes: ['read', 'write'] })
  await connector('for-all', { scopes: null, authType: 'static_headers' })
  await connector('other-team')
  await connector('off', { status: 'disabled' })
  await access('granted', 'team', team)
  await access('for-all', 'all_members')
  await access('other-team', 'team', 'someone-else')
  await access('off', 'all_members')

  await insert('bundle', { id: `bundle-${id}`, organizationId: org, slug: 'b', displayName: 'B', createdByMemberId: member, updatedAt: PAST })
  const bundle = async (version: number, status: string, name: string, targetType: string, targetId: string | null, priority: number) => {
    const manifest = {
      apiVersion: 'checkrail/v1',
      kind: 'Bundle',
      metadata: { name },
      spec: {
        clientTargets: ['cursor'],
        mcpServers: [{ id: 'inline', name, transport: 'http', url: `https://${name}.example.com/mcp` }],
        skillPackRefs: [{ skillPackId: name, version }],
      },
    }
    await insert('bundleVersion', { id: `bv${version}-${id}`, organizationId: org, bundleId: `bundle-${id}`, version, manifest, status, createdByMemberId: member })
    await insert('syncAssignment', { id: `sa${version}-${id}`, organizationId: org, bundleVersionId: `bv${version}-${id}`, targetType, targetId, priority })
  }
  await bundle(1, 'published', 'low', 'all_members', null, 1)
  await bundle(2, 'published', 'high', 'team', team, 5)
  await bundle(3, 'draft', 'draft', 'all_members', null, 9)
  await bundle(4, 'published', 'elsewhere', 'team', 'someone-else', 9)

  const resolved = await resolveOrgServers(org, member)
  assert.deepEqual(resolved?.servers.map((s) => s.upstream.id), ['inline', 'for-all', 'granted'])
  assert.equal(resolved?.servers[0]?.upstream.url, 'https://high.example.com/mcp')
  assert.deepEqual(resolved?.servers[2]?.upstream.auth, { type: 'oauth', scopes: ['read', 'write'] })
  assert.deepEqual(resolved?.skillPackRefs, [{ skillPackId: 'high', version: 2 }, { skillPackId: 'low', version: 1 }])
  assert.equal((await resolveUpstream(org, member, 'inline'))?.url, 'https://high.example.com/mcp')
  const withoutTeams = await resolveOrgServers(org, teamless)
  assert.deepEqual(withoutTeams?.servers.map((s) => s.upstream.url), ['https://low.example.com/mcp', 'https://for-all.example.com/mcp'])
  assert.equal(await resolveOrgServers(org, outsider), null, 'an inactive Member gets nothing')
  assert.equal(await resolveOrgServers('another-org', member), null)
  assert.equal(await resolveOrgSlug(org), org)
})

test('a Member API key signs in while its Member is active, and its use is recorded', async () => {
  const { key, prefix, keyHash } = generateMemberApiKey()
  await insert('memberApiKey', { id: `key-${id}`, organizationId: org, memberId: member, name: 'k', prefix, keyHash, expiresAt: FUTURE, lastUsedAt: FUTURE })
  assert.deepEqual(await authenticateMemberApiKey(apiKeyStore, key, org), { apiKeyId: `key-${id}`, organizationId: org, memberId: member })
  assert.equal(await authenticateMemberApiKey(apiKeyStore, generateMemberApiKey().key, org), null)

  await apiKeyStore.touch(`key-${id}`, new Date(PAST))
  assert.equal((await apiKeyStore.findKey(keyHash))?.lastUsedAt?.toISOString(), PAST)
  const { rows } = await sql.query(`SELECT "lastUsedAt"::text AS at FROM "memberApiKey" WHERE id = $1`, [`key-${id}`])
  assert.equal(rows[0].at, '2020-01-02 03:04:05.678', 'stored in UTC, whatever the process time zone')

  await sql.query('UPDATE "member" SET active = false WHERE id = $1', [member])
  try {
    assert.equal(await authenticateMemberApiKey(apiKeyStore, key, org), null)
  } finally {
    await sql.query('UPDATE "member" SET active = true WHERE id = $1', [member])
  }
})

test('device sessions, grants, roles and seats read back what is stored', async () => {
  const token = { organizationId: org, memberId: member, deviceId: device }
  await insert('deviceToken', { id: `dt-${id}`, ...token, tokenHash: `h-${id}`, expiresAt: FUTURE })
  assert.deepEqual(await defaultDeviceSessionDeps.loadDeviceToken(`dt-${id}`), { ...token, revokedAt: null, expiresAt: new Date(FUTURE) })
  assert.equal(await defaultDeviceSessionDeps.loadDeviceToken('missing'), null)
  assert.deepEqual(await defaultDeviceSessionDeps.loadMember(member), { active: true, organizationId: org })
  assert.deepEqual(await defaultDeviceSessionDeps.loadDevice(device), { revokedAt: null, organizationId: org, memberId: member })
  assert.equal(await defaultDeviceSessionDeps.hasLiveDeviceToken!(token, new Date()), true)
  assert.equal(await defaultDeviceSessionDeps.hasLiveDeviceToken!({ ...token, deviceId: null }, new Date()), false)
  assert.equal(await defaultDeviceSessionDeps.hasLiveDeviceToken!(token, new Date('2091-01-01')), false)

  const grant = { organizationId: org, memberId: member, oauthClientId: `mcp_${id}`, resource: 'https://r', kind: 'gateway' }
  await insert('mcpOAuthClient', { id: grant.oauthClientId, clientId: grant.oauthClientId, redirectUris: '[]', updatedAt: PAST })
  await insert('mcpClientGrant', { id: `grant-${id}`, ...grant, expiresAt: FUTURE, updatedAt: PAST })
  assert.deepEqual(await orgAuthDeps.loadGrant(`grant-${id}`), {
    ...grant, revokedAt: null, expiresAt: new Date(FUTURE), clientTarget: null, redirectUri: null, member: { active: true },
  })
  assert.equal((await deviceAttributionDeps.loadGrant(`grant-${id}`))?.deviceId, null)
  assert.equal(await orgAuthDeps.loadOrgId(org), org)

  assert.equal(await hasProductRole(member), false)
  assert.equal(await hasProductRole(outsider), true, 'org admins are product admins')
  await insert('productRoleAssignment', { id: `role-${id}`, organizationId: org, memberId: member, role: 'editor' })
  assert.equal(await hasProductRole(member), true)

  assert.equal(await planAccessDeps.loadCommercial(org), null)
  await insert('organizationCommercial', { organizationId: org, status: 'grace', graceEndsAt: PAST, updatedAt: PAST })
  const commercial = await planAccessDeps.loadCommercial(org)
  assert.deepEqual([commercial?.status, commercial?.seatLimit, commercial?.graceEndsAt], ['grace', 10, new Date(PAST)])
  assert.equal(await planAccessDeps.countActiveSeats(org), 2)
})

test('tool policy covers the Member, their Teams and agent clients, not other Teams', async () => {
  const entry = `entry-${id}`
  await insert('agentClientAllowlistEntry', { id: entry, organizationId: org, kind: 'client_target', value: 'cursor', status: 'pending', updatedAt: PAST })
  const rule = (n: string, subjectKind: string, subjectId: string) =>
    insert('toolPolicyRule', {
      id: `${n}-${id}`, organizationId: org, mcpServerId: 'jira', selectorKind: 'name', toolName: 'delete', subjectKind, subjectId, effect: 'deny', updatedAt: PAST,
    })
  await rule('1', 'all_members', '')
  await rule('2', 'team', team)
  await rule('3', 'team', 'someone-else')
  await rule('4', 'agent_client', entry)
  const policy = await loadToolPolicy(policyStore, { organizationId: org, memberId: member, caller: { clientTarget: 'cursor' } })
  assert.deepEqual(policy.rules.map((r) => r.id), [`1-${id}`, `2-${id}`, `4-${id}`])
  assert.deepEqual(policy.subject, { teamIds: [team], agentClientIds: [entry] }, 'a pending or blocked AI tool still matches its rules')
  assert.deepEqual(await policyStore.teamIds('another-org', member), [])
  assert.deepEqual((await policyStore.rules(org, [])).map((r) => r.id), [`1-${id}`, `4-${id}`])
})

test('the tool catalog records changes once, revives versions and pins the strictest hints', async () => {
  const tool = (name: string, destructiveHint: boolean) => ({ name, description: name, inputSchema: { type: 'object' }, annotations: { destructiveHint } })
  const record = (...tools: ReturnType<typeof tool>[]) =>
    recordToolCatalog(catalogStore, { organizationId: org, mcpServerId: 'jira', proxyMode: 'cloud_gateway', tools })
  assert.deepEqual(await record(tool('a', true)), { changes: 0 }, 'the first listing is the baseline')
  const both = await Promise.all([record(tool('a', false)), record(tool('a', false))])
  assert.equal(both[0]!.changes + both[1]!.changes, 1, 'the advisory lock keeps one change from being recorded twice')
  assert.deepEqual((await loadPinnedToolAnnotations(catalogPinStore, org, ['jira'])).jira!.a, { readOnlyHint: false, destructiveHint: true })
  assert.deepEqual(await record(tool('a', true)), { changes: 1 })
  const { rows } = await sql.query('SELECT "inputSchema", "retiredAt" IS NULL AS live FROM "mcpToolCatalogEntry" WHERE "organizationId" = $1', [org])
  assert.equal(rows.length, 2, 'the first version was revived, not duplicated')
  assert.equal(rows.filter((r) => r.live).length, 1)
  assert.deepEqual(rows[0].inputSchema, { type: 'object' })
})

test('the broker keeps one data key, serializes refreshes and drops dead accounts', async () => {
  const wrapped = [Buffer.from([1, 2, 0, 255]), Buffer.from([9])]
  await Promise.all(wrapped.map((w) => brokerDeps.keyStore.createIfAbsent(org, w)))
  const key = Buffer.from((await brokerDeps.keyStore.load(org))!)
  await brokerDeps.keyStore.createIfAbsent(org, Buffer.from([7]))
  assert.deepEqual(Buffer.from((await brokerDeps.keyStore.load(org))!), key)
  assert.ok(wrapped.some((w) => w.equals(key)))

  const [app, account] = [`app-${id}`, `account-${id}`]
  await insert('upstreamOAuthApp', { id: app, organizationId: org, mcpServerId: 'jira', issuer: 'i', tokenEndpoint: 't', clientId: 'c', scopes: null, updatedAt: PAST })
  await insert('linkedAccount', { id: account, organizationId: org, memberId: member, appId: app, updatedAt: PAST })
  assert.deepEqual((await brokerDeps.loadApp(org, 'jira'))?.scopes, [])
  assert.equal((await brokerDeps.loadAccount(member, app))?.id, account)

  await brokerDeps.touch(account)
  const touched = await sql.query('SELECT "lastUsedAt" IS NOT NULL AS used FROM "linkedAccount" WHERE id = $1', [account])
  assert.equal(touched.rows[0].used, true)
  await connector('with-headers', { headersCiphertext: Buffer.from([1, 0, 255]) })
  assert.deepEqual(Buffer.from((await brokerDeps.loadConnectorHeaders!(org, 'with-headers'))!.headersCiphertext!), Buffer.from([1, 0, 255]))
  assert.equal(await brokerDeps.loadConnectorHeaders!('another-org', 'with-headers'), null)

  let inside = 0
  const refresh = (byte: number) =>
    brokerDeps.withAccountLock(account, async (fresh, ops) => {
      assert.equal(++inside, 1, 'one holder at a time')
      await new Promise((resolve) => setTimeout(resolve, 50))
      await ops!.saveTokens(account, { accessTokenCiphertext: new Uint8Array([byte]), accessTokenExpiresAt: new Date(FUTURE) })
      inside--
      return fresh!.accessTokenCiphertext
    })
  const seen = await Promise.all([refresh(1), refresh(2)])
  assert.equal(seen.filter((s) => s === null).length, 1, 'the second holder reads what the first wrote')
  assert.deepEqual((await brokerDeps.loadAccount(member, app))?.accessTokenExpiresAt, new Date(FUTURE))
  const { rows } = await sql.query('SELECT "updatedAt" > $2 AS bumped FROM "linkedAccount" WHERE id = $1', [account, PAST])
  assert.equal(rows[0].bumped, true)

  await assert.rejects(
    brokerDeps.withAccountLock(account, async (_fresh, ops) => {
      await ops!.saveTokens(account, { accessTokenCiphertext: new Uint8Array([3]), accessTokenExpiresAt: null })
      throw new Error('provider failed')
    }),
    /provider failed/,
  )
  assert.ok((await brokerDeps.loadAccount(member, app))?.accessTokenExpiresAt, 'a failed refresh is rolled back')

  await brokerDeps.withAppLock!(app, async (fresh, ops) => {
    assert.deepEqual(fresh?.scopes, [])
    await ops!.saveAppToken(app, { accessTokenCiphertext: new Uint8Array([5]), accessTokenExpiresAt: null })
  })
  assert.deepEqual(Buffer.from((await brokerDeps.loadApp(org, 'jira'))!.accessTokenCiphertext!), Buffer.from([5]))

  await brokerDeps.withAccountLock(account, (fresh, ops) => ops!.dropAccount(fresh!, 'refresh_rejected'))
  assert.equal(await brokerDeps.loadAccount(member, app), null)
  const audit = await sql.query('SELECT action, "actorType", metadata FROM "auditLog" WHERE "organizationId" = $1', [org])
  assert.deepEqual(audit.rows, [
    { action: 'linked_account.revoke', actorType: 'system', metadata: { memberId: member, reason: 'refresh_rejected', providerRevoked: false } },
  ])
  await assert.rejects(brokerDeps.saveTokens(account, { accessTokenCiphertext: new Uint8Array([1]), accessTokenExpiresAt: null }))
})

test('skills load only published, assigned versions, in slug order', async () => {
  const pack = async (slug: string, status = 'published') => {
    await insert('skillPack', { id: `pack-${slug}-${id}`, organizationId: org, slug, displayName: slug })
    await insert('skillPackVersion', {
      id: `spv-${slug}-${id}`, skillPackId: `pack-${slug}-${id}`, version: 1, source: 'upload', sourceRef: {}, contentHash: 'c', blobKey: 'b',
      byteSize: 1, fileCount: 1, status, skillManifest: { skill: { name: slug } },
    })
  }
  await pack('zeta')
  await pack('alpha')
  await pack('draft', 'draft')
  const refs = [{ skillPackId: 'zeta', version: 1 }, { skillPackId: `pack-alpha-${id}`, version: 1 }, { skillPackId: 'draft', version: 1 }]
  assert.deepEqual((await loadAssignedSkills(org, refs))?.map((s) => [s.slug, s.version, s.skill.name]), [['alpha', 1, 'alpha'], ['zeta', 1, 'zeta']])
  assert.deepEqual(await loadAssignedSkills(org, []), [])
  assert.equal(await loadAssignedSkills('another-org', refs), null, 'off unless the organization turned it on')
})

test('invocation events are written with their attribution', async () => {
  const event = { mcpServerId: 'jira', toolName: 'search', startedAt: PAST, durationMs: 12, status: 'ok' as const }
  await emitInvocationEvents({ organizationId: org, deviceId: null, memberId: member, apiKeyId: 'k' }, [event, { ...event, status: 'error', errorClass: 'x' }])
  const { rows } = await sql.query(
    `SELECT "oauthClientId", "proxyMode", "startedAt"::text AS at, status, "errorClass" FROM "invocationEvent" WHERE "organizationId" = $1 ORDER BY status`,
    [org],
  )
  assert.deepEqual(rows, [
    { oauthClientId: 'api_key', proxyMode: null, at: '2020-01-02 03:04:05.678', status: 'error', errorClass: 'x' },
    { oauthClientId: 'api_key', proxyMode: null, at: '2020-01-02 03:04:05.678', status: 'ok', errorClass: null },
  ])
})
