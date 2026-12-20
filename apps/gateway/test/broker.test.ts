import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { test } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://unused:unused@localhost:5432/unused'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-0000000000000000'
process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = '1'
// The link-page assertion below; a tunnel ADMIN_ORIGIN in apps/gateway/.env must not leak in.
process.env.ADMIN_ORIGIN = 'http://localhost:3000'

const { createMcpHandler } = await import('@modelcontextprotocol/server')
const { orgDataKey, seal, tokenAad, clientSecretAad, connectorHeadersAad } = await import('@checkrail-ai/credential-broker')
const { brokeredToken } = await import('../src/upstream/broker.js')
type BrokerDeps = import('../src/upstream/broker.js').BrokerDeps
const { createOrgEndpointFactory, notLinkedText } = await import('../src/mcp/org-endpoint.js')

const kek = randomBytes(32)
const org = 'org-1'
const wrapped = new Map<string, Uint8Array>()
const keyStore = {
  load: async (id: string) => wrapped.get(id) ?? null,
  createIfAbsent: async (id: string, w: Buffer) => void (wrapped.has(id) || wrapped.set(id, w)),
}
const ids = { organizationId: org, memberId: 'member-1', appId: 'app-1' }

/** Fake upstream: an OAuth AS (token endpoint with rotating refresh tokens) and an MCP server that demands its access token. */
async function fakeProvider() {
  const state = { refreshCalls: 0, validAccess: 'access-1', validRefresh: 'refresh-1', seenAuth: [] as (string | undefined)[] }
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks).toString()
    if (req.url === '/token') {
      const params = new URLSearchParams(raw)
      const basic = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString()
      if (basic !== 'client-1:secret-1') return void res.writeHead(401).end('{"error":"invalid_client"}')
      if (params.get('grant_type') !== 'refresh_token' || params.get('refresh_token') !== state.validRefresh) {
        return void res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"invalid_grant"}')
      }
      state.refreshCalls++
      await new Promise((r) => setTimeout(r, 50)) // a slow provider widens the race window
      state.validAccess = `access-${state.refreshCalls + 1}`
      state.validRefresh = `refresh-${state.refreshCalls + 1}` // rotation: the old refresh token is now burnt
      return void res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ access_token: state.validAccess, refresh_token: state.validRefresh, expires_in: 3600, token_type: 'Bearer' }))
    }
    state.seenAuth.push(req.headers.authorization)
    if (req.headers.authorization !== `Bearer ${state.validAccess}`) return void res.writeHead(401).end()
    const body = JSON.parse(raw) as { id?: number; method?: string; params?: { protocolVersion?: string } }
    if (body.method?.startsWith('notifications/')) return void res.writeHead(202).end()
    const result =
      body.method === 'initialize'
        ? { protocolVersion: body.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'gh', version: '1' } }
        : body.method === 'tools/call'
          ? { content: [{ type: 'text', text: 'issue created' }] }
          : { tools: [{ name: 'create_issue', inputSchema: { type: 'object' } }] }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  server.unref()
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { base, state }
}

async function depsFor(base: string, account: { access: string; refresh: string | null; expiresAt: Date | null }) {
  const key = await orgDataKey(kek, org, keyStore)
  let row: Record<string, unknown> | null = {
    accessTokenCiphertext: new Uint8Array(seal(key, account.access, tokenAad(ids, 'access'))),
    refreshTokenCiphertext: account.refresh ? new Uint8Array(seal(key, account.refresh, tokenAad(ids, 'refresh'))) : null,
    accessTokenExpiresAt: account.expiresAt,
  }
  const dropped: string[] = []
  let locked = Promise.resolve()
  const current = () => (row ? { id: 'acct-1', ...ids, lastUsedAt: new Date(), ...row } : null) as never
  const deps: BrokerDeps = {
    kek,
    keyStore,
    fetch: (url, init) => fetch(url, init),
    loadApp: async () => ({
      id: 'app-1',
      organizationId: org,
      mcpServerId: 'github',
      clientId: 'client-1',
      clientSecretCiphertext: new Uint8Array(seal(key, 'secret-1', clientSecretAad({ organizationId: org, mcpServerId: 'github' }))),
      tokenEndpoint: `${base}/token`,
      revocationEndpoint: null,
      scopes: ['repo'],
    }),
    loadAccount: async () => current(),
    // A mutex standing in for the Postgres advisory lock.
    withAccountLock: (_id, fn) => {
      const run = locked.then(() => fn(current()))
      locked = run.then(() => undefined, () => undefined)
      return run
    },
    saveTokens: async (_id, data) => {
      row = { ...row, ...data }
    },
    dropAccount: async (_a, reason) => {
      dropped.push(reason)
      row = null
    },
    touch: async () => {},
    now: () => new Date(),
  }
  return { deps, dropped }
}

