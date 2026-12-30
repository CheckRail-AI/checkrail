import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://unused:unused@localhost:5432/unused'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-0000000000000000'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-0000000000000000000000000000'
process.env.NODE_ENV ??= 'test'

const { testConnector } = await import('../src/mcp/connector-test.js')
const { UpstreamHttpError } = await import('../src/mcp/unary-transport.js')
const { verifyConnectorTestToken } = await import('../src/lib/internal-token.js')
const { connectorTestToken } = await import('../../api/src/lib/internal-token.js')
const { setMcpSigningKeyForTests } = await import('../../api/src/lib/mcp-signing.js')
const { issueMcpAccessToken } = await import('../../api/src/lib/mcp-oauth.js')
const { env: apiEnv } = await import('../../api/src/env.js')
type Row = Parameters<typeof testConnector>[0]
type Deps = Parameters<typeof testConnector>[1]

const row = (over: Partial<Row> = {}): Row =>
  ({
    id: 'c1',
    organizationId: 'org-a',
    slug: 'github',
    name: 'GitHub',
    description: null,
    url: 'https://api.githubcopilot.com/mcp/',
    transport: 'http',
    authType: 'oauth',
    scopes: ['repo'],
    headersCiphertext: null,
    headerNames: [],
    headersSetAt: null,
    status: 'draft',
    createdByActorType: 'member',
    createdByMemberId: 'm1',
    createdByOauthClientId: null,
    enabledAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  }) as Row

const listed = (pages: { name: string; annotations?: Record<string, boolean> }[][]) => {
  const calls: (string | undefined)[] = []
  const client = {
    closed: 0,
    close: async () => {
      client.closed++
    },
    listTools: async (params?: { cursor?: string }) => {
      calls.push(params?.cursor)
      const index = params?.cursor ? Number(params.cursor) : 0
      return { tools: pages[index]!, ...(index + 1 < pages.length ? { nextCursor: String(index + 1) } : {}) }
    },
  }
  return { client, calls }
}

function deps(over: Partial<Deps> & { client?: unknown } = {}) {
  const recorded: { names: string[]; baseline: boolean }[] = []
  const seen: { authorization?: string }[] = []
  const d: Deps = {
    token: async () => ({ kind: 'linked', accessToken: 'tok-secret' }),
    connect: async (upstream) => {
      seen.push({ authorization: upstream.headers.authorization })
      return (over.client ?? listed([[{ name: 'list_issues' }]]).client) as never
    },
    record: async (tools, baseline) => {
      recorded.push({ names: tools.map((t) => t.name), baseline })
    },
    ...over,
  }
  return { d, recorded, seen }
}

test('lists tools with their hints, flags unannotated ones, follows pages, and stores a baseline for a draft', async () => {
  const { client, calls } = listed([
    [{ name: 'list_issues', annotations: { readOnlyHint: true } }, { name: 'delete_repo', annotations: { destructiveHint: true } }],
    [{ name: 'merge_pr' }],
  ])
  const { d, recorded, seen } = deps({ client })
  const result = await testConnector(row(), d)
  assert.equal(result.status, 'ok')
  if (result.status !== 'ok') return
  assert.deepEqual(
    result.tools.map((t) => [t.name, t.readOnlyHint, t.destructiveHint, t.unannotated]),
    [
      ['list_issues', true, null, false],
      ['delete_repo', null, true, false],
      ['merge_pr', null, null, true],
    ],
  )
  assert.deepEqual(calls, [undefined, '1'])
  assert.equal(client.closed, 1, 'the upstream session is closed')
  assert.equal(result.overCap, false)
  assert.deepEqual(recorded, [{ names: ['list_issues', 'delete_repo', 'merge_pr'], baseline: true }])
  assert.deepEqual(seen, [{ authorization: 'Bearer tok-secret' }], 'the tester’s own brokered token is used')
  assert.equal(JSON.stringify(result).includes('tok-secret'), false, 'never returned')
})

