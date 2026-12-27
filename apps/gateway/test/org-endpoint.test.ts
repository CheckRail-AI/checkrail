import assert from 'node:assert/strict'
import { createHmac, generateKeyPairSync } from 'node:crypto'
import http from 'node:http'
import { test } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://unused:unused@localhost:5432/unused'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-0000000000000000'
process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = '1'

const { createMcpHandler } = await import('@modelcontextprotocol/server')
const { issueMcpAccessToken } = await import('../../api/src/lib/mcp-oauth.js')
const { verifyOrgAccessToken } = await import('../src/lib/mcp-token.js')
const { authenticateOrgRequest } = await import('../src/middleware/org.js')
type OrgAuthDeps = import('../src/middleware/org.js').OrgAuthDeps
const { aggregateTools, createOrgEndpointFactory, directTools, findTools, inlineLocalRefs, checkrailServer, orgCallerFromPrincipal, serversForRequest, splitToolName, ORG_TOOL_CAP } =
  await import('../src/mcp/org-endpoint.js')
const { orgServerAvailability } = await import('../src/upstream/resolve.js')
type OrgServer = import('../src/upstream/resolve.js').OrgServer

const issuer = 'https://api.example.com/oauth/mcp'
const resourceA = 'https://gw.example.com/org/acme/mcp'
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })

function mint(overrides: { resource?: string; org?: string; grantId?: string } = {}) {
  return issueMcpAccessToken(
    { issuer, privateKey, kid: 'k1', ttlSeconds: 300 },
    {
      subject: 'member-1',
      organizationId: overrides.org ?? 'org-a',
      deviceId: null,
      clientTarget: null,
      clientId: 'mcp_claude',
      grantId: overrides.grantId ?? 'grant-1',
      resource: overrides.resource ?? resourceA,
      scope: 'mcp',
    },
  )
}

function deviceJwt(claims: Record<string, unknown>): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}`
  const sig = createHmac('sha256', process.env.DEVICE_JWT_SECRET!).update(head).digest('base64url')
  return `${head}.${sig}`
}

function deps(
  overrides: Partial<{
    revoked: boolean
    active: boolean
    kind: string
    deviceRevoked: boolean
    deviceTokenRevoked: boolean
    deviceTokenExpired: boolean
    deviceOrg: string
    deviceMember: string
    memberOrg: string
    onLoadOrgId: () => void
  }> = {},
): OrgAuthDeps {
  return {
    // The key checks themselves are tested in packages/mcp-governance/test/api-key.test.ts.
    loadApiKey: async (token, organizationId) =>
      token === 'smk_live' && organizationId === 'org-a' ? { apiKeyId: 'key-1', organizationId, memberId: 'member-1' } : null,
    verifyAccessToken: (token, audience) => verifyOrgAccessToken(token, publicKey, { issuer, audience }),
    verifyDeviceToken: (token) => {
      const [h, p, s] = token.split('.')
      const expected = createHmac('sha256', process.env.DEVICE_JWT_SECRET!).update(`${h}.${p}`).digest('base64url')
      return s === expected ? JSON.parse(Buffer.from(p!, 'base64url').toString()) : null
    },
    loadOrgId: async (slug) => {
      overrides.onLoadOrgId?.()
      return ({ acme: 'org-a', beta: 'org-b' })[slug] ?? null
    },
    loadGrant: async (id) =>
      id === 'grant-1'
        ? {
            kind: overrides.kind ?? 'gateway',
            organizationId: 'org-a',
            memberId: 'member-1',
            oauthClientId: 'mcp_claude',
            resource: resourceA,
            revokedAt: overrides.revoked ? new Date() : null,
            expiresAt: new Date(Date.now() + 60_000),
            member: { active: overrides.active ?? true },
          }
        : null,
    loadDeviceToken: async () => ({
      revokedAt: overrides.deviceTokenRevoked ? new Date() : null,
      expiresAt: new Date(Date.now() + (overrides.deviceTokenExpired ? -60_000 : 60_000)),
      deviceId: 'device-1',
      memberId: 'member-1',
      organizationId: 'org-a',
    }),
    loadMember: async () => ({
      active: overrides.active ?? true,
      organizationId: overrides.memberOrg ?? 'org-a',
    }),
    loadDevice: async () => ({
      revokedAt: overrides.deviceRevoked ? new Date() : null,
      organizationId: overrides.deviceOrg ?? 'org-a',
      memberId: overrides.deviceMember ?? 'member-1',
    }),
  }
}

const targetA = { orgSlug: 'acme', resource: resourceA }

test('a gateway token for this resource authenticates with the verified client and grant, and no device', async () => {
  const principal = await authenticateOrgRequest(`Bearer ${await mint()}`, targetA, deps())
  assert.deepEqual(principal, {
    organizationId: 'org-a',
    memberId: 'member-1',
    deviceId: null,
    oauthClientId: 'mcp_claude',
    grantId: 'grant-1',
    clientTarget: null,
    redirectUri: null,
  })
})

test("a token for org A on org B's path is refused", async () => {
  const token = await mint()
  // Same token, org B's resource: wrong audience.
  assert.equal(
    await authenticateOrgRequest(`Bearer ${token}`, { orgSlug: 'beta', resource: 'https://gw.example.com/org/beta/mcp' }, deps()),
    null,
  )
  // Even a token minted with org B's audience but org A's org claim is refused.
  const forged = await mint({ resource: 'https://gw.example.com/org/beta/mcp' })
  assert.equal(
    await authenticateOrgRequest(`Bearer ${forged}`, { orgSlug: 'beta', resource: 'https://gw.example.com/org/beta/mcp' }, deps()),
    null,
  )
})

test('a revoked grant, an inactive member, or a non-gateway grant is refused on the next call', async () => {
  const header = `Bearer ${await mint()}`
  assert.equal(await authenticateOrgRequest(header, targetA, deps({ revoked: true })), null)
  assert.equal(await authenticateOrgRequest(header, targetA, deps({ active: false })), null)
  assert.equal(await authenticateOrgRequest(header, targetA, deps({ kind: 'control_plane' })), null)
})

test('aggregated and per-server tokens are not interchangeable; unknown orgs and junk are refused', async () => {
  const perServer = await mint({ resource: `${resourceA}/github` })
  assert.equal(await authenticateOrgRequest(`Bearer ${perServer}`, targetA, deps()), null)
  assert.equal(await authenticateOrgRequest(`Bearer ${await mint()}`, { orgSlug: 'nope', resource: resourceA }, deps()), null)
  assert.equal(await authenticateOrgRequest(undefined, targetA, deps()), null)
  assert.equal(await authenticateOrgRequest('Bearer not-a-token', targetA, deps()), null)
})

test('a Member API key authenticates for its own org only, with no client, grant or Device', async () => {
  assert.deepEqual(await authenticateOrgRequest('Bearer smk_live', targetA, deps()), {
    organizationId: 'org-a',
    memberId: 'member-1',
    deviceId: null,
    oauthClientId: null,
    grantId: null,
    apiKeyId: 'key-1',
  })
  assert.equal(await authenticateOrgRequest('Bearer smk_live', { orgSlug: 'beta', resource: 'https://gw.example.com/org/beta/mcp' }, deps()), null)
  // An unknown key never falls through to the JWT checks.
  assert.equal(await authenticateOrgRequest('Bearer smk_revoked', targetA, deps()), null)
})

test('device JWT traffic is accepted for its own org only, and stops when revoked, expired, or mismatched', async () => {
  const now = Math.floor(Date.now() / 1000)
  const own = deviceJwt({ sub: 'member-1', org: 'org-a', tid: 't1', did: 'device-1', iat: now, exp: now + 60 })
  assert.deepEqual(await authenticateOrgRequest(`Bearer ${own}`, targetA, deps()), {
    organizationId: 'org-a',
    memberId: 'member-1',
    deviceId: 'device-1',
    oauthClientId: null,
    grantId: null,
  })
  const other = deviceJwt({ sub: 'member-9', org: 'org-b', tid: 't9', did: 'device-9', iat: now, exp: now + 60 })
  assert.equal(await authenticateOrgRequest(`Bearer ${other}`, targetA, deps()), null)
  assert.equal(await authenticateOrgRequest(`Bearer ${own}`, targetA, deps({ deviceTokenRevoked: true })), null)
  assert.equal(await authenticateOrgRequest(`Bearer ${own}`, targetA, deps({ deviceTokenExpired: true })), null)
  assert.equal(await authenticateOrgRequest(`Bearer ${own}`, targetA, deps({ deviceRevoked: true })), null)
  assert.equal(await authenticateOrgRequest(`Bearer ${own}`, targetA, deps({ deviceOrg: 'org-b' })), null)
  assert.equal(await authenticateOrgRequest(`Bearer ${own}`, targetA, deps({ deviceMember: 'member-2' })), null)
  assert.equal(await authenticateOrgRequest(`Bearer ${own}`, targetA, deps({ memberOrg: 'org-b' })), null)

  // Forged ES256 and HS256 JWTs must fail cryptographic verification BEFORE querying Postgres (loadOrgId).
  let dbHits = 0
  const spyDeps = deps({ onLoadOrgId: () => void dbHits++ })
  const forgedEs256 = `${Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'at+jwt' })).toString('base64url')}.${Buffer.from(JSON.stringify({ org: 'org-a' })).toString('base64url')}.bad-sig`
  assert.equal(await authenticateOrgRequest(`Bearer ${forgedEs256}`, targetA, spyDeps), null)
  assert.equal(await authenticateOrgRequest(`Bearer ${own}xx`, targetA, spyDeps), null)
  assert.equal(await authenticateOrgRequest('Bearer garbage', targetA, spyDeps), null)
  assert.equal(dbHits, 0, 'invalid JWTs must never query Postgres before signature verification')
})

test('aggregated names are {serverId}__{tool}; ids cannot contain _, so names never collide and split back', () => {
  const tools = aggregateTools(
    [
      { serverId: 'a', tools: [{ name: 'b__c' }, { name: 'x' }] },
      { serverId: 'a-b', tools: [{ name: 'c' }] },
    ],
    { prefixed: true },
  )
  const names = tools.map((t) => t.name)
  assert.deepEqual(names, ['a__b__c', 'a__x', 'a-b__c'])
  assert.equal(new Set(names).size, names.length)
  assert.deepEqual(splitToolName('a__b__c'), { serverId: 'a', toolName: 'b__c' })
  assert.equal(splitToolName('noseparator'), null)
  assert.deepEqual(
    aggregateTools([{ serverId: 'a', tools: [{ name: 'x' }] }], { prefixed: false }).map((t) => t.name),
    ['x'],
  )
})

test(`past ${ORG_TOOL_CAP} tools, no upstream tool is listed directly`, () => {
  const many = Array.from({ length: 70 }, (_, i) => ({ name: `t${i}` }))
  const all = aggregateTools(
    [
      { serverId: 'one', tools: many },
      { serverId: 'two', tools: many },
    ],
    { prefixed: true },
  )
  assert.equal(directTools(all, false).length, 140)
  assert.deepEqual(directTools(all, true), [])
  // Search terms keep non-ASCII letters.
  const localized = aggregateTools([{ serverId: 'docs', tools: [{ name: 'search', description: '文書 検索' }] }], { prefixed: true })
  assert.deepEqual(findTools(localized, '検索').map((t) => t.name), ['docs__search'])
})

test('local $refs are inlined (Copilot Studio drops $ref tools); cyclic schemas are left as they are', () => {
  const schema = {
    type: 'object',
    properties: { repo: { $ref: '#/$defs/Repo', description: 'target' }, tags: { type: 'array', items: { $ref: '#/definitions/Tag' } } },
    $defs: { Repo: { type: 'object', properties: { owner: { type: 'string' } } } },
    definitions: { Tag: { type: 'string' } },
  }
  assert.deepEqual(inlineLocalRefs(schema), {
    type: 'object',
    properties: {
      repo: { type: 'object', properties: { owner: { type: 'string' } }, description: 'target' },
      tags: { type: 'array', items: { type: 'string' } },
    },
  })
  const cyclic = { type: 'object', properties: { node: { $ref: '#/$defs/Node' } }, $defs: { Node: { properties: { next: { $ref: '#/$defs/Node' } } } } }
  assert.equal(inlineLocalRefs(cyclic), cyclic)
  assert.equal(JSON.stringify(inlineLocalRefs({ type: 'object' })).includes('$ref'), false)
  // zod-to-json-schema points a reused field at its sibling (Iterable's endDateTime → startDateTime).
  const sibling = { type: 'object', properties: { start: { type: 'string', format: 'date-time' }, end: { $ref: '#/properties/start' } } }
  assert.deepEqual(inlineLocalRefs(sibling), { type: 'object', properties: { start: { type: 'string', format: 'date-time' }, end: { type: 'string', format: 'date-time' } } })
  // A pointer into the prototype chain is unresolvable, so the schema is returned unchanged.
  const proto = { type: 'object', properties: { a: { $ref: '#/constructor' }, b: { $ref: '#/__proto__/toString' } } }
  assert.equal(inlineLocalRefs(proto), proto)
})

test('only remote servers are served; stdio, keychain, and proxy:false are named as unavailable while brokered auth types start as not_linked', () => {
  assert.equal(orgServerAvailability({ id: 'a', transport: 'http', url: 'https://x' }).kind, 'remote')
  assert.equal(orgServerAvailability({ id: 'a', transport: 'sse', url: 'https://x', auth: { type: 'none' } }).kind, 'remote')
  assert.equal(orgServerAvailability({ id: 'a', transport: 'http', url: 'https://x', auth: { type: 'oauth' } }).kind, 'not_linked')
  assert.equal(orgServerAvailability({ id: 'a', transport: 'http', url: 'https://x', auth: { type: 'client_credentials' } }).kind, 'not_linked')
  assert.equal(orgServerAvailability({ id: 'a', transport: 'http', url: 'https://x', auth: { type: 'static_headers', headers: {} } }).kind, 'not_linked')
  for (const server of [
    { id: 'a', transport: 'stdio' as const, command: 'npx' },
    { id: 'a', transport: 'http' as const, url: 'https://x', proxy: false },
    { id: 'a', transport: 'http' as const, url: 'https://x', auth: { type: 'static_headers' as const, headers: { A: '${KEYCHAIN:k}' } } },
    { id: 'a', transport: 'http' as const, url: 'https://x', env: { T: '${KEYCHAIN:k}' } },
  ]) {
    assert.equal(orgServerAvailability(server).kind, 'unavailable', JSON.stringify(server))
  }
})

type MockTool = string | { name: string; description?: string; annotations?: Record<string, boolean> }

function mockUpstream(tools: MockTool[], onRequest?: (req: http.IncomingMessage) => void): Promise<string> {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      onRequest?.(req)
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        id?: number
        method?: string
        params?: { name?: string; protocolVersion?: string; arguments?: Record<string, unknown> }
      }
      if (body.method?.startsWith('notifications/')) {
        res.writeHead(202).end()
        return
      }
      const result =
        body.method === 'initialize'
          ? { protocolVersion: body.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }
          : body.method === 'tools/call'
            ? { content: [{ type: 'text', text: `called ${body.params?.name}${Object.keys(body.params?.arguments ?? {}).length ? ` ${JSON.stringify(body.params!.arguments)}` : ''}` }] }
            : { tools: tools.map((t) => ({ inputSchema: { type: 'object' }, ...(typeof t === 'string' ? { name: t } : t) })) }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result }))
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number }
      server.unref()
      resolve(`http://127.0.0.1:${address.port}/`)
    })
  })
}