test('a fresh linked token is returned without a refresh', async () => {
  const { base, state } = await fakeProvider()
  const { deps } = await depsFor(base, { access: 'access-1', refresh: 'refresh-1', expiresAt: new Date(Date.now() + 3_600_000) })
  assert.deepEqual(await brokeredToken(org, 'member-1', { id: 'github', url: `${base}/mcp` }, deps), { kind: 'linked', accessToken: 'access-1' })
  assert.equal(state.refreshCalls, 0)
})

test('a refresh race does not burn the rotating refresh token (single-flight)', async () => {
  const { base, state } = await fakeProvider()
  const { deps, dropped } = await depsFor(base, { access: 'stale', refresh: 'refresh-1', expiresAt: new Date(Date.now() - 1000) })
  const results = await Promise.all(Array.from({ length: 5 }, () => brokeredToken(org, 'member-1', { id: 'github', url: `${base}/mcp` }, deps)))
  assert.equal(state.refreshCalls, 1, 'exactly one refresh for five concurrent calls')
  for (const result of results) assert.deepEqual(result, { kind: 'linked', accessToken: 'access-2' })
  assert.deepEqual(dropped, [])
  // And the next call uses the stored, refreshed token.
  assert.deepEqual(await brokeredToken(org, 'member-1', { id: 'github' }, deps), { kind: 'linked', accessToken: 'access-2' })
})

test('a rejected refresh token unlinks the account (the member links again)', async () => {
  const { base } = await fakeProvider()
  const { deps, dropped } = await depsFor(base, { access: 'stale', refresh: 'burnt', expiresAt: new Date(Date.now() - 1000) })
  assert.deepEqual(await brokeredToken(org, 'member-1', { id: 'github' }, deps), { kind: 'not_linked', reason: 'not_linked' })
  assert.deepEqual(dropped, ['refresh_rejected'])
})

test('no app, no account, or no KEK: not linked, with the reason', async () => {
  const { base } = await fakeProvider()
  const { deps } = await depsFor(base, { access: 'a', refresh: null, expiresAt: null })
  assert.deepEqual(await brokeredToken(org, 'm', { id: 'github' }, { ...deps, loadApp: async () => null }), { kind: 'not_linked', reason: 'not_configured' })
  assert.deepEqual(await brokeredToken(org, 'm', { id: 'github' }, { ...deps, loadAccount: async () => null }), { kind: 'not_linked', reason: 'not_linked' })
  assert.deepEqual(await brokeredToken(org, 'm', { id: 'github' }, { ...deps, kek: undefined }), { kind: 'not_linked', reason: 'disabled' })
})

test('the not-linked tool error carries the link page and no token', () => {
  const text = notLinkedText('github')
  assert.match(text, /http:\/\/localhost:3000\/link\/github/)
  assert.doesNotMatch(text, /token=|access_token|Bearer/)
  assert.match(notLinkedText('github', 'not_configured'), /admin/)
})

test('egress: the brokered token reaches the upstream MCP server, never the client token', async () => {
  const { base, state } = await fakeProvider()
  const handler = createMcpHandler(
    createOrgEndpointFactory({
      servers: [
        {
          upstream: { id: 'github', transport: 'http', url: `${base}/mcp`, headers: { authorization: `Bearer ${state.validAccess}` }, args: [], env: {} },
          availability: { kind: 'remote' },
        },
      ],
      unavailable: [],
      prefixed: true,
      ingress: { protocolEra: 'legacy', route: 'hosted' },
      recordToolCall: () => {},
    }),
    { legacy: 'stateless' },
  )
  const response = await handler.fetch(
    new Request('http://gw/org/acme/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer client-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'github__create_issue', arguments: {} } }),
    }),
  )
  const text = await response.text()
  assert.match(text, /issue created/)
  assert.ok(state.seenAuth.length > 0)
  for (const auth of state.seenAuth) assert.equal(auth, 'Bearer access-1')
})