test('an enabled connector feeds change detection instead of a baseline', async () => {
  const { d, recorded } = deps()
  await testConnector(row({ status: 'enabled' }), d)
  assert.equal(recorded[0]!.baseline, false)
})

test('over the Org endpoint cap is reported, not refused', async () => {
  const many = Array.from({ length: 101 }, (_, i) => ({ name: `t${i}` }))
  const { d } = deps({ client: listed([many]).client })
  const result = await testConnector(row(), d)
  assert.ok(result.status === 'ok' && result.overCap && result.tools.length === 101)
})

test('testConnector caps recorded and returned tools at MAX_CATALOG_TOOLS', async () => {
  const { MAX_CATALOG_TOOLS } = await import('../src/mcp/proxy-factory.js')
  const page1 = Array.from({ length: MAX_CATALOG_TOOLS + 25 }, (_, i) => ({ name: `t${i}` }))
  const page2 = [{ name: 'should_not_be_fetched' }]
  const { client, calls } = listed([page1, page2])
  const { d, recorded } = deps({ client })
  const result = await testConnector(row(), d)
  assert.equal(result.status, 'ok')
  if (result.status !== 'ok') return
  assert.equal(result.tools.length, MAX_CATALOG_TOOLS)
  assert.equal(recorded[0]!.names.length, MAX_CATALOG_TOOLS)
  assert.deepEqual(calls, [undefined], 'pagination stops once MAX_CATALOG_TOOLS is reached')
})

test('a tester who has not linked gets not_linked, and nothing is called or stored', async () => {
  let connected = false
  const { d, recorded } = deps({ token: async () => ({ kind: 'not_linked', reason: 'not_linked' }), connect: async () => ((connected = true), null as never) })
  assert.deepEqual(await testConnector(row(), d), { status: 'not_linked', reason: 'not_linked' })
  assert.equal(connected, false)
  assert.deepEqual(recorded, [])
})

test('org-shared credentials the broker refuses or cannot fetch are an admin error, never a link page', async () => {
  const refused = await testConnector(row({ authType: 'client_credentials' }), deps({ token: async () => ({ kind: 'not_linked', reason: 'not_configured' }) }).d)
  assert.equal(refused.status, 'error')
  assert.equal(refused.status === 'error' && refused.code, 'credential_error')
  const thrown = await testConnector(row({ authType: 'static_headers' }), deps({ token: async () => Promise.reject(new Error('token endpoint 500: secret=abc')) }).d)
  assert.equal(thrown.status === 'error' && thrown.code, 'credential_error')
  assert.ok(thrown.status === 'error' && !thrown.message.includes('secret=abc'), 'the upstream’s own text never reaches the admin')
})