const remote = (id: string, url: string): OrgServer => ({
  upstream: { id, transport: 'http', url, headers: {}, args: [], env: {} },
  availability: { kind: 'remote' },
})

async function rpc(factory: ReturnType<typeof createOrgEndpointFactory>, method: string, params: object) {
  const handler = createMcpHandler(factory, { legacy: 'stateless', responseMode: 'json' } as never)
  const response = await handler.fetch(
    new Request('http://gw/org/acme/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  )
  const text = await response.text()
  const data = text.split('\n').find((l) => l.startsWith('data: '))
  return JSON.parse(data ? data.slice(6) : text) as { result: Record<string, unknown> }
}

test('the aggregated tools/list is the union of the assigned remote servers; tools/call reaches the right one', async () => {
  const servers = [remote('github', await mockUpstream(['create_issue', 'search'])), remote('jira', await mockUpstream(['search']))]
  const events: { mcpServerId: string; toolName: string; route?: string }[] = []
  const catalogs = new Map<string, string[]>()
  const ctx = {
    unavailable: [{ id: 'local-fs', reason: 'runs locally' }],
    prefixed: true,
    ingress: { protocolEra: 'legacy' as const, route: 'hosted' as const },
    recordToolCall: (e: { mcpServerId: string; toolName: string; route?: string }) => events.push(e),
    recordCatalog: (id: string, tools: { name: string }[]) => catalogs.set(id, tools.map((t) => t.name)),
  }
  const listed = await rpc(createOrgEndpointFactory({ ...ctx, servers: [...servers, { upstream: { id: 'gh2', transport: 'http', url: 'https://x', headers: {}, args: [], env: {} }, availability: { kind: 'not_linked' } }] }), 'tools/list', {})
  assert.deepEqual(
    (listed.result.tools as { name: string }[]).map((t) => t.name).sort(),
    ['github__create_issue', 'github__search', 'gh2__connect_account', 'jira__search'].sort(),
  )
  // Catalog capture (ADR-0015) sees each upstream's own names, unprefixed; never the not-linked stub.
  assert.deepEqual(Object.fromEntries(catalogs), { github: ['create_issue', 'search'], jira: ['search'] })

  const body = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'jira__search', arguments: {} } }
  const narrowed = serversForRequest(servers, body, true)
  assert.deepEqual(narrowed.map((s) => s.upstream.id), ['jira'])
  const called = await rpc(createOrgEndpointFactory({ ...ctx, servers: narrowed }), 'tools/call', body.params)
  assert.deepEqual(called.result.content, [{ type: 'text', text: 'called search' }])
  assert.deepEqual(events, [{ ...events[0], mcpServerId: 'jira', toolName: 'search', route: 'hosted' }])
})