test('static_headers connector: decrypts org-shared headers from McpServer row and reports not_configured when missing', async () => {
  const { base } = await fakeProvider()
  const { deps } = await depsFor(base, { access: 'a', refresh: null, expiresAt: null })
  const key = await orgDataKey(kek, org, keyStore)
  const headersCiphertext = new Uint8Array(
    seal(key, JSON.stringify({ Authorization: 'Bearer org-api-key', 'X-Org-Id': 'acme' }), connectorHeadersAad({ organizationId: org, mcpServerId: 'brave' })),
  )
  const resolved = await brokeredToken(
    org,
    'member-1',
    { id: 'brave', url: 'https://mcp.brave.example', auth: { type: 'static_headers', headers: {} } },
    { ...deps, loadConnectorHeaders: async () => ({ headersCiphertext }) },
  )
  assert.deepEqual(resolved, {
    kind: 'linked',
    accessToken: '',
    headers: { Authorization: 'Bearer org-api-key', 'X-Org-Id': 'acme' },
  })
  const missing = await brokeredToken(
    org,
    'member-1',
    { id: 'brave', url: 'https://mcp.brave.example', auth: { type: 'static_headers', headers: {} } },
    { ...deps, loadConnectorHeaders: async () => ({ headersCiphertext: null }) },
  )
  assert.deepEqual(missing, { kind: 'not_linked', reason: 'not_configured' })
})

test('client_credentials connector: acquires, caches, and single-flights org access token', async () => {
  let tokenCalls = 0
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const params = new URLSearchParams(Buffer.concat(chunks).toString())
    const basic = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString()
    if (basic !== 'cc-client:cc-secret' || params.get('grant_type') !== 'client_credentials') {
      return void res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"invalid_client"}')
    }
    tokenCalls++
    await new Promise((r) => setTimeout(r, 30))
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({ access_token: `cc-token-${tokenCalls}`, expires_in: 3600, token_type: 'Bearer' }),
    )
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  server.unref()
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const { deps } = await depsFor(base, { access: 'a', refresh: null, expiresAt: null })
  const key = await orgDataKey(kek, org, keyStore)
  let appRow = {
    id: 'app-cc',
    organizationId: org,
    mcpServerId: 'datadog',
    clientId: 'cc-client',
    clientSecretCiphertext: new Uint8Array(seal(key, 'cc-secret', clientSecretAad({ organizationId: org, mcpServerId: 'datadog' }))),
    tokenEndpoint: `${base}/token`,
    revocationEndpoint: null,
    scopes: ['metrics:read'],
    accessTokenCiphertext: null as Uint8Array | null,
    accessTokenExpiresAt: null as Date | null,
  }
  let locked = Promise.resolve()
  const ccDeps: BrokerDeps = {
    ...deps,
    loadApp: async () => appRow,
    withAppLock: (_id, fn) => {
      const run = locked.then(() => fn(appRow))
      locked = run.then(() => undefined, () => undefined)
      return run
    },
    saveAppToken: async (_id, data) => {
      appRow = { ...appRow, ...data }
    },
  }
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      brokeredToken(org, 'member-1', { id: 'datadog', url: `${base}/mcp`, auth: { type: 'client_credentials' } }, ccDeps),
    ),
  )
  assert.equal(tokenCalls, 1, 'single-flights concurrent client_credentials token exchanges')
  for (const r of results) assert.deepEqual(r, { kind: 'linked', accessToken: 'cc-token-1' })
  // Cached token is reused without hitting the token endpoint again.
  assert.deepEqual(
    await brokeredToken(org, 'member-2', { id: 'datadog', url: `${base}/mcp`, auth: { type: 'client_credentials' } }, ccDeps),
    { kind: 'linked', accessToken: 'cc-token-1' },
  )
  assert.equal(tokenCalls, 1)
})