test('auth none skips the broker; static_headers and client_credentials inject brokered credentials; upstream failures are plain words, never the upstream’s own text', async () => {
  const noToken = deps({ token: async () => assert.fail('no broker for auth: none') })
  assert.equal((await testConnector(row({ authType: 'none' }), noToken.d)).status, 'ok')
  const staticHeadersSeen: Record<string, string>[] = []
  const staticDeps = deps({
    token: async () => ({ kind: 'linked', accessToken: '', headers: { 'x-api-key': 'secret-key' } }),
    connect: async (upstream) => {
      staticHeadersSeen.push(upstream.headers)
      return listed([[{ name: 'search' }]]).client as never
    },
  })
  assert.equal((await testConnector(row({ authType: 'static_headers', headerNames: ['x-api-key'] }), staticDeps.d)).status, 'ok')
  assert.deepEqual(staticHeadersSeen, [{ 'x-api-key': 'secret-key' }])
  const ccDeps = deps({ token: async () => ({ kind: 'linked', accessToken: 'cc-tok' }) })
  assert.equal((await testConnector(row({ authType: 'client_credentials' }), ccDeps.d)).status, 'ok')
  assert.deepEqual(ccDeps.seen, [{ authorization: 'Bearer cc-tok' }])
  const fail = (error: unknown) => deps({ connect: async () => Promise.reject(error) }).d
  const unauthorized = await testConnector(row(), fail(new UpstreamHttpError(401)))
  assert.ok(unauthorized.status === 'error' && unauthorized.code === 'upstream_unauthorized')
  assert.match(unauthorized.status === 'error' ? unauthorized.message : '', /api\.githubcopilot\.com refused the sign-in/)
  const unauthorizedHeaders = await testConnector(row({ authType: 'static_headers' }), fail(new UpstreamHttpError(401)))
  assert.match(unauthorizedHeaders.status === 'error' ? unauthorizedHeaders.message : '', /request headers and API key/)
  const refused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443 https://u:secret@x'), { code: 'ECONNREFUSED' })
  const unreachable = await testConnector(row(), fail(refused))
  assert.ok(unreachable.status === 'error' && unreachable.code === 'unreachable')
  assert.equal(JSON.stringify(unreachable).includes('secret'), false)
  const notMcp = await testConnector(row(), fail(new UpstreamHttpError(404)))
  assert.ok(notMcp.status === 'error' && notMcp.code === 'not_mcp')
})

test('the API mints, the gateway verifies: only the internal typ and this exact audience pass', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  setMcpSigningKeyForTests(privateKey)
  const audience = `${apiEnv.gatewayUrl}/internal/connectors/test`
  const expected = { issuer: apiEnv.mcpOauthIssuer, audience }
  const token = await connectorTestToken({ organizationId: 'org-a', memberId: 'm1', slug: 'github' })
  assert.deepEqual(await verifyConnectorTestToken(token, publicKey, expected), { sub: 'm1', org: 'org-a', cid: 'github' })
  assert.equal(await verifyConnectorTestToken(token, publicKey, { ...expected, audience: `${audience}x` }), null)
  // An MCP access token for the same audience is not a test token.
  const access = await issueMcpAccessToken(
    { issuer: apiEnv.mcpOauthIssuer, privateKey, kid: 'k', ttlSeconds: 60 },
    { subject: 'm1', organizationId: 'org-a', deviceId: null, clientTarget: null, clientId: 'c', grantId: 'g', resource: audience, scope: 'mcp' },
  )
  assert.equal(await verifyConnectorTestToken(access, publicKey, expected), null)
  setMcpSigningKeyForTests(null)
})