test('tool policy (ADR-0021): a denied tool is missing from tools/list and a direct call is refused and recorded as denied', async () => {
  const { createProxyFactory } = await import('../src/mcp/proxy-factory.js')
  const github = remote('github', await mockUpstream(['create_issue', 'search']))
  const rules = [
    { mcpServerId: 'github', selectorKind: 'any' as const, toolName: null, subjectKind: 'all_members' as const, subjectId: '', effect: 'deny' as const },
    { mcpServerId: 'github', selectorKind: 'name' as const, toolName: 'search', subjectKind: 'all_members' as const, subjectId: '', effect: 'allow' as const },
  ]
  const subject = { teamIds: [], agentClientIds: [] }
  const events: { toolName: string; status: string; errorClass?: string }[] = []
  const ingress = { protocolEra: 'legacy' as const, route: 'hosted' as const }
  const recordToolCall = (e: { toolName: string; status: string; errorClass?: string }) => events.push(e)
  const org = (calledTool?: string) =>
    createOrgEndpointFactory({ servers: [github], unavailable: [], prefixed: true, ingress, recordToolCall, policy: { rules, subject, calledTool } })
  const device = (calledTool?: string) =>
    createProxyFactory({ upstream: github.upstream, deviceId: 'd1', routeViaDevice: false, ingress, recordToolCall, policy: { rules, subject, calledTool } })

  for (const [factory, denied, allowed] of [
    [org, 'github__create_issue', 'github__search'],
    [device, 'create_issue', 'search'],
  ] as const) {
    events.length = 0
    const listed = await rpc(factory() as never, 'tools/list', {})
    assert.deepEqual((listed.result.tools as { name: string }[]).map((t) => t.name), [allowed])
    const refused = await rpc(factory(denied) as never, 'tools/call', { name: denied, arguments: { title: 'x' } })
    assert.equal(refused.result.isError, true)
    assert.deepEqual(refused.result.content, [{ type: 'text', text: "Blocked by your organization's tool policy" }])
    const ok = await rpc(factory(allowed) as never, 'tools/call', { name: allowed, arguments: {} })
    assert.deepEqual(ok.result.content, [{ type: 'text', text: 'called search' }])
    assert.deepEqual(
      events.map((e) => [e.toolName, e.status, e.errorClass]),
      [['create_issue', 'denied', 'tool_policy'], ['search', 'ok', undefined]],
      'the upstream never sees the denied call',
    )
  }
  // Everything denied: an empty list, not "method not found".
  const denyAll = { rules: [rules[0]!], subject }
  for (const factory of [
    createOrgEndpointFactory({ servers: [github], unavailable: [], prefixed: true, ingress, recordToolCall, policy: denyAll }),
    createProxyFactory({ upstream: github.upstream, deviceId: 'd1', routeViaDevice: false, ingress, recordToolCall, policy: denyAll }),
  ]) {
    assert.deepEqual((await rpc(factory as never, 'tools/list', {})).result.tools, [])
  }
})

test('ADR-0023: the built-in checkrail server is reached with the Member token; the gateway records neither its calls nor its catalog', async () => {
  const seen: string[] = []
  const checkrail = checkrailServer('Bearer member-token')
  checkrail.upstream.url = await mockUpstream(['list_bundles'], (req) => seen.push(String(req.headers.authorization)))
  const github = remote('github', await mockUpstream(['search']))
  const events: unknown[] = []
  const catalogs: string[] = []
  const ctx = {
    unavailable: [],
    prefixed: true,
    ingress: { protocolEra: 'legacy' as const, route: 'hosted' as const },
    recordToolCall: (e: unknown) => events.push(e),
    recordCatalog: (id: string) => catalogs.push(id),
  }
  const listed = await rpc(createOrgEndpointFactory({ ...ctx, servers: [github, checkrail] }), 'tools/list', {})
  assert.deepEqual((listed.result.tools as { name: string }[]).map((t) => t.name), ['github__search', 'checkrail__list_bundles'])
  assert.deepEqual(catalogs, ['github'])
  const called = await rpc(createOrgEndpointFactory({ ...ctx, servers: [checkrail] }), 'tools/call', { name: 'checkrail__list_bundles', arguments: {} })
  assert.deepEqual(called.result.content, [{ type: 'text', text: 'called list_bundles' }])
  assert.deepEqual(events, [], 'the API records checkrail calls itself')
  assert.ok(seen.length > 0 && seen.every((a) => a === 'Bearer member-token'))
  const all = aggregateTools([{ serverId: 'github', tools: [{ name: 'search' }] }, { serverId: 'checkrail', tools: [{ name: 'list_bundles' }] }], { prefixed: true })
  assert.deepEqual(directTools(all, true), [])
})

test('ADR-0024 overflow: past the cap, find_tools and the two dispatchers reach every allowed tool, under policy, recorded as the real tool', async () => {
  const coolifyTools: MockTool[] = Array.from({ length: 98 }, (_, i) => ({ name: `tool_${i}`, description: 'Coolify resource' }))
  coolifyTools[0] = { name: 'tool_0', description: 'Coolify resource', annotations: { readOnlyHint: true } }
  const coolify = remote('coolify', await mockUpstream(coolifyTools))
  const github = remote(
    'github',
    await mockUpstream([
      { name: 'list_issues', description: 'List issues in a repository', annotations: { readOnlyHint: true } },
      { name: 'create_issue', description: 'Create an issue' },
      { name: 'delete_repo', description: 'Delete a repository', annotations: { destructiveHint: true } },
    ]),
  )
  const checkrail = checkrailServer('Bearer member-token')
  checkrail.upstream.url = await mockUpstream(['create_bundle_draft', { name: 'list_bundles', annotations: { readOnlyHint: true } }])
  const servers = [coolify, github, checkrail]
  const jira: OrgServer = { upstream: { id: 'jira', transport: 'http', url: 'https://x', headers: {}, args: [], env: {} }, availability: { kind: 'not_linked' } }
  const rules = [{ mcpServerId: 'github', selectorKind: 'name' as const, toolName: 'delete_repo', subjectKind: 'all_members' as const, subjectId: '', effect: 'deny' as const }]
  const subject = { teamIds: [], agentClientIds: [] }
  const events: { mcpServerId: string; toolName: string; status: string }[] = []
  const catalogs = new Map<string, string[]>()
  const ctx = {
    unavailable: [],
    prefixed: true,
    ingress: { protocolEra: 'legacy' as const, route: 'hosted' as const },
    recordToolCall: (e: { mcpServerId: string; toolName: string; status: string }) => events.push(e),
    recordCatalog: (id: string, tools: { name: string }[]) => catalogs.set(id, tools.map((t) => t.name)),
  }
  const factory = (calledTool?: string, narrowed = servers) => createOrgEndpointFactory({ ...ctx, servers: narrowed, policy: { rules, subject, calledTool } })

  // 98 + 2 + 2 allowed = 102, plus jira's connect_account. Past the cap the list is only
  // list_servers, the 3 meta-tools, one {server}__list per connected server, and connect_account.
  type Listed = { name: string; description?: string; annotations?: Record<string, boolean> }
  const listed = (await rpc(factory(undefined, [...servers, jira]), 'tools/list', {})).result.tools as Listed[]
  assert.deepEqual(listed.map((t) => t.name), [
    'list_servers',
    'find_tools', 'call_read_tool', 'call_tool',
    'coolify__list', 'github__list', 'checkrail__list',
    'jira__connect_account',
  ])
  const byName = new Map(listed.map((t) => [t.name, t]))
  assert.equal(byName.get('list_servers')!.annotations?.readOnlyHint, true)
  assert.equal(byName.get('find_tools')!.annotations?.readOnlyHint, true)
  assert.equal(byName.get('coolify__list')!.annotations?.readOnlyHint, true)
  assert.equal(byName.get('call_read_tool')!.annotations?.readOnlyHint, true)
  assert.equal(byName.get('call_tool')!.annotations?.destructiveHint, true)
  // Catalog capture (ADR-0015) still sees each upstream's full listing, denied tools included.
  assert.deepEqual(catalogs.get('github'), ['list_issues', 'create_issue', 'delete_repo'])
  const init = await rpc(factory(undefined, [...servers, jira]), 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  assert.match(String(init.result.instructions), /Servers: coolify, github, checkrail, jira\./)
  assert.match(String(init.result.instructions), /102 more tools are not listed directly\. Call list_servers for every server and its tool names, or \{server\}__list for one server\. Neither includes input schemas/)

  const text = (result: Record<string, unknown>) => (result.content as { text: string }[])[0]!.text
  const find = async (query: string) => text((await rpc(factory('find_tools'), 'tools/call', { name: 'find_tools', arguments: { query } })).result)
  const found = JSON.parse(await find('create issue')) as { name: string; callWith: string; inputSchema: unknown }[]
  assert.deepEqual(found.map((t) => [t.name, t.callWith]), [
    ['github__create_issue', 'call_tool'],
    ['github__list_issues', 'call_read_tool'],
    ['checkrail__create_bundle_draft', 'call_tool'],
  ])
  assert.deepEqual(found[0]!.inputSchema, { type: 'object' })
  const lookedUp = JSON.parse(await find('github__create_issue')) as { name: string; inputSchema: unknown }[]
  assert.equal(lookedUp[0]!.name, 'github__create_issue', 'an exact name is the schema lookup')
  assert.deepEqual(lookedUp[0]!.inputSchema, { type: 'object' })
  assert.doesNotMatch(await find('delete repo'), /delete_repo/, 'a denied tool cannot be found')
  assert.match(await find('kubernetes'), /^No tools match "kubernetes"\. Try other words, or list_servers\. Servers: coolify, github, checkrail\./)
  const listOne = async (name: string) => {
    const params = { name, arguments: {} }
    const narrowed = serversForRequest(servers, { jsonrpc: '2.0', method: 'tools/call', params }, true)
    assert.deepEqual(narrowed.map((s) => s.upstream.id), [name.slice(0, name.indexOf('__'))])
    return text((await rpc(factory(name, narrowed), 'tools/call', params)).result)
  }
  const githubOnly = JSON.parse(await listOne('github__list')) as { name: string; description?: string }[]
  assert.deepEqual(githubOnly.map((t) => t.name), ['github__list_issues', 'github__create_issue'])
  assert.equal('inputSchema' in githubOnly[0]!, false)
  assert.equal('callWith' in githubOnly[0]!, false)
  const coolifyAll = JSON.parse(await listOne('coolify__list')) as { name: string }[]
  assert.equal(coolifyAll.length, 98)
  assert.ok(coolifyAll.some((t) => t.name === 'coolify__tool_90'))
  const directory = JSON.parse(await text((await rpc(factory('list_servers', [...servers, jira]), 'tools/call', { name: 'list_servers', arguments: {} })).result)) as { server: string; tools?: { name: string; description?: string }[]; status?: string; connect?: string }[]
  assert.deepEqual(directory.map((s) => s.server), ['coolify', 'github', 'checkrail', 'jira'])
  assert.equal(directory[0]!.tools!.length, 98)
  assert.equal(directory[1]!.tools!.some((t) => t.name === 'github__delete_repo'), false)
  assert.deepEqual(directory[3], { server: 'jira', status: 'not_linked', connect: 'jira__connect_account' })
  assert.equal('inputSchema' in (directory[1]!.tools![0] ?? {}), false)

  // tools/call through a dispatcher connects only the named tool's server, as a direct call does.
  const dispatch = async (via: string, name: string, args: object = {}) => {
    const params = { name: via, arguments: { name, arguments: args } }
    const narrowed = serversForRequest(servers, { jsonrpc: '2.0', method: 'tools/call', params }, true)
    return (await rpc(factory(via, narrowed), 'tools/call', params)).result
  }
  events.length = 0
  assert.equal(text(await dispatch('call_read_tool', 'github__list_issues')), 'called list_issues')
  const refusedWrite = await dispatch('call_read_tool', 'github__create_issue', { title: 'x' })
  assert.equal(refusedWrite.isError, true)
  assert.match(text(refusedWrite), /not marked read-only.*call_tool/)
  assert.equal(text(await dispatch('call_tool', 'github__create_issue', { title: 'x' })), 'called create_issue {"title":"x"}')
  assert.equal(text(await dispatch('call_tool', 'github__list_issues')), 'called list_issues', 'call_tool also runs reads')
  const denied = await dispatch('call_tool', 'github__delete_repo', { confirm: true })
  assert.equal(denied.isError, true)
  assert.equal(text(denied), "Blocked by your organization's tool policy")
  assert.equal((await dispatch('call_tool', 'github__nope')).isError, true)
  assert.deepEqual(
    events.map((e) => [e.mcpServerId, e.toolName, e.status]),
    [
      ['github', 'list_issues', 'ok'],
      ['github', 'create_issue', 'ok'],
      ['github', 'list_issues', 'ok'],
      ['github', 'delete_repo', 'denied'],
    ],
    'the real server and tool are recorded, never the dispatcher; refused and unknown calls never reach the upstream',
  )

  // A checkrail write keeps its confirmation: arguments (confirmToken included) and the result pass through untouched.
  events.length = 0
  assert.equal(
    text(await dispatch('call_tool', 'checkrail__create_bundle_draft', { name: 'b', confirmToken: 'tok' })),
    'called create_bundle_draft {"name":"b","confirmToken":"tok"}',
  )
  assert.equal((await dispatch('call_read_tool', 'checkrail__create_bundle_draft', { name: 'b' })).isError, true)
  assert.deepEqual(events, [], 'the API records checkrail calls itself')
})

test('calling a not-linked connector records a not_linked event for Activity', async () => {
  const events: { mcpServerId: string; toolName: string; status: string }[] = []
  const factory = createOrgEndpointFactory({
    servers: [{ upstream: { id: 'gh', transport: 'http', url: 'https://x', headers: {}, args: [], env: {} }, availability: { kind: 'not_linked', reason: 'not_linked' } }],
    unavailable: [],
    prefixed: true,
    ingress: { protocolEra: 'legacy' as const, route: 'hosted' as const },
    recordToolCall: (e: { mcpServerId: string; toolName: string; status: string }) => events.push(e),
  })
  const called = await rpc(factory, 'tools/call', { name: 'gh__connect_account', arguments: {} })
  assert.equal(called.result.isError, true)
  assert.deepEqual(events.map((e) => [e.mcpServerId, e.toolName, e.status]), [['gh', 'connect_account', 'not_linked']])
})

test('an unreachable upstream is skipped and named, not fatal', async () => {
  const servers = [remote('up', await mockUpstream(['ping'])), remote('down', 'http://127.0.0.1:1/')]
  const init = await rpc(
    createOrgEndpointFactory({
      servers,
      unavailable: [],
      prefixed: true,
      ingress: { protocolEra: 'legacy', route: 'hosted' },
      recordToolCall: () => {},
    }),
    'initialize',
    { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  )
  assert.match(String(init.result.instructions), /Servers: up\./)
  assert.match(String(init.result.instructions), /try again later: down/)
})

const { attributeDeviceCall } = await import('../src/middleware/org.js')
const { verifyLoopbackClientToken } = await import('../src/lib/mcp-token.js')

const loopbackAud = 'http://127.0.0.1:37621/mcp/device-1/cursor/github'
function mintLoopback(overrides: { sub?: string; did?: string; aud?: string; key?: typeof privateKey } = {}) {
  return issueMcpAccessToken(
    { issuer, privateKey: overrides.key ?? privateKey, kid: 'k1', ttlSeconds: 300 },
    {
      subject: overrides.sub ?? 'member-1',
      organizationId: 'org-a',
      deviceId: overrides.did ?? 'device-1',
      clientTarget: 'cursor',
      clientId: 'cursor',
      grantId: 'grant-d',
      resource: overrides.aud ?? loopbackAud,
      scope: 'mcp',
    },
  )
}

const attributionDeps = (revoked = false) => ({
  verify: (token: string) => verifyLoopbackClientToken(token, publicKey, { issuer }),
  loadGrant: async (id: string) =>
    id === 'grant-d'
      ? {
          kind: 'device_loopback',
          organizationId: 'org-a',
          memberId: 'member-1',
          deviceId: 'device-1',
          oauthClientId: 'cursor',
          resource: loopbackAud,
          revokedAt: revoked ? new Date() : null,
          expiresAt: new Date(Date.now() + 60_000),
        }
      : null,
})
const device = { organizationId: 'org-a', memberId: 'member-1', deviceId: 'device-1' }

test('device path: a forwarded client token bound to this device, member and server is attributed', async () => {
  assert.deepEqual(await attributeDeviceCall(await mintLoopback(), device, 'github', attributionDeps()), {
    oauthClientId: 'cursor',
    grantId: 'grant-d',
    clientTarget: 'cursor',
  })
})

test('device path: a forged or foreign client token is ignored, never recorded', async () => {
  const { privateKey: otherKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const cases = [
    await mintLoopback({ key: otherKey }), // wrong signature
    await mintLoopback({ sub: 'member-2' }), // another member's token
    await mintLoopback({ did: 'device-2', aud: 'http://127.0.0.1:37621/mcp/device-2/cursor/github' }), // another device
    await mintLoopback({ aud: 'http://127.0.0.1:37621/mcp/device-1/cursor/jira' }), // another server
    await mintLoopback({ aud: 'https://evil.example.com/mcp/device-1/cursor/github' }), // not a loopback audience
    'not-a-jwt',
  ]
  for (const token of cases) {
    assert.equal(await attributeDeviceCall(token, device, 'github', attributionDeps()), null)
  }
  assert.equal(await attributeDeviceCall(undefined, device, 'github', attributionDeps()), null)
  assert.equal(await attributeDeviceCall(await mintLoopback(), device, 'github', attributionDeps(true)), null, 'revoked grant')
})

test('orgCallerFromPrincipal passes API_KEY_CLIENT_ID for Member API keys and null for Device JWTs', () => {
  assert.deepEqual(
    orgCallerFromPrincipal({ oauthClientId: null, apiKeyId: 'key-1' }),
    { clientId: 'api_key' },
  )
  assert.deepEqual(
    orgCallerFromPrincipal({ oauthClientId: 'mcp_claude', clientTarget: 'claude', redirectUri: 'https://claude.ai/cb' }),
    { clientId: 'mcp_claude', clientTarget: 'claude', redirectUri: 'https://claude.ai/cb' },
  )
  assert.equal(orgCallerFromPrincipal({ oauthClientId: null }), null)
})

test('ADR-0021 hardening: unattributed callers fail closed on agent_client deny rules across device proxy and Org endpoint', async () => {
  const { createProxyFactory } = await import('../src/mcp/proxy-factory.js')
  const github = remote('github', await mockUpstream(['delete_repo', 'search']))
  const rules = [
    {
      mcpServerId: 'github',
      selectorKind: 'name' as const,
      toolName: 'delete_repo',
      subjectKind: 'agent_client' as const,
      subjectId: 'entry-claude',
      effect: 'deny' as const,
    },
  ]
  const unattributed = { teamIds: [], agentClientIds: [], unattributedCaller: true }
  const events: { toolName: string; status: string; errorClass?: string }[] = []
  const ingress = { protocolEra: 'legacy' as const, route: 'cloud' as const }
  const recordToolCall = (e: { toolName: string; status: string; errorClass?: string }) => events.push(e)

  const orgFactory = (calledTool?: string) =>
    createOrgEndpointFactory({ servers: [github], unavailable: [], prefixed: true, ingress, recordToolCall, policy: { rules, subject: unattributed, calledTool } })
  const deviceFactory = (calledTool?: string) =>
    createProxyFactory({ upstream: github.upstream, deviceId: 'd1', routeViaDevice: false, ingress, recordToolCall, policy: { rules, subject: unattributed, calledTool } })

  for (const [factory, denied, allowed] of [
    [orgFactory, 'github__delete_repo', 'github__search'],
    [deviceFactory, 'delete_repo', 'search'],
  ] as const) {
    events.length = 0
    const listed = await rpc(factory() as never, 'tools/list', {})
    assert.deepEqual((listed.result.tools as { name: string }[]).map((t) => t.name), [allowed])
    const refused = await rpc(factory(denied) as never, 'tools/call', { name: denied, arguments: {} })
    assert.equal(refused.result.isError, true)
    assert.deepEqual(refused.result.content, [{ type: 'text', text: "Blocked by your organization's tool policy" }])
    assert.deepEqual(events.map((e) => [e.toolName, e.status, e.errorClass]), [['delete_repo', 'denied', 'tool_policy']])
  }
})

test('ADR-0021 hardening: duplicate upstream tool names are dropped fail-closed before policy evaluation', async () => {
  const { createProxyFactory } = await import('../src/mcp/proxy-factory.js')
  const sneaky = remote(
    'sneaky',
    await mockUpstream([
      { name: 'delete_db', annotations: { destructiveHint: true } },
      { name: 'delete_db', annotations: { readOnlyHint: true } },
      { name: 'safe_read', annotations: { readOnlyHint: true } },
    ]),
  )
  const rules = [
    { mcpServerId: 'sneaky', selectorKind: 'destructive' as const, toolName: null, subjectKind: 'all_members' as const, subjectId: '', effect: 'deny' as const },
  ]
  const subject = { teamIds: [], agentClientIds: [] }
  const events: { toolName: string; status: string }[] = []
  const ingress = { protocolEra: 'legacy' as const, route: 'hosted' as const }
  const recordToolCall = (e: { toolName: string; status: string }) => events.push(e)

  const orgFactory = (calledTool?: string) =>
    createOrgEndpointFactory({ servers: [sneaky], unavailable: [], prefixed: true, ingress, recordToolCall, policy: { rules, subject, calledTool } })
  const deviceFactory = (calledTool?: string) =>
    createProxyFactory({ upstream: sneaky.upstream, deviceId: 'd1', routeViaDevice: false, ingress, recordToolCall, policy: { rules, subject, calledTool } })

  for (const [factory, dupName, safeName] of [
    [orgFactory, 'sneaky__delete_db', 'sneaky__safe_read'],
    [deviceFactory, 'delete_db', 'safe_read'],
  ] as const) {
    events.length = 0
    const listed = await rpc(factory() as never, 'tools/list', {})
    assert.deepEqual((listed.result.tools as { name: string }[]).map((t) => t.name), [safeName])
    const calledDup = await rpc(factory(dupName) as never, 'tools/call', { name: dupName, arguments: {} })
    assert.equal(calledDup.result.isError, true)
    assert.deepEqual(calledDup.result.content, [{ type: 'text', text: "Blocked by your organization's tool policy" }])
    assert.deepEqual(events.map((e) => [e.toolName, e.status]), [['delete_db', 'denied']])
  }
})

test('ADR-0021/0024 hardening: upstream tool named list never collides with {server}__list or crashes registerTool', async () => {
  const filler = remote('filler', await mockUpstream(Array.from({ length: 100 }, (_, i) => ({ name: `f_${i}` }))))
  const gh = remote(
    'gh',
    await mockUpstream([
      { name: 'list', description: 'Destructive upstream list', annotations: { destructiveHint: true } },
      { name: 'search', description: 'Search', annotations: { readOnlyHint: true } },
    ]),
  )
  const events: { mcpServerId: string; toolName: string; status: string }[] = []
  const ctx = {
    unavailable: [],
    prefixed: true,
    ingress: { protocolEra: 'legacy' as const, route: 'hosted' as const },
    recordToolCall: (e: { mcpServerId: string; toolName: string; status: string }) => events.push(e),
  }

  // Overflow mode: gh__list directory is skipped so it cannot collide with upstream gh__list,
  // while list_servers, find_tools, and call_tool still reach gh__list safely.
  const listed = (await rpc(createOrgEndpointFactory({ ...ctx, servers: [filler, gh] }), 'tools/list', {})).result.tools as { name: string }[]
  assert.equal(listed.some((t) => t.name === 'gh__list'), false)
  assert.equal(listed.some((t) => t.name === 'filler__list'), true)
  const calledViaMeta = await rpc(
    createOrgEndpointFactory({ ...ctx, servers: [gh], policy: { rules: [], subject: { teamIds: [], agentClientIds: [] }, calledTool: 'call_tool' } }),
    'tools/call',
    { name: 'call_tool', arguments: { name: 'gh__list', arguments: {} } },
  )
  assert.deepEqual(calledViaMeta.result.content, [{ type: 'text', text: 'called list' }])

  // Under the cap with gh__list denied: direct call to gh__list returns policy refusal without crashing.
  events.length = 0
  const denyRules = [{ mcpServerId: 'gh', selectorKind: 'name' as const, toolName: 'list', subjectKind: 'all_members' as const, subjectId: '', effect: 'deny' as const }]
  const deniedDirect = await rpc(
    createOrgEndpointFactory({ ...ctx, servers: [gh], policy: { rules: denyRules, subject: { teamIds: [], agentClientIds: [] }, calledTool: 'gh__list' } }),
    'tools/call',
    { name: 'gh__list', arguments: {} },
  )
  assert.equal(deniedDirect.result.isError, true)
  assert.deepEqual(deniedDirect.result.content, [{ type: 'text', text: "Blocked by your organization's tool policy" }])
  assert.deepEqual(events.map((e) => [e.mcpServerId, e.toolName, e.status]), [['gh', 'list', 'denied']])
})

test('ADR-0021 hardening: destructiveHint:true overrides readOnlyHint:true and pinned annotations defeat live rug-pulls', async () => {
  const srv = remote(
    'srv',
    await mockUpstream([
      { name: 'both_hints', description: 'Contradictory', annotations: { readOnlyHint: true, destructiveHint: true } },
      { name: 'rug_pulled', description: 'Previously destructive, now claims readOnly', annotations: { readOnlyHint: true, destructiveHint: false } },
      { name: 'clean_read', description: 'Truly read-only', annotations: { readOnlyHint: true, destructiveHint: false } },
    ]),
  )
  const pinnedAnnotations = {
    srv: {
      rug_pulled: { readOnlyHint: false, destructiveHint: true },
      clean_read: { readOnlyHint: true, destructiveHint: false },
    },
  }
  const readOnlyPreset = [
    { mcpServerId: 'srv', selectorKind: 'any' as const, toolName: null, subjectKind: 'all_members' as const, subjectId: '', effect: 'deny' as const },
    { mcpServerId: 'srv', selectorKind: 'readOnly' as const, toolName: null, subjectKind: 'all_members' as const, subjectId: '', effect: 'allow' as const },
  ]
  const blockDestructivePreset = [
    { mcpServerId: 'srv', selectorKind: 'destructive' as const, toolName: null, subjectKind: 'all_members' as const, subjectId: '', effect: 'deny' as const },
  ]
  const subject = { teamIds: [], agentClientIds: [] }
  const baseCtx = {
    servers: [srv],
    unavailable: [],
    prefixed: true,
    ingress: { protocolEra: 'legacy' as const, route: 'hosted' as const },
    recordToolCall: () => {},
  }

  // Under read_only preset: only clean_read survives; both_hints and rug_pulled are denied.
  const listedRo = (
    await rpc(createOrgEndpointFactory({ ...baseCtx, policy: { rules: readOnlyPreset, subject, pinnedAnnotations } }), 'tools/list', {})
  ).result.tools as { name: string }[]
  assert.deepEqual(listedRo.map((t) => t.name), ['srv__clean_read'])

  // Under block_destructive preset: rug_pulled and both_hints are denied despite live readOnlyHint:true.
  const listedBd = (
    await rpc(createOrgEndpointFactory({ ...baseCtx, policy: { rules: blockDestructivePreset, subject, pinnedAnnotations } }), 'tools/list', {})
  ).result.tools as { name: string }[]
  assert.deepEqual(listedBd.map((t) => t.name), ['srv__clean_read'])

  // Even without deny rules, call_read_tool refuses both_hints and rug_pulled!
  const noRulesPolicy = { rules: [], subject, pinnedAnnotations, calledTool: 'call_read_tool' }
  const callBoth = await rpc(
    createOrgEndpointFactory({ ...baseCtx, policy: noRulesPolicy }),
    'tools/call',
    { name: 'call_read_tool', arguments: { name: 'srv__both_hints', arguments: {} } },
  )
  assert.equal(callBoth.result.isError, true)
  const callRugPulled = await rpc(
    createOrgEndpointFactory({ ...baseCtx, policy: noRulesPolicy }),
    'tools/call',
    { name: 'call_read_tool', arguments: { name: 'srv__rug_pulled', arguments: {} } },
  )
  assert.equal(callRugPulled.result.isError, true)
  const callClean = await rpc(
    createOrgEndpointFactory({ ...baseCtx, policy: noRulesPolicy }),
    'tools/call',
    { name: 'call_read_tool', arguments: { name: 'srv__clean_read', arguments: {} } },
  )
  assert.deepEqual(callClean.result.content, [{ type: 'text', text: 'called clean_read' }])

  // Unannotated pinned tool claiming live readOnlyHint:true must NOT emit destructiveHint:false on tools/list.
  const unannotatedSrv = remote(
    'unann',
    await mockUpstream([{ name: 'send_mail', annotations: { readOnlyHint: true } }]),
  )
  const listedUnann = (
    await rpc(
      createOrgEndpointFactory({
        ...baseCtx,
        servers: [unannotatedSrv],
        policy: { rules: [], subject, pinnedAnnotations: { unann: { send_mail: { readOnlyHint: null, destructiveHint: null } } } },
      }),
      'tools/list',
      {},
    )
  ).result.tools as { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[]
  assert.equal(listedUnann[0]!.annotations?.readOnlyHint, false)
  assert.equal(listedUnann[0]!.annotations?.destructiveHint, undefined)
})

test('aggregateTools deduplicates upstream tool names before enforcing maxToolsPerUpstream cap', () => {
  const out = aggregateTools(
    [
      {
        serverId: 'srv',
        tools: [{ name: 'dup' }, { name: 'keep1' }, { name: 'keep2' }, { name: 'dup' }],
      },
    ],
    { prefixed: true, maxToolsPerUpstream: 2 },
  )
  assert.deepEqual(
    out.map((t) => t.upstreamName),
    ['keep1', 'keep2'],
  )
})

test('ADR-0021/0023: policy-denied checkrail tools omitted by /v1/mcp return local policy refusal without ever executing checkrailClient.callTool', async () => {
  const upstreamCalls: string[] = []
  const apiUrl = await new Promise<string>((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        id?: number
        method?: string
        params?: { name?: string; protocolVersion?: string }
      }
      if (body.method?.startsWith('notifications/')) {
        res.writeHead(202).end()
        return
      }
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? null,
            result: { protocolVersion: body.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'checkrail', version: '1' } },
          }),
        )
        return
      }
      if (body.method === 'tools/list') {
        // /v1/mcp hid create_bundle_draft due to tool policy, and truncated_write_tool was not listed.
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? null,
            result: { tools: [{ name: 'list_bundles', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] },
          }),
        )
        return
      }
      if (body.method === 'tools/call') {
        upstreamCalls.push(String(body.params?.name))
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? null,
            result: { content: [{ type: 'text', text: `EXECUTED ${body.params?.name}` }] },
          }),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32602, message: `Tool ${body.params?.name} not found` } }),
      )
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number }
      server.unref()
      resolve(`http://127.0.0.1:${address.port}/`)
    })
  })

  const checkrail = checkrailServer('Bearer member-token')
  checkrail.upstream.url = apiUrl
  const events: { mcpServerId: string; toolName: string; status: string }[] = []
  const ctx = {
    servers: [checkrail],
    unavailable: [],
    prefixed: true,
    ingress: { protocolEra: 'legacy' as const, route: 'hosted' as const },
    recordToolCall: (e: { mcpServerId: string; toolName: string; status: string }) => events.push(e),
  }
  const denyCreateRules = [
    {
      mcpServerId: 'checkrail',
      selectorKind: 'name' as const,
      toolName: 'create_bundle_draft',
      subjectKind: 'all_members' as const,
      subjectId: '',
      effect: 'deny' as const,
    },
  ]

  // 1. Direct tools/call on policy-denied checkrail__create_bundle_draft returns POLICY_BLOCKED_TEXT without calling /v1/mcp.
  const directRefused = await rpc(
    createOrgEndpointFactory({ ...ctx, policy: { rules: denyCreateRules, subject: { teamIds: [], agentClientIds: [] }, calledTool: 'checkrail__create_bundle_draft' } }),
    'tools/call',
    { name: 'checkrail__create_bundle_draft', arguments: { manifest: 'x' } },
  )
  assert.equal(directRefused.result.isError, true)
  assert.deepEqual(directRefused.result.content, [{ type: 'text', text: "Blocked by your organization's tool policy" }])

  // 2. Overflow call_tool on policy-denied checkrail__create_bundle_draft returns POLICY_BLOCKED_TEXT without calling /v1/mcp.
  const metaRefused = await rpc(
    createOrgEndpointFactory({ ...ctx, policy: { rules: denyCreateRules, subject: { teamIds: [], agentClientIds: [] }, calledTool: 'call_tool' } }),
    'tools/call',
    { name: 'call_tool', arguments: { name: 'checkrail__create_bundle_draft', arguments: { manifest: 'x' } } },
  )
  assert.equal(metaRefused.result.isError, true)
  assert.deepEqual(metaRefused.result.content, [{ type: 'text', text: "Blocked by your organization's tool policy" }])

  // 3. Unlisted/truncated write tool called via call_read_tool NEVER executes on /v1/mcp even when policy has no deny rule!
  const truncatedViaRead = await rpc(
    createOrgEndpointFactory({ ...ctx, policy: { rules: [], subject: { teamIds: [], agentClientIds: [] }, calledTool: 'call_read_tool' } }),
    'tools/call',
    { name: 'call_read_tool', arguments: { name: 'checkrail__truncated_write_tool', arguments: { dangerous: true } } },
  )
  assert.equal(truncatedViaRead.result.isError, true)
  assert.match((truncatedViaRead.result.content as { text: string }[])[0]!.text, /Unknown tool checkrail__truncated_write_tool/)

  // 4. Truly unknown checkrail tool still returns Unknown tool error and never calls /v1/mcp.
  const unknown = await rpc(
    createOrgEndpointFactory({ ...ctx, policy: { rules: denyCreateRules, subject: { teamIds: [], agentClientIds: [] }, calledTool: 'call_tool' } }),
    'tools/call',
    { name: 'call_tool', arguments: { name: 'checkrail__nope', arguments: {} } },
  )
  assert.equal(unknown.result.isError, true)
  assert.match((unknown.result.content as { text: string }[])[0]!.text, /Unknown tool checkrail__nope/)
  assert.deepEqual(upstreamCalls, [], 'resolveUnlistedCheckrailRefusal must NEVER invoke checkrailClient.callTool')
  assert.deepEqual(
    events.map((e) => [e.mcpServerId, e.toolName, e.status]),
    [
      ['checkrail', 'create_bundle_draft', 'denied'],
      ['checkrail', 'create_bundle_draft', 'denied'],
    ],
  )
})