test('UnaryHttpTransport: a 3xx or 4xx without a JSON-RPC body throws UpstreamHttpError; a JSON-RPC error body is still delivered', async () => {
  const http = await import('node:http')
  const { UnaryHttpTransport } = await import('../src/mcp/unary-transport.js')
  const server = http.createServer((req, res) => {
    if (req.url === '/gate') return void res.writeHead(401, { 'content-type': 'text/html' }).end('<h1>sign in</h1>')
    if (req.url === '/moved') return void res.writeHead(308, { location: 'https://elsewhere.example/mcp', 'content-type': 'text/html' }).end('<h1>308</h1>')
    if (req.url === '/empty-moved') return void res.writeHead(308, { location: 'https://elsewhere.example/mcp' }).end()
    if (req.url === '/empty-ok') return void res.writeHead(200, { 'content-type': 'application/json' }).end()
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad' } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const gate = new UnaryHttpTransport(`${base}/gate`)
    await assert.rejects(gate.send({ jsonrpc: '2.0', id: 1, method: 'initialize' }), (e: unknown) => e instanceof UpstreamHttpError && e.status === 401)
    // A moved host (connectors.example.com → 308) or empty reply fails the request at once instead of hanging to the timeout.
    for (const path of ['/moved', '/empty-moved']) {
      await assert.rejects(new UnaryHttpTransport(`${base}${path}`).send({ jsonrpc: '2.0', id: 1, method: 'initialize' }), (e: unknown) => e instanceof UpstreamHttpError && e.status === 308)
    }
    await assert.rejects(new UnaryHttpTransport(`${base}/empty-ok`).send({ jsonrpc: '2.0', id: 1, method: 'initialize' }), (e: unknown) => e instanceof UpstreamHttpError && e.status === 200)
    const rpc = new UnaryHttpTransport(`${base}/rpc`)
    const received: unknown[] = []
    rpc.onmessage = (m) => received.push(m)
    await rpc.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.deepEqual(received, [{ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad' } }])
  } finally {
    server.close()
  }
})

test('UnaryHttpTransport: an SSE answer (GitHub MCP) delivers each event, and the request accepts SSE', async () => {
  const http = await import('node:http')
  const { UnaryHttpTransport } = await import('../src/mcp/unary-transport.js')
  let accept = ''
  const server = http.createServer((req, res) => {
    accept = req.headers.accept ?? ''
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n' +
        'event: message\r\ndata: {"jsonrpc":"2.0","id":1,\r\ndata: "result":{"tools":[]}}\r\n\r\n',
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const transport = new UnaryHttpTransport(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`)
    const received: unknown[] = []
    transport.onmessage = (m) => received.push(m)
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.match(accept, /text\/event-stream/)
    assert.deepEqual(received, [
      { jsonrpc: '2.0', method: 'notifications/progress', params: {} },
      { jsonrpc: '2.0', id: 1, result: { tools: [] } },
    ])
  } finally {
    server.close()
  }
})

test('connector test route: valid calls are limited per org, so one org cannot use up the API address for others', async () => {
  const http = await import('node:http')
  const { env: gwEnv } = await import('../src/env.js')
  const { internal, CONNECTOR_TEST_PATH } = await import('../src/routes/internal.js')
  const { gatewayRateLimits } = await import('../src/routes/org.js')
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  setMcpSigningKeyForTests(privateKey)
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: apiEnv.mcpOauthKid, alg: 'ES256', use: 'sig' }
  const jwksServer = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [jwk] })))
  await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve))
  const saved = { apiUrl: gwEnv.apiUrl, gatewayUrl: gwEnv.gatewayUrl, mcpOauthIssuer: gwEnv.mcpOauthIssuer }
  const prevRpm = process.env.GATEWAY_INTERNAL_TEST_ORG_RPM
  Object.assign(gwEnv, {
    apiUrl: `http://127.0.0.1:${(jwksServer.address() as { port: number }).port}`,
    gatewayUrl: apiEnv.gatewayUrl,
    mcpOauthIssuer: apiEnv.mcpOauthIssuer,
  })
  process.env.GATEWAY_INTERNAL_TEST_ORG_RPM = '1'
  gatewayRateLimits.internalTestOrg.reset()
  gatewayRateLimits.internalTestIp.reset()
  try {
    const call = async (organizationId: string) =>
      (
        await internal.request(CONNECTOR_TEST_PATH, {
          method: 'POST',
          headers: { authorization: `Bearer ${await connectorTestToken({ organizationId, memberId: 'm1', slug: 'github' })}`, 'x-forwarded-for': '10.0.0.9' },
        })
      ).status
    // Past the limit (the row lookup itself fails here: no database), the first call of each org is let through.
    assert.notEqual(await call('org-a'), 429)
    assert.equal(await call('org-a'), 429)
    assert.notEqual(await call('org-b'), 429, 'another org from the same API address is not limited')
  } finally {
    Object.assign(gwEnv, saved)
    if (prevRpm === undefined) delete process.env.GATEWAY_INTERNAL_TEST_ORG_RPM
    else process.env.GATEWAY_INTERNAL_TEST_ORG_RPM = prevRpm
    gatewayRateLimits.internalTestOrg.reset()
    setMcpSigningKeyForTests(null)
    jwksServer.close()
  }
})

test('UnaryHttpTransport: a server that keeps sessions (Hugging Face) gets its session id back on every call, and at the end', async () => {
  const http = await import('node:http')
  const { UnaryHttpTransport } = await import('../src/mcp/unary-transport.js')
  let ended: (id: unknown) => void
  const end = new Promise<unknown>((resolve) => (ended = resolve))
  const server = http.createServer(async (req, res) => {
    const id = req.headers['mcp-session-id']
    if (req.method === 'DELETE') {
      res.writeHead(200).end()
      return ended(id)
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const first = (JSON.parse(raw) as { method: string }).method === 'initialize'
    if (!first && id !== 's-1') return void res.writeHead(400, { 'content-type': 'application/json' }).end('{"jsonrpc":"2.0","id":2,"error":{"code":-32600,"message":"Session ID required"}}')
    res.writeHead(200, { 'content-type': 'application/json', ...(first ? { 'mcp-session-id': 's-1' } : {}) }).end('{"jsonrpc":"2.0","id":2,"result":{}}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const transport = new UnaryHttpTransport(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`)
    const received: object[] = []
    transport.onmessage = (m) => received.push(m)
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    await transport.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    assert.ok(received.length === 2 && received.every((m) => 'result' in m), JSON.stringify(received))
    await transport.close()
    assert.equal(await end, 's-1')
  } finally {
    server.close()
  }
})

test('UnaryHttpTransport: an SSE answer is delivered at once when the server holds the stream open after it', { timeout: 5_000 }, async () => {
  const http = await import('node:http')
  const { UnaryHttpTransport } = await import('../src/mcp/unary-transport.js')
  let dropped: () => void
  const drop = new Promise<void>((resolve) => (dropped = resolve))
  const answer = Buffer.from('data: {"jsonrpc":"2.0","id":7,"result":{"tools":[{"name":"é"}]}}\r\n\r\n')
  const cut = answer.indexOf(Buffer.from('é')) + 1
  const server = http.createServer((req, res) => {
    res.on('close', () => dropped())
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(': keepalive\n\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n')
    // Split inside a character and an event; never ended.
    setTimeout(() => res.write(answer.subarray(0, cut)), 20)
    setTimeout(() => res.write(answer.subarray(cut)), 40)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const transport = new UnaryHttpTransport(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`)
    const received: unknown[] = []
    transport.onmessage = (m) => received.push(m)
    await transport.send({ jsonrpc: '2.0', id: 7, method: 'tools/list' })
    assert.deepEqual(received, [
      { jsonrpc: '2.0', method: 'notifications/progress', params: {} },
      { jsonrpc: '2.0', id: 7, result: { tools: [{ name: 'é' }] } },
    ])
    await drop
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('UnaryHttpTransport: an SSE stream without a usable answer fails at once, not at the timeout', { timeout: 5_000 }, async (t) => {
  const http = await import('node:http')
  const { UnaryHttpTransport, UpstreamHttpError, UpstreamResponseTooLargeError } = await import('../src/mcp/unary-transport.js')
  const progress = 'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n'
  const cases = [
    { name: 'ends after a notification', body: progress, ends: true, error: UpstreamHttpError },
    { name: 'sends malformed JSON', body: 'data:\n\ndata: {"jsonrpc":\n\n', ends: false, error: SyntaxError },
    { name: 'passes the size cap', body: progress.repeat(20), ends: false, error: UpstreamResponseTooLargeError },
  ]
  for (const { name, body, ends, error } of cases) {
    await t.test(name, async () => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(body)
        if (ends) res.end()
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      try {
        const transport = new UnaryHttpTransport(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`, {}, undefined, { maxResponseBytes: 1_000 })
        await assert.rejects(transport.send({ jsonrpc: '2.0', id: 7, method: 'tools/list' }), error)
      } finally {
        server.closeAllConnections()
        server.close()
      }
    })
  }
})