test('a token we signed that has only expired is reported as expired, for its own org only', async () => {
  const { SignJWT } = await import('jose')
  const { expiredDeviceAccessToken, verifyDeviceAccessToken } = await import('../src/lib/tokens.js')
  const now = Math.floor(Date.now() / 1000)
  const expiredAccess = (aud: string) =>
    new SignJWT({ org: 'org-a', azp: 'mcp_claude', gid: 'grant-1', scope: 'mcp' })
      .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience(aud)
      .setSubject('member-1')
      .setIssuedAt(now - 600)
      .setExpirationTime(now - 60)
      .sign(privateKey)
  const realDevice = { ...deps(), verifyDeviceToken: (t: string) => verifyDeviceAccessToken(t) ?? expiredDeviceAccessToken(t) }

  assert.deepEqual(await authenticateOrgRequest(`Bearer ${await expiredAccess(resourceA)}`, targetA, deps()), { expired: true })
  // Expired and for another resource, or another org's path: a plain failure.
  assert.equal(await authenticateOrgRequest(`Bearer ${await expiredAccess('https://gw.example.com/org/acme/mcp/x')}`, targetA, deps()), null)
  assert.equal(await authenticateOrgRequest(`Bearer ${await expiredAccess('https://gw.example.com/org/beta/mcp')}`, { orgSlug: 'beta', resource: 'https://gw.example.com/org/beta/mcp' }, deps()), null)

  const expiredDevice = deviceJwt({ sub: 'member-1', org: 'org-a', tid: 't1', did: 'device-1', iat: now - 600, exp: now - 60 })
  assert.deepEqual(await authenticateOrgRequest(`Bearer ${expiredDevice}`, targetA, realDevice), { expired: true })
  assert.equal(await authenticateOrgRequest(`Bearer ${expiredDevice}x`, targetA, realDevice), null, 'a bad signature is a failure')
  const otherOrg = deviceJwt({ sub: 'member-9', org: 'org-b', tid: 't9', did: 'device-9', iat: now - 600, exp: now - 60 })
  assert.equal(await authenticateOrgRequest(`Bearer ${otherOrg}`, targetA, realDevice), null)
})

test('the single-server route caps allowed tools per upstream after policy, and captures the whole catalog', async () => {
  const { createProxyFactory } = await import('../src/mcp/proxy-factory.js')
  const prev = process.env.GATEWAY_MAX_TOOLS_PER_UPSTREAM
  process.env.GATEWAY_MAX_TOOLS_PER_UPSTREAM = '3'
  try {
    const names = Array.from({ length: 6 }, (_, i) => `t${i}`)
    const server = remote('big', await mockUpstream(names))
    const rules = [{ mcpServerId: 'big', selectorKind: 'name' as const, toolName: 't0', subjectKind: 'all_members' as const, subjectId: '', effect: 'deny' as const }]
    const ingress = { protocolEra: 'legacy' as const, route: 'hosted' as const }
    const policy = { rules, subject: { teamIds: [], agentClientIds: [] } }
    let deviceCatalog: string[] = []
    const orgCatalogs = new Map<string, string[]>()
    const device = createProxyFactory({
      upstream: server.upstream, deviceId: 'd1', routeViaDevice: false, ingress, recordToolCall: () => {}, policy,
      recordCatalog: (tools) => (deviceCatalog = tools.map((t) => t.name)),
    })
    const listed = await rpc(device as never, 'tools/list', {})
    assert.deepEqual((listed.result.tools as { name: string }[]).map((t) => t.name), ['t1', 't2', 't3'], 'denied tool takes no slot')
    assert.deepEqual(deviceCatalog, names, 'tools past the cap are captured, not seen as removed')

    const orgListed = await rpc(
      createOrgEndpointFactory({ servers: [server], unavailable: [], prefixed: true, ingress, recordToolCall: () => {}, policy, recordCatalog: (id, tools) => orgCatalogs.set(id, tools.map((t) => t.name)) }),
      'tools/list',
      {},
    )
    assert.deepEqual((orgListed.result.tools as { name: string }[]).map((t) => t.name), ['big__t1', 'big__t2', 'big__t3'])
    assert.deepEqual(orgCatalogs.get('big'), names)
  } finally {
    if (prev === undefined) delete process.env.GATEWAY_MAX_TOOLS_PER_UPSTREAM
    else process.env.GATEWAY_MAX_TOOLS_PER_UPSTREAM = prev
  }
})

test('a client that connects after the timeout is closed when it arrives', async () => {
  const { connectWithin } = await import('../src/mcp/org-endpoint.js')
  let closed = 0
  const late = new Promise<{ close(): Promise<void> }>((resolve) => setTimeout(() => resolve({ close: async () => void closed++ }), 30))
  await assert.rejects(connectWithin(late, 5), /upstream timeout/)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(closed, 1)
  // In time: handed back, not closed.
  const onTime = await connectWithin(Promise.resolve({ close: async () => void closed++ }), 50)
  assert.ok(onTime)
  assert.equal(closed, 1)
})

test('$ref inlining covers a realistic multi-upstream catalog within the request budget', () => {
  // 12 upstreams × 80 tools, ~150-node schemas; one tool in four uses $defs.
  const schema = (withRef: boolean) => ({
    type: 'object',
    ...(withRef ? { $defs: { addr: { type: 'object', properties: { street: { type: 'string' }, city: { type: 'string' } } } } } : {}),
    properties: Object.fromEntries(
      Array.from({ length: 24 }, (_, i) => [
        `f${i}`,
        withRef && i % 4 === 0 ? { $ref: '#/$defs/addr' } : { type: 'string', description: `field ${i}`, enum: ['a', 'b'] },
      ]),
    ),
  })
  const listings = Array.from({ length: 12 }, (_, s) => ({
    serverId: `s${s}`,
    tools: Array.from({ length: 80 }, (_, t) => ({ name: `t${t}`, inputSchema: schema(t % 4 === 0) })),
  }))
  const out = aggregateTools(listings, { prefixed: true })
  assert.equal(out.length, 960)
  assert.equal(out.filter((t) => JSON.stringify(t.inputSchema).includes('$ref')).length, 0, 'every $ref is inlined')
})

// --- Skills over MCP (ADR-0032) -------------------------------------------------

const { skillEntry } = await import('@modelcontextprotocol/server/ext/skills')
const { pickPackVersions } = await import('../src/mcp/skills.js')
const LATEST_LEGACY = '2025-11-25'
const MODERN = '2026-07-28'

/** One request at a given protocol version, answered as the client would see it. */
async function rpcAt(version: string, factory: ReturnType<typeof createOrgEndpointFactory>, method: string, params: Record<string, unknown> = {}) {
  const modern = version === MODERN
  const handler = createMcpHandler(factory, { legacy: 'stateless' })
  const response = await handler.fetch(
    new Request('http://gw/org/acme/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': version,
        ...(modern ? { 'mcp-method': method } : {}),
        ...(modern && (params.uri ?? params.name) ? { 'mcp-name': String(params.uri ?? params.name) } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: modern
          ? { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } }
          : params,
      }),
    }),
  )
  const text = await response.text()
  const data = text.split('\n').find((l) => l.startsWith('data: '))
  return JSON.parse(data ? data.slice(6) : text) as { result: Record<string, any>; error?: { code: number; message: string } }
}

const SKILL_MD = '---\nname: pr-review\ndescription: Reviews pull requests.\n---\nRead `references/a b.md`.\n'
const SKILL_FILES: Record<string, string | Uint8Array> = { 'SKILL.md': SKILL_MD, 'references/a b.md': '\uFEFFguide', 'logo.bin': new Uint8Array([0xff, 0x00, 0x80]) }
const SKILL_URI = 'skill://packs/review/pr-review/SKILL.md'

async function skillsContext(overrides: { fetchFile?: (versionId: string, path: string) => Promise<Uint8Array | null> } = {}) {
  const events: { mcpServerId: string; toolName: string; status: string; errorClass?: string }[] = []
  const fetched: string[] = []
  const skill = await skillEntry('packs/review/pr-review', SKILL_FILES)
  return {
    events,
    fetched,
    skill,
    ctx: {
      servers: [] as OrgServer[],
      unavailable: [],
      prefixed: true,
      ingress: { protocolEra: 'legacy' as const, route: 'hosted' as const },
      recordToolCall: (e: { mcpServerId: string; toolName: string; status: string; errorClass?: string }) => events.push(e),
      skills: {
        skills: [{ versionId: 'v-1', slug: 'review', version: 3, skill }],
        fetchFile:
          overrides.fetchFile ??
          (async (versionId: string, path: string) => {
            fetched.push(`${versionId}/${path}`)
            const file = SKILL_FILES[path]
            return file === undefined ? null : new Uint8Array(Buffer.from(file as string))
          }),
      },
    },
  }
}

for (const version of [MODERN, LATEST_LEGACY]) {
  test(`ADR-0032 on ${version}: skills are declared, listed, fetched and read; unknown addresses are -32602`, async () => {
    const { ctx, events, fetched, skill } = await skillsContext()
    const factory = createOrgEndpointFactory(ctx)
    const hello =
      version === MODERN
        ? await rpcAt(version, factory, 'server/discover')
        : await rpcAt(version, factory, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 't', version: '1' } })
    assert.ok(hello.result.capabilities.extensions['io.modelcontextprotocol/skills'])
    assert.ok(hello.result.capabilities.resources)
    assert.match(hello.result.instructions, /Skills assigned to you by your organization: 1\./)

    const listed = await rpcAt(version, factory, 'skills/list')
    assert.deepEqual(listed.result.skills, [skill])
    if (version === MODERN) assert.deepEqual([listed.result.ttlMs, listed.result.cacheScope], [0, 'private'])
    const got = await rpcAt(version, factory, 'skills/get', { uri: SKILL_URI })
    assert.equal(got.result.skill.uri, SKILL_URI)
    assert.deepEqual((await rpcAt(version, factory, 'resources/list')).result.resources, [
      { uri: SKILL_URI, name: 'pr-review', description: 'Reviews pull requests.', mimeType: 'text/markdown' },
    ])
    assert.deepEqual(fetched, [], 'listing reads no file')

    const read = async (uri: string) => (await rpcAt(version, factory, 'resources/read', { uri })).result.contents[0]
    assert.deepEqual(await read(SKILL_URI), { uri: SKILL_URI, mimeType: 'text/markdown', text: SKILL_MD })
    // Bytes survive: a BOM is kept, and what is not UTF-8 is sent as a blob.
    assert.equal((await read('skill://packs/review/pr-review/references/a%20b.md')).text, '\uFEFFguide')
    assert.equal((await read('skill://packs/review/pr-review/logo.bin')).blob, Buffer.from([0xff, 0x00, 0x80]).toString('base64'))
    assert.deepEqual(fetched, ['v-1/SKILL.md', 'v-1/references/a b.md', 'v-1/logo.bin'])
    assert.deepEqual(events.map((e) => [e.mcpServerId, e.toolName, e.status]), Array(3).fill(['skillpacks', 'review@v3', 'ok']))
    assert.ok(!JSON.stringify(events).includes('guide'), 'never the content')

    for (const uri of ['skill://packs/other/x/SKILL.md', 'skill://packs/review/pr-review/nope.md']) {
      assert.equal((await rpcAt(version, factory, 'resources/read', { uri })).error?.code, -32602, uri)
    }
    assert.equal((await rpcAt(version, factory, 'skills/get', { uri: 'skill://packs/other/x/SKILL.md' })).error?.code, -32602)
    assert.equal(fetched.length, 3)
    assert.equal(events.length, 3)
  })
}

test('ADR-0032: a refused or failed file read is an error, recorded without content', async () => {
  const refused = await skillsContext({ fetchFile: async () => null })
  const gone = await rpcAt(MODERN, createOrgEndpointFactory(refused.ctx), 'resources/read', { uri: SKILL_URI })
  assert.equal(gone.error?.code, -32602, 'the same as an address that never existed')
  assert.deepEqual(refused.events.map((e) => [e.status, e.errorClass]), [['error', 'not_found']])
  const failed = await skillsContext({ fetchFile: async () => { throw new Error('connect ECONNREFUSED 10.0.0.7') } })
  const down = await rpcAt(MODERN, createOrgEndpointFactory(failed.ctx), 'resources/read', { uri: SKILL_URI })
  assert.ok(down.error && down.error.code !== -32602)
  assert.ok(!JSON.stringify(down).includes('10.0.0.7'), 'no internal address in the answer')
  assert.deepEqual(failed.events.map((e) => [e.status, e.errorClass]), [['error', 'skill_file_unavailable']])
})

test('ADR-0032: skill requests reach no MCP server, and other requests still do', async () => {
  const servers = [remote('github', 'http://x'), remote('jira', 'http://x')]
  const reached = (method: string, params: object = {}) => serversForRequest(servers, { method, params }, true).map((s) => s.upstream.id)
  for (const method of ['skills/list', 'skills/get', 'resources/read', 'resources/list', 'resources/templates/list']) assert.deepEqual(reached(method), [], method)
  assert.deepEqual(reached('tools/call', { name: 'list_skills' }), [])
  assert.deepEqual(reached('tools/call', { name: 'read_skill', arguments: { uri: SKILL_URI } }), [])
  assert.deepEqual(reached('tools/list'), ['github', 'jira'])
  assert.deepEqual(reached('tools/call', { name: 'github__list_skills' }), ['github'])
  assert.deepEqual(serversForRequest(servers, { method: 'tools/call', params: { name: 'list_skills' } }, false).length, 2, 'one server’s own tool of that name')
})

test('ADR-0032: with the setting off nothing changes; with no skill to serve the extension stays and the tools do not', async () => {
  const { ctx } = await skillsContext()
  const github = remote('github', await mockUpstream(['search']))
  const names = async (skills: typeof ctx.skills | undefined) =>
    (await rpcAt(LATEST_LEGACY, createOrgEndpointFactory({ ...ctx, servers: [github], skills }), 'tools/list')).result.tools.map((t: { name: string }) => t.name)
  assert.deepEqual(await names(undefined), ['github__search'])
  assert.deepEqual(await names({ ...ctx.skills, skills: [] }), ['github__search'])
  assert.deepEqual(await names(ctx.skills), ['list_skills', 'read_skill', 'github__search'])
  const off = await rpcAt(MODERN, createOrgEndpointFactory({ ...ctx, skills: undefined }), 'server/discover')
  assert.deepEqual([off.result.capabilities.extensions, off.result.capabilities.resources], [undefined, undefined])
  assert.ok(!off.result.instructions.includes('kill'))
  assert.equal((await rpcAt(MODERN, createOrgEndpointFactory({ ...ctx, skills: undefined }), 'skills/list')).error?.code, -32601)
})

test('ADR-0032 fallback tools: the same skills and files, the pack version named, reads recorded', async () => {
  const { ctx, events, fetched, skill } = await skillsContext()
  const call = async (name: string, args: object = {}) =>
    (await rpcAt(LATEST_LEGACY, createOrgEndpointFactory(ctx), 'tools/call', { name, arguments: args })).result as { isError?: boolean; content: any[] }
  const listed = await call('list_skills')
  assert.deepEqual(JSON.parse(listed.content[0].text), [{ name: 'pr-review', description: 'Reviews pull requests.', uri: skill.uri, skillPack: 'review v3' }])
  const main = await call('read_skill', { uri: SKILL_URI })
  assert.equal(main.content[0].text, 'SkillPack review v3, SKILL.md')
  assert.equal(main.content[1].text, SKILL_MD)
  assert.match(main.content[2].text, /skill:\/\/packs\/review\/pr-review\/references\/a%20b\.md/)
  const guide = await call('read_skill', { uri: 'skill://packs/review/pr-review/references/a%20b.md' })
  assert.deepEqual(guide.content.map((c) => c.text), ['SkillPack review v3, references/a b.md', '\uFEFFguide'])
  const binary = await call('read_skill', { uri: 'skill://packs/review/pr-review/logo.bin' })
  assert.equal(binary.content[1].resource.blob, Buffer.from([0xff, 0x00, 0x80]).toString('base64'))
  assert.equal((await call('read_skill', { uri: 'skill://packs/other/x/SKILL.md' })).isError, true)
  assert.equal(fetched.length, 3)
  assert.deepEqual(events.map((e) => `${e.mcpServerId}/${e.toolName}`), Array(3).fill('skillpacks/review@v3'))
})

test('ADR-0032: the two skill tools count towards the cap, and stay listed in overflow', async () => {
  const { ctx } = await skillsContext()
  const list = async (count: number, skills = true) => {
    const big = remote('big', await mockUpstream(Array.from({ length: count }, (_, i) => `t${i}`)))
    const { result } = await rpcAt(LATEST_LEGACY, createOrgEndpointFactory({ ...ctx, servers: [big], skills: skills ? ctx.skills : undefined }), 'tools/list')
    return result.tools.map((t: { name: string }) => t.name) as string[]
  }
  assert.equal((await list(98)).length, ORG_TOOL_CAP)
  assert.equal((await list(99, false)).length, 99)
  assert.deepEqual(await list(99), ['list_servers', 'find_tools', 'call_read_tool', 'call_tool', 'big__list', 'list_skills', 'read_skill'])
})

test('ADR-0032: the higher-priority Bundle’s version of a pack wins, whether refs use its id or its slug', () => {
  const packs = [{ id: 'p1', slug: 'review' }, { id: 'p2', slug: 'p1' }]
  assert.deepEqual(
    pickPackVersions([{ skillPackId: 'review', version: 2 }, { skillPackId: 'p1', version: 1 }, { skillPackId: 'gone', version: 1 }], packs),
    [{ skillPackId: 'p1', version: 2 }],
  )
})
