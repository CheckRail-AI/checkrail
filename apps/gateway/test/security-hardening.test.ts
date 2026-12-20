import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import http from 'node:http'
import { test } from 'node:test'
import { performance } from 'node:perf_hooks'
import { Agent } from 'undici'

process.env.DATABASE_URL ??= 'postgresql://unused:unused@localhost:5432/unused'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-0000000000000000'
process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = '1'

const { orgDataKey, seal, tokenAad, clientSecretAad } = await import('@checkrail-ai/credential-broker')
const {
  aggregateTools,
  DEFAULT_MAX_TOOLS_PER_UPSTREAM,
  inlineLocalRefs,
  MAX_REQUEST_VISITS,
  maxToolsPerUpstream,
} = await import('../src/mcp/org-endpoint.js')
const {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  DISCOVERY_UPSTREAM_TIMEOUT_MS,
  TunnelRpcTransport,
  UnaryHttpTransport,
  UpstreamHttpError,
  UpstreamResponseTooLargeError,
} = await import('../src/mcp/unary-transport.js')
const { brokeredToken } = await import('../src/upstream/broker.js')
type BrokerDeps = import('../src/upstream/broker.js').BrokerDeps
const {
  checkPrincipalRateLimit,
  clientIpFrom,
  createRateLimiter,
  failedTokenCache,
  gatewayRateLimits,
  MCP_BODY_LIMIT_BYTES,
  normalizeIpKey,
  org,
} = await import('../src/routes/org.js')
const { trustedProxyHops } = await import('../src/env.js')
const { assertUpstreamTransportSecurity, inputSchemaFor, lookupPinnedAnnotations, MAX_CATALOG_TOOLS } = await import('../src/mcp/proxy-factory.js')
const { mcp } = await import('../src/routes/mcp.js')
const { internal, CONNECTOR_TEST_PATH } = await import('../src/routes/internal.js')
const { verifyLiveDeviceSession } = await import('../src/middleware/device.js')
const { createTunnelUpgradeHandler, forwardViaTunnel, handleTunnelMessage, isTunnelConnected, registerTunnel, unregisterTunnel } = await import('../src/tunnel/registry.js')
const { KeysUnavailableError, verifyOrgAccessToken } = await import('../src/lib/mcp-token.js')
const { UpstreamUrlBlockedError } = await import('../src/upstream/ssrf.js')

test('inlineLocalRefs caps total schema ref expansion work per schema and per request', () => {
  // Deeply branching local $defs graph exceeds the per-schema budget and returns cleanly.
  const defs: Record<string, unknown> = { d25: { type: 'string' } }
  for (let i = 24; i >= 0; i--) {
    defs[`d${i}`] = {
      type: 'object',
      properties: {
        a: { $ref: `#/$defs/d${i + 1}` },
        b: { $ref: `#/$defs/d${i + 1}` },
      },
    }
  }
  const deepSchema = {
    type: 'object',
    $defs: defs,
    properties: { root: { $ref: '#/$defs/d0' } },
  }

  const start = performance.now()
  const out = inlineLocalRefs(deepSchema)
  const elapsedMs = performance.now() - start

  assert.equal(out, deepSchema, 'returns original schema unchanged on per-schema budget overflow')
  assert.ok(elapsedMs < 200, `expected < 200ms, took ${elapsedMs.toFixed(1)}ms`)

  // Shared per-request visit budget stops expansion across many moderate schemas in one listing.
  const mediumSchema = () => ({
    type: 'object',
    $defs: { leaf: { type: 'string' } },
    properties: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, { $ref: '#/$defs/leaf' }])),
  })
  const budget = { visits: 0, limit: 50 }
  const aggregated = aggregateTools(
    [
      {
        serverId: 'srv',
        tools: Array.from({ length: 10 }, (_, i) => ({ name: `t${i}`, inputSchema: mediumSchema() })),
      },
    ],
    { prefixed: true, visitBudget: budget },
  )
  assert.ok(budget.visits > 50 && budget.visits <= 60, 'shared visit budget caps cumulative work across tools')
  assert.equal('$defs' in (aggregated[0]!.inputSchema as object), false, 'first schema is inlined within budget')
  assert.equal('$defs' in (aggregated.at(-1)!.inputSchema as object), true, 'later schemas stay untouched once request budget is exhausted')
  assert.equal(MAX_REQUEST_VISITS, 200_000)
})

test('inputSchemaFor never compiles an untrusted upstream schema: a catastrophic pattern costs nothing', () => {
  const evil = { type: 'object', properties: { q: { type: 'string', pattern: '^(a+)+$' } } }
  const started = performance.now()
  for (let i = 0; i < 50; i++) {
    const schema = inputSchemaFor({ ...evil, $id: 'urn:shared' })
    const result = schema['~standard'].validate({ q: `${'a'.repeat(40)}!` })
    assert.ok(!('issues' in result && result.issues), 'pass-through: arguments go to the upstream as sent')
  }
  assert.ok(performance.now() - started < 1000, 'no regex ran, no $id collision threw')
})

test('aggregateTools enforces per-upstream tool cap (default 500, configurable via env)', () => {
  const prev = process.env.GATEWAY_MAX_TOOLS_PER_UPSTREAM
  try {
    delete process.env.GATEWAY_MAX_TOOLS_PER_UPSTREAM
    assert.equal(maxToolsPerUpstream(), DEFAULT_MAX_TOOLS_PER_UPSTREAM)

    process.env.GATEWAY_MAX_TOOLS_PER_UPSTREAM = '3'
    assert.equal(maxToolsPerUpstream(), 3)

    const tools = Array.from({ length: 10 }, (_, i) => ({ name: `tool_${i}` }))
    const out = aggregateTools([{ serverId: 's1', tools }], { prefixed: true })
    assert.equal(out.length, 3)
    assert.deepEqual(
      out.map((t) => t.upstreamName),
      ['tool_0', 'tool_1', 'tool_2'],
    )
  } finally {
    if (prev === undefined) delete process.env.GATEWAY_MAX_TOOLS_PER_UPSTREAM
    else process.env.GATEWAY_MAX_TOOLS_PER_UPSTREAM = prev
  }
})

test('brokeredToken uses tx-bound lock ops (no second pool connection) and bounds token HTTP calls with AbortSignal', async () => {
  const kek = randomBytes(32)
  const orgId = 'org-lock-test'
  const wrapped = new Map<string, Uint8Array>()
  const keyStore = {
    load: async (id: string) => wrapped.get(id) ?? null,
    createIfAbsent: async (id: string, w: Buffer) => void (wrapped.has(id) || wrapped.set(id, w)),
  }
  const key = await orgDataKey(kek, orgId, keyStore)
  const ids = { organizationId: orgId, memberId: 'm-1', appId: 'app-lock-1' }

  const signalsSeen: (AbortSignal | null | undefined)[] = []
  let tokenResponse: { status: number; body: Record<string, unknown> } = {
    status: 200,
    body: { access_token: 'fresh-access', refresh_token: 'fresh-refresh', expires_in: 3600 },
  }
  const fakeFetch = async (_url: string, init: RequestInit) => {
    signalsSeen.push(init.signal)
    return new Response(JSON.stringify(tokenResponse.body), { status: tokenResponse.status })
  }

  let outerSaveTokensCalled = false
  let outerDropAccountCalled = false
  let txSaveTokensCalled = false
  let txDropAccountCalled = false

  const makeAccount = () => ({
    id: 'acct-lock-1',
    ...ids,
    accessTokenCiphertext: new Uint8Array(seal(key, 'expired-access', tokenAad(ids, 'access'))),
    refreshTokenCiphertext: new Uint8Array(seal(key, 'old-refresh', tokenAad(ids, 'refresh'))),
    accessTokenExpiresAt: new Date(Date.now() - 1_000),
    lastUsedAt: new Date(),
  })

  const baseDeps: BrokerDeps = {
    kek,
    keyStore,
    fetch: fakeFetch,
    loadApp: async () => ({
      id: ids.appId,
      organizationId: orgId,
      mcpServerId: 'github',
      clientId: 'cid',
      clientSecretCiphertext: new Uint8Array(seal(key, 'csec', clientSecretAad({ organizationId: orgId, mcpServerId: 'github' }))),
      tokenEndpoint: 'https://as.example.com/token',
      revocationEndpoint: null,
      scopes: ['repo'],
    }),
    loadAccount: async () => makeAccount(),
    withAccountLock: async (_id, fn) =>
      fn(makeAccount(), {
        saveTokens: async () => {
          txSaveTokensCalled = true
        },
        dropAccount: async () => {
          txDropAccountCalled = true
        },
      }),
    saveTokens: async () => {
      outerSaveTokensCalled = true
      throw new Error('must not acquire outer prisma pool connection inside withAccountLock')
    },
    dropAccount: async () => {
      outerDropAccountCalled = true
      throw new Error('must not acquire outer prisma pool connection inside withAccountLock')
    },
    touch: async () => {},
    now: () => new Date(),
  }

  const refreshed = await brokeredToken(orgId, 'm-1', { id: 'github', url: 'https://mcp.example.com' }, baseDeps)
  assert.deepEqual(refreshed, { kind: 'linked', accessToken: 'fresh-access' })
  assert.equal(txSaveTokensCalled, true)
  assert.equal(outerSaveTokensCalled, false)
  assert.ok(signalsSeen[0] instanceof AbortSignal, 'refresh token fetch must receive AbortSignal')

  // invalid_grant path must also use txOps.dropAccount, never outer deps.dropAccount.
  tokenResponse = { status: 400, body: { error: 'invalid_grant' } }
  const revoked = await brokeredToken(orgId, 'm-1', { id: 'github', url: 'https://mcp.example.com' }, baseDeps)
  assert.deepEqual(revoked, { kind: 'not_linked', reason: 'not_linked' })
  assert.equal(txDropAccountCalled, true)
  assert.equal(outerDropAccountCalled, false)

  // client_credentials path must use txOps.saveAppToken, never outer deps.saveAppToken.
  let txSaveAppCalled = false
  let outerSaveAppCalled = false
  tokenResponse = { status: 200, body: { access_token: 'cc-tok', expires_in: 3600 } }
  const ccApp = {
    id: 'app-cc-lock',
    organizationId: orgId,
    mcpServerId: 'datadog',
    clientId: 'cid',
    clientSecretCiphertext: new Uint8Array(seal(key, 'csec', clientSecretAad({ organizationId: orgId, mcpServerId: 'datadog' }))),
    tokenEndpoint: 'https://as.example.com/token',
    revocationEndpoint: null,
    scopes: ['read'],
    accessTokenCiphertext: null,
    accessTokenExpiresAt: null,
  }
  const ccRes = await brokeredToken(
    orgId,
    'm-1',
    { id: 'datadog', url: 'https://mcp.example.com', auth: { type: 'client_credentials' } },
    {
      ...baseDeps,
      loadApp: async () => ccApp,
      withAppLock: async (_id, fn) =>
        fn(ccApp, {
          saveAppToken: async () => {
            txSaveAppCalled = true
          },
        }),
      saveAppToken: async () => {
        outerSaveAppCalled = true
        throw new Error('must not acquire outer prisma pool connection inside withAppLock')
      },
    },
  )
  assert.deepEqual(ccRes, { kind: 'linked', accessToken: 'cc-tok' })
  assert.equal(txSaveAppCalled, true)
  assert.equal(outerSaveAppCalled, false)
  assert.ok(signalsSeen.at(-1) instanceof AbortSignal, 'client_credentials fetch must receive AbortSignal')
})

test('UnaryHttpTransport reuses one pinned Agent, applies 20s/60s method timeouts, caps streaming bytes, and aborts+destroys on close()', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }))
      return
    }
    if (req.url === '/accepted') {
      res.writeHead(202).end('ignored')
      return
    }
    if (req.url === '/big-cl') {
      const payload = 'x'.repeat(2048)
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(payload.length) })
      res.end(payload)
      return
    }
    if (req.url === '/big-chunked') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"jsonrpc":"2.0","id":1,"result":"')
      for (let i = 0; i < 32; i++) res.write('a'.repeat(128))
      res.end('"}')
      return
    }
    if (req.url === '/stall') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return
    }
    res.writeHead(500).end('err')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  server.unref()
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  const agents: Agent[] = []
  const trackedDispatcher = () => {
    const agent = new Agent()
    agents.push(agent)
    return agent
  }

  try {
    // 1. Method-aware timeouts: 20s for initialize & tools/list, 60s for tools/call.
    const defaultTimeoutTransport = new UnaryHttpTransport(`${base}/ok`)
    assert.equal(defaultTimeoutTransport.timeoutMsFor({ jsonrpc: '2.0', id: 1, method: 'initialize' }), DISCOVERY_UPSTREAM_TIMEOUT_MS)
    assert.equal(defaultTimeoutTransport.timeoutMsFor({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), DISCOVERY_UPSTREAM_TIMEOUT_MS)
    assert.equal(defaultTimeoutTransport.timeoutMsFor({ jsonrpc: '2.0', id: 3, method: 'tools/call' }), DEFAULT_UPSTREAM_TIMEOUT_MS)
    assert.equal(DISCOVERY_UPSTREAM_TIMEOUT_MS, 20_000)
    assert.equal(DEFAULT_UPSTREAM_TIMEOUT_MS, 60_000)

    // 2. One pinned Agent is reused across multiple sends and destroyed on close().
    const reused = new UnaryHttpTransport(
      `${base}/ok`,
      {},
      { address: '127.0.0.1', family: 4 },
      { maxResponseBytes: 1024, createDispatcher: trackedDispatcher },
    )
    const received: unknown[] = []
    reused.onmessage = (m) => received.push(m)
    await reused.send({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    await reused.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    await reused.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    assert.equal(received.length, 2)
    assert.equal(agents.length, 1, 'one pinned Agent reused across sends')
    assert.equal(agents[0]!.destroyed, false)
    await reused.close()
    assert.equal(agents[0]!.destroyed, true, 'close() destroys pinned Agent')

    // 3. Declared Content-Length and chunked streaming responses over cap are rejected.
    const bigCl = new UnaryHttpTransport(`${base}/big-cl`, {}, undefined, { maxResponseBytes: 512 })
    await assert.rejects(bigCl.send({ jsonrpc: '2.0', id: 1, method: 'ping' }), UpstreamResponseTooLargeError)

    const bigChunked = new UnaryHttpTransport(`${base}/big-chunked`, {}, undefined, { maxResponseBytes: 512 })
    await assert.rejects(bigChunked.send({ jsonrpc: '2.0', id: 1, method: 'ping' }), UpstreamResponseTooLargeError)

    // 4. Upstream HTTP error throws UpstreamHttpError.
    const errTransport = new UnaryHttpTransport(`${base}/err`)
    await assert.rejects(
      errTransport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      (e: unknown) => e instanceof UpstreamHttpError && e.status === 500,
    )

    // 5. Stalled upstream aborted by AbortSignal.timeout.
    const stallTimeout = new UnaryHttpTransport(`${base}/stall`, {}, undefined, { timeoutMs: 120 })
    const t0 = performance.now()
    await assert.rejects(stallTimeout.send({ jsonrpc: '2.0', id: 1, method: 'ping' }))
    assert.ok(performance.now() - t0 < 1_000, 'stalled upstream must abort on timeout')

    // 6. close() aborts in-flight stalled request and destroys pinned Agent without hanging.
    const stallClose = new UnaryHttpTransport(
      `${base}/stall`,
      {},
      { address: '127.0.0.1', family: 4 },
      { timeoutMs: 60_000, createDispatcher: trackedDispatcher },
    )
    const pending = stallClose.send({ jsonrpc: '2.0', id: 1, method: 'tools/call' })
    const rejected = assert.rejects(pending)
    await new Promise((r) => setTimeout(r, 30))
    const tClose = performance.now()
    await stallClose.close()
    await rejected
    assert.ok(performance.now() - tClose < 1_000, 'close() must abort in-flight request immediately')
    assert.equal(agents[1]!.destroyed, true, 'close() destroys pinned Agent even with stalled request')
  } finally {
    server.close()
  }
})

test('TunnelRpcTransport throws UpstreamResponseTooLargeError on oversize responses', async () => {
  const errors: Error[] = []
  const transport = new TunnelRpcTransport(
    'stdio-srv',
    async () => new Uint8Array(1024),
    256,
  )
  transport.onerror = (err) => errors.push(err)
  await assert.rejects(
    transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/call' }),
    UpstreamResponseTooLargeError,
  )
  assert.equal(errors.length, 1)
  assert.ok(errors[0] instanceof UpstreamResponseTooLargeError)
})

test('createRateLimiter enforces per-key limits, window resets, and bounded memory', () => {
  const limiter = createRateLimiter({ windowMs: 1_000, max: 2, maxEntries: 3 })
  assert.deepEqual(limiter.check('org-a', 100), { allowed: true })
  assert.deepEqual(limiter.check('org-a', 200), { allowed: true })
  const denied = limiter.check('org-a', 300)
  assert.equal(denied.allowed, false)
  assert.ok(!denied.allowed && denied.retryAfterSec >= 1)

  // Separate org bucket is unaffected.
  assert.deepEqual(limiter.check('org-b', 300), { allowed: true })

  // After window expires, org-a is allowed again.
  assert.deepEqual(limiter.check('org-a', 1_200), { allowed: true })

  // Bounded eviction: many unique keys never fail or grow unbounded.
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(limiter.check(`ip-${i}`, 1_200), { allowed: true })
  }

  // Re-inserting an expired key moves it to the back so O(1) prefix pruning still evicts older expired keys first.
  const ordered = createRateLimiter({ windowMs: 1_000, max: 1, maxEntries: 2 })
  assert.deepEqual(ordered.check('k1', 100), { allowed: true }) // resetAt 1100
  assert.deepEqual(ordered.check('k2', 500), { allowed: true }) // resetAt 1500
  assert.deepEqual(ordered.check('k1', 1_200), { allowed: true }) // resetAt 2200
  assert.deepEqual(ordered.check('k3', 1_600), { allowed: true }) // prunes k2, keeps k1
  assert.equal(ordered.check('k1', 1_600).allowed, false, 'k1 must not be evicted before expired k2')
})

test('clientIpFrom and normalizeIpKey handle proxy hops, empty env, IPv6 /64 bucketing, and IPv4-mapped IPv6', () => {
  assert.equal(clientIpFrom('1.2.3.4, 198.51.100.1', '127.0.0.1', 0), '127.0.0.1')
  assert.equal(clientIpFrom('1.2.3.4', undefined, 0), null)
  assert.equal(clientIpFrom('1.2.3.4, 198.51.100.1', '10.0.0.1', 1), '198.51.100.1')
  assert.equal(clientIpFrom('1.2.3.4, 198.51.100.1, 10.0.0.2', '10.0.0.1', 2), '198.51.100.1')
  assert.equal(clientIpFrom('198.51.100.1', '10.0.0.1', 2), '10.0.0.1')
  assert.equal(clientIpFrom(undefined, '10.0.0.1', 1), '10.0.0.1')
  assert.equal(clientIpFrom(undefined, undefined, 1), null)

  // IPv6 /64 prefix bucketing groups addresses in the same /64 allocation.
  assert.equal(normalizeIpKey('2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64')
  assert.equal(normalizeIpKey('2001:db8:1:2::99'), '2001:db8:1:2::/64')
  assert.notEqual(normalizeIpKey('2001:db8:1:2::1'), normalizeIpKey('2001:db8:1:3::1'))
  // Dual-stack IPv4-mapped IPv6 unwraps to IPv4 so different IPv4 clients keep distinct buckets.
  assert.equal(normalizeIpKey('::ffff:198.51.100.5'), '198.51.100.5')
  assert.equal(normalizeIpKey('::ffff:c633:6405'), '198.51.100.5')
  assert.equal(normalizeIpKey('::ffff:198.51.100.6'), '198.51.100.6')
  assert.equal(normalizeIpKey('198.51.100.5'), '198.51.100.5')

  // Unset or blank means the default 1; anything else invalid stops the gateway at boot.
  assert.equal(trustedProxyHops(undefined), 1)
  assert.equal(trustedProxyHops('   '), 1)
  assert.equal(trustedProxyHops(''), 1)
  assert.equal(trustedProxyHops('0'), 0)
  assert.equal(trustedProxyHops(' 2 '), 2)
  for (const bad of ['6', '-1', '1.5', 'one']) assert.throws(() => trustedProxyHops(bad), /TRUSTED_PROXY_HOPS/)
  assert.equal(clientIpFrom('1.2.3.4, 198.51.100.9', '10.0.0.1'), '198.51.100.9')

  // A port some proxies append is dropped; bare IPv6 is not mistaken for ip:port.
  assert.equal(normalizeIpKey('198.51.100.5:5678'), '198.51.100.5')
  assert.equal(normalizeIpKey('[2001:db8:1:2::1]:5678'), '2001:db8:1:2::/64')
  assert.equal(normalizeIpKey('[::1]:5678'), '0:0:0:0::/64')
  assert.equal(normalizeIpKey('::1'), '0:0:0:0::/64')
  assert.equal(normalizeIpKey('2001:db8:1:2::5678'), '2001:db8:1:2::/64')
  assert.equal(normalizeIpKey('[::ffff:198.51.100.5]:443'), '198.51.100.5')
})

test('rate limiter: peek does not count, and a bucket at its limit survives key churn until its window ends', () => {
  const limiter = createRateLimiter({ windowMs: 1_000, max: 2, maxEntries: 3 })
  assert.deepEqual(limiter.peek('a', 0), { allowed: true })
  assert.deepEqual(limiter.peek('a', 0), { allowed: true }, 'peek never counts')
  limiter.check('a', 0)
  assert.deepEqual(limiter.peek('a', 0), { allowed: true })
  limiter.check('a', 0)
  assert.equal(limiter.peek('a', 10).allowed, false, 'at its limit: the next request would be refused')

  // Fresh keys evict buckets under their limit, never the one at it.
  for (let i = 0; i < 50; i++) limiter.check(`churn-${i}`, 100 + i)
  assert.equal(limiter.peek('a', 500).allowed, false, 'churn did not flush the limited bucket')
  assert.equal(limiter.check('a', 500).allowed, false)
  // Its window ends: allowed again.
  assert.deepEqual(limiter.peek('a', 1_000), { allowed: true })

  // Every bucket at its limit: fail closed for new keys while preserving existing limited buckets.
  const full = createRateLimiter({ windowMs: 1_000, max: 1, maxEntries: 2 })
  full.check('x', 0)
  full.check('y', 0)
  assert.equal(full.check('z', 10).allowed, false)
  assert.equal(full.peek('z', 10).allowed, false)
  assert.equal(full.peek('x', 10).allowed, false)
  assert.equal(full.peek('y', 10).allowed, false)
})

test('failed-auth IP bucket: counts only real failures, never refuses a valid credential, and challenges every 401/429; expired tokens have their own bucket', async () => {
  const { createHmac } = await import('node:crypto')
  const { orgAuthDeps } = await import('../src/middleware/org.js')
  const { planAccessDeps } = await import('../src/lib/plan-access.js')
  const now = Math.floor(Date.now() / 1000)
  const deviceJwt = (claims: Record<string, unknown>) => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
    const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}`
    return `${head}.${createHmac('sha256', process.env.DEVICE_JWT_SECRET!).update(head).digest('base64url')}`
  }
  const expired = deviceJwt({ sub: 'member-1', org: 'org-full', tid: 't1', did: 'device-1', iat: now - 600, exp: now - 60 })
  const valid = deviceJwt({ sub: 'member-1', org: 'org-full', tid: 't1', did: 'device-1', iat: now, exp: now + 600 })
  const forged = `${valid.slice(0, -2)}xx`
  const saved = { ...orgAuthDeps }
  const savedPlan = { ...planAccessDeps }
  const prevEnv = { unauth: process.env.GATEWAY_UNAUTH_IP_RPM, expired: process.env.GATEWAY_EXPIRED_IP_RPM }
  let authWork = 0
  orgAuthDeps.loadOrgId = async (slug) => {
    authWork++
    return slug === 'acme' ? 'org-full' : null
  }
  orgAuthDeps.loadDeviceToken = async () => ({
    revokedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    deviceId: 'device-1',
    memberId: 'member-1',
    organizationId: 'org-full',
  })
  orgAuthDeps.loadMember = async () => ({ active: true, organizationId: 'org-full' })
  orgAuthDeps.loadDevice = async () => ({ revokedAt: null, organizationId: 'org-full', memberId: 'member-1' })
  // Past auth and the principal limits, the plan check answers: proof the request was served.
  planAccessDeps.loadCommercial = async () => ({ status: 'suspended' }) as never
  gatewayRateLimits.unauthIp.reset()
  gatewayRateLimits.unauthHardIp.reset()
  gatewayRateLimits.orgPreAuthIp.reset()
  gatewayRateLimits.expiredIp.reset()
  failedTokenCache.reset()
  try {
    process.env.GATEWAY_UNAUTH_IP_RPM = '2'
    process.env.GATEWAY_EXPIRED_IP_RPM = '3'
    const init = (token: string | null, ip: string) => ({
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: '{}',
    })
    const viaOrg = (token: string | null, ip: string) => org.request('/org/acme/mcp', init(token, ip))
    const viaMcp = (token: string | null, ip: string) => mcp.request('/github', init(token, ip))
    const challenged = (res: Response) => assert.match(res.headers.get('www-authenticate') ?? '', /resource_metadata=/)

    // Expired tokens never fill the failed-auth bucket: every one is a 401 with the challenge.
    for (let i = 0; i < 3; i++) {
      const res = await viaOrg(expired, '203.0.113.70')
      assert.equal(res.status, 401)
      assert.match(res.headers.get('www-authenticate') ?? '', /resource_metadata=.*error="invalid_token"/)
    }
    // Their own bucket is now full: still a 401 with the challenge (so clients refresh), with no auth work.
    authWork = 0
    const cheap = await viaOrg(expired, '203.0.113.70')
    assert.equal(cheap.status, 401)
    challenged(cheap)
    assert.equal((await viaMcp(expired, '203.0.113.70')).status, 401)
    assert.equal(authWork, 0)
    assert.equal((await viaOrg(valid, '203.0.113.70')).status, 403, 'a valid token is still served')

    // Real failures fill the failed-auth bucket (2), then are refused with 429 and the challenge.
    assert.equal((await viaOrg(null, '203.0.113.71')).status, 401)
    assert.equal((await viaMcp(forged, '203.0.113.71')).status, 401)
    authWork = 0
    for (const res of [await viaOrg(null, '203.0.113.71'), await viaOrg(forged, '203.0.113.71'), await viaOrg('garbage', '203.0.113.71')]) {
      assert.equal(res.status, 429)
      assert.ok(Number(res.headers.get('retry-after')) >= 1)
      challenged(res)
    }
    assert.equal((await viaMcp(null, '203.0.113.71')).status, 429)
    assert.equal((await viaMcp(forged, '203.0.113.71')).status, 429)
    assert.equal(authWork, 0, 'requests that cannot authenticate cost no auth work while the bucket is full')

    // A valid credential from that same address is still authenticated and served.
    assert.equal((await viaOrg(valid, '203.0.113.71')).status, 403)
    // A plausible token that then fails auth is refused with 429 and the challenge.
    orgAuthDeps.loadMember = async () => ({ active: false, organizationId: 'org-full' })
    const failed = await viaOrg(valid, '203.0.113.71')
    assert.equal(failed.status, 429)
    challenged(failed)
  } finally {
    Object.assign(orgAuthDeps, saved)
    Object.assign(planAccessDeps, savedPlan)
    gatewayRateLimits.unauthIp.reset()
    gatewayRateLimits.unauthHardIp.reset()
    gatewayRateLimits.orgPreAuthIp.reset()
    gatewayRateLimits.expiredIp.reset()
    failedTokenCache.reset()
    if (prevEnv.unauth === undefined) delete process.env.GATEWAY_UNAUTH_IP_RPM
    else process.env.GATEWAY_UNAUTH_IP_RPM = prevEnv.unauth
    if (prevEnv.expired === undefined) delete process.env.GATEWAY_EXPIRED_IP_RPM
    else process.env.GATEWAY_EXPIRED_IP_RPM = prevEnv.expired
  }
})

test('catalog capture records up to MAX_CATALOG_TOOLS per listing', async () => {
  const { catalogTools, MAX_CATALOG_TOOLS } = await import('../src/mcp/proxy-factory.js')
  const small = [{ name: 'a' }]
  assert.equal(catalogTools('s', small), small)
  const big = Array.from({ length: MAX_CATALOG_TOOLS + 10 }, (_, i) => ({ name: `t${i}` }))
  assert.equal(catalogTools('s', big).length, MAX_CATALOG_TOOLS)
  assert.ok(MAX_CATALOG_TOOLS > DEFAULT_MAX_TOOLS_PER_UPSTREAM)
})

test('TunnelRpcTransport fails the pending request at once when the tunnel errors', async () => {
  const transport = new TunnelRpcTransport('stdio-srv', async () => {
    throw new Error('tunnel disconnected')
  })
  const errors: Error[] = []
  transport.onerror = (err) => errors.push(err)
  await assert.rejects(transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/call' }), /tunnel disconnected/)
  assert.equal(errors.length, 1)
})

test('checkPrincipalRateLimit isolates per-member buckets and enforces configurable per-org ceiling', () => {
  const prevPrincipal = process.env.GATEWAY_PRINCIPAL_RPM
  const prevOrg = process.env.GATEWAY_ORG_RPM
  gatewayRateLimits.principal.reset()
  gatewayRateLimits.org.reset()
  try {
    process.env.GATEWAY_PRINCIPAL_RPM = '2'
    process.env.GATEWAY_ORG_RPM = '3'

    assert.equal(checkPrincipalRateLimit('org-1', 'm-1').allowed, true)
    assert.equal(checkPrincipalRateLimit('org-1', 'm-1').allowed, true)
    assert.equal(checkPrincipalRateLimit('org-1', 'm-1').allowed, false, 'm-1 hits principal limit')

    // m-2 in org-1 still succeeds until org ceiling (3) is reached.
    assert.equal(checkPrincipalRateLimit('org-1', 'm-2').allowed, true)
    assert.equal(checkPrincipalRateLimit('org-1', 'm-2').allowed, false, 'org-1 hits org ceiling')

    // org-2 is completely unaffected.
    assert.equal(checkPrincipalRateLimit('org-2', 'm-9').allowed, true)
  } finally {
    gatewayRateLimits.principal.reset()
    gatewayRateLimits.org.reset()
    if (prevPrincipal === undefined) delete process.env.GATEWAY_PRINCIPAL_RPM
    else process.env.GATEWAY_PRINCIPAL_RPM = prevPrincipal
    if (prevOrg === undefined) delete process.env.GATEWAY_ORG_RPM
    else process.env.GATEWAY_ORG_RPM = prevOrg
  }
})

test('MCP and Org HTTP routes enforce bodyLimit (413) and IPv6 /64 unauth/metadata rate limits (429)', async () => {
  const prevUnauth = process.env.GATEWAY_UNAUTH_IP_RPM
  const prevMeta = process.env.GATEWAY_METADATA_IP_RPM
  gatewayRateLimits.unauthIp.reset()
  gatewayRateLimits.orgMetadataIp.reset()

  try {
    process.env.GATEWAY_UNAUTH_IP_RPM = '2'
    process.env.GATEWAY_METADATA_IP_RPM = '2'

    const oversized = 'a'.repeat(MCP_BODY_LIMIT_BYTES + 128)
    const mcpLarge = await mcp.request('/github', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.10' },
      body: oversized,
    })
    assert.equal(mcpLarge.status, 413, 'POST /:mcpServerId must reject bodies over 1 MiB')

    const orgLarge = await org.request('/org/acme/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.11' },
      body: oversized,
    })
    assert.equal(orgLarge.status, 413, 'POST /org/:orgSlug/mcp must reject bodies over 1 MiB')

    // Unauthenticated MCP requests from two addresses in the same IPv6 /64 share one unauthIp bucket.
    const u1 = await mcp.request('/github', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '2001:db8:cafe:1::1' },
      body: '{}',
    })
    assert.equal(u1.status, 401)
    const u2 = await org.request('/org/acme/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '2001:db8:cafe:1::2' },
      body: '{}',
    })
    assert.equal(u2.status, 401)
    const u3 = await org.request('/org/acme/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '2001:db8:cafe:1::99' },
      body: '{}',
    })
    assert.equal(u3.status, 429, 'third unauth request from same IPv6 /64 is rate limited')
    assert.ok(Number(u3.headers.get('retry-after')) >= 1)

    // Metadata endpoint enforces per-IP /64 limit cleanly.
    const m1 = await org.request('/.well-known/oauth-protected-resource/org/acme/mcp', {
      headers: { 'x-forwarded-for': '203.0.113.55' },
    })
    const m2 = await org.request('/.well-known/oauth-protected-resource/org/acme/mcp', {
      headers: { 'x-forwarded-for': '203.0.113.55' },
    })
    const m3 = await org.request('/.well-known/oauth-protected-resource/org/acme/mcp', {
      headers: { 'x-forwarded-for': '203.0.113.55' },
    })
    assert.equal(m1.status, 200)
    assert.equal(m2.status, 200)
    assert.equal(m3.status, 429)

    const otherIp = await org.request('/.well-known/oauth-protected-resource/org/acme/mcp', {
      headers: { 'x-forwarded-for': '203.0.113.56' },
    })
    assert.equal(otherIp.status, 200)
  } finally {
    gatewayRateLimits.unauthIp.reset()
    gatewayRateLimits.orgMetadataIp.reset()
    if (prevUnauth === undefined) delete process.env.GATEWAY_UNAUTH_IP_RPM
    else process.env.GATEWAY_UNAUTH_IP_RPM = prevUnauth
    if (prevMeta === undefined) delete process.env.GATEWAY_METADATA_IP_RPM
    else process.env.GATEWAY_METADATA_IP_RPM = prevMeta
  }
})

test('Org endpoint pre-auth hard cap + negative token cache stops rotating smk_* and fake ES256 floods before DB/ECDSA', async () => {
  const { orgAuthDeps } = await import('../src/middleware/org.js')
  const { planAccessDeps } = await import('../src/lib/plan-access.js')
  const saved = { ...orgAuthDeps }
  const savedPlan = { ...planAccessDeps }
  const prevUnauth = process.env.GATEWAY_UNAUTH_IP_RPM
  const prevHard = process.env.GATEWAY_UNAUTH_HARD_IP_RPM
  let apiKeyHits = 0
  let verifyEs256Hits = 0
  let orgIdHits = 0
  orgAuthDeps.loadOrgId = async (slug) => {
    orgIdHits++
    return slug === 'acme' ? 'org-a' : null
  }
  orgAuthDeps.loadApiKey = async (tok, organizationId) => {
    apiKeyHits++
    return tok === 'smk_valid_key' ? { apiKeyId: 'k1', organizationId, memberId: 'm1' } : null
  }
  orgAuthDeps.verifyAccessToken = async () => {
    verifyEs256Hits++
    return null
  }
  planAccessDeps.loadCommercial = async () => ({ status: 'suspended' }) as never
  gatewayRateLimits.unauthIp.reset()
  gatewayRateLimits.unauthHardIp.reset()
  gatewayRateLimits.orgPreAuthIp.reset()
  failedTokenCache.reset()
  try {
    process.env.GATEWAY_UNAUTH_IP_RPM = '2'
    process.env.GATEWAY_UNAUTH_HARD_IP_RPM = '2'
    const send = (token: string, ip: string) =>
      org.request('/org/acme/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, authorization: `Bearer ${token}` },
        body: '{}',
      })

    // 1. Valid API key refunds hard-cap slot and keeps succeeding.
    for (let i = 0; i < 5; i++) {
      assert.equal((await send('smk_valid_key', '198.51.100.80')).status, 403)
    }

    // 1b. Sending a valid API key to the wrong org slug must NOT lock it out of its real org/resource.
    const wrongOrg = await org.request('/org/other/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.84', authorization: 'Bearer smk_valid_key' },
      body: '{}',
    })
    assert.equal(wrongOrg.status, 401)
    assert.equal((await send('smk_valid_key', '198.51.100.84')).status, 403, 'failedTokenCache must be scoped per target resource')

    // 2. Replaying the same bad smk_* key hits the negative cache (1 DB hit total).
    apiKeyHits = 0
    assert.equal((await send('smk_replay_bad', '198.51.100.81')).status, 401)
    assert.equal((await send('smk_replay_bad', '198.51.100.81')).status, 401)
    assert.equal((await send('smk_replay_bad', '198.51.100.81')).status, 429)
    assert.equal(apiKeyHits, 1, 'replayed bad API key must not re-query Postgres')

    // 3. Rotating random smk_<random> tokens are stopped at GATEWAY_UNAUTH_HARD_IP_RPM (2) with zero DB work past cap.
    apiKeyHits = 0
    assert.equal((await send('smk_rand_1', '198.51.100.82')).status, 401)
    assert.equal((await send('smk_rand_2', '198.51.100.82')).status, 401)
    for (let i = 3; i <= 10; i++) {
      assert.equal((await send(`smk_rand_${i}`, '198.51.100.82')).status, 429)
    }
    assert.equal(apiKeyHits, 2, 'rotating smk_<random> must stop at hard pre-auth cap')

    // 4. Fake ES256 tokens never touch loadOrgId (Postgres) and are stopped at the hard cap before ECDSA.
    verifyEs256Hits = 0
    orgIdHits = 0
    const fakeEs256 = (n: number) =>
      `${Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'at+jwt' })).toString('base64url')}.${Buffer.from(JSON.stringify({ n })).toString('base64url')}.sig${n}`
    assert.equal((await send(fakeEs256(1), '198.51.100.83')).status, 401)
    assert.equal((await send(fakeEs256(2), '198.51.100.83')).status, 401)
    for (let i = 3; i <= 10; i++) {
      assert.equal((await send(fakeEs256(i), '198.51.100.83')).status, 429)
    }
    assert.equal(orgIdHits, 0, 'failed ES256 must never query Postgres')
    assert.equal(verifyEs256Hits, 2, 'rotating fake ES256 must stop at hard pre-auth cap')

    // 5. Replayed revoked or wrong-org CheckRail-signed device JWT hits Postgres only once within cache TTL.
    const signDeviceJwt = (claims: { sub: string; org: string; tid: string; did: string }) => {
      const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
      const nowSec = Math.floor(Date.now() / 1000)
      const p = Buffer.from(JSON.stringify({ ...claims, iat: nowSec, exp: nowSec + 300 })).toString('base64url')
      const s = createHmac('sha256', process.env.DEVICE_JWT_SECRET!).update(`${h}.${p}`).digest('base64url')
      return `${h}.${p}.${s}`
    }
    let deviceTokenHits = 0
    orgAuthDeps.loadDeviceToken = async (tid) => {
      deviceTokenHits++
      return tid === 't-valid'
        ? { revokedAt: null, expiresAt: new Date(Date.now() + 60_000), deviceId: 'd1', memberId: 'm1', organizationId: 'org-a' }
        : null
    }
    orgAuthDeps.loadMember = async () => ({ active: true, organizationId: 'org-a' })
    orgAuthDeps.loadDevice = async () => ({ revokedAt: null, organizationId: 'org-a', memberId: 'm1' })

    const revokedDeviceJwt = signDeviceJwt({ sub: 'm1', org: 'org-a', tid: 't-revoked', did: 'd1' })
    orgIdHits = 0
    deviceTokenHits = 0
    assert.equal((await send(revokedDeviceJwt, '198.51.100.85')).status, 401)
    assert.equal((await send(revokedDeviceJwt, '198.51.100.85')).status, 401)
    assert.equal((await send(revokedDeviceJwt, '198.51.100.85')).status, 429)
    assert.equal(orgIdHits, 1, 'replayed revoked device JWT must query loadOrgId only once within cache TTL')
    assert.equal(deviceTokenHits, 1, 'replayed revoked device JWT must query loadDeviceToken only once within cache TTL')

    const validDeviceJwt = signDeviceJwt({ sub: 'm1', org: 'org-a', tid: 't-valid', did: 'd1' })
    orgIdHits = 0
    const wrongOrgDevice1 = await org.request('/org/other/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.86', authorization: `Bearer ${validDeviceJwt}` },
      body: '{}',
    })
    const wrongOrgDevice2 = await org.request('/org/other/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.86', authorization: `Bearer ${validDeviceJwt}` },
      body: '{}',
    })
    assert.equal(wrongOrgDevice1.status, 401)
    assert.equal(wrongOrgDevice2.status, 401)
    assert.equal(orgIdHits, 1, 'replayed wrong-org device JWT must hit negative cache after first Postgres query')
    assert.equal((await send(validDeviceJwt, '198.51.100.86')).status, 403, 'wrong-org cache entry must not lock device JWT out of its own org')

    // 6. Transient errors thrown inside authenticateOrgRequest refund unauthHardIp so clients are not 429'd.
    let failCount = 0
    orgAuthDeps.loadApiKey = async (tok, organizationId) => {
      if (failCount < 3) {
        failCount++
        throw new Error('transient db error')
      }
      return tok === 'smk_valid_key' ? { apiKeyId: 'k1', organizationId, memberId: 'm1' } : null
    }
    for (let i = 0; i < 3; i++) {
      assert.equal((await send('smk_valid_key', '198.51.100.87')).status, 500)
    }
    assert.equal((await send('smk_valid_key', '198.51.100.87')).status, 403, 'unauthHardIp must be refunded on thrown auth errors')
  } finally {
    Object.assign(orgAuthDeps, saved)
    Object.assign(planAccessDeps, savedPlan)
    gatewayRateLimits.unauthIp.reset()
    gatewayRateLimits.unauthHardIp.reset()
    gatewayRateLimits.orgPreAuthIp.reset()
    failedTokenCache.reset()
    if (prevUnauth === undefined) delete process.env.GATEWAY_UNAUTH_IP_RPM
    else process.env.GATEWAY_UNAUTH_IP_RPM = prevUnauth
    if (prevHard === undefined) delete process.env.GATEWAY_UNAUTH_HARD_IP_RPM
    else process.env.GATEWAY_UNAUTH_HARD_IP_RPM = prevHard
  }
})

test('verifyLiveDeviceSession checks device revocation, token expiry, and org/member ownership', async () => {
  const claims = { sub: 'm1', org: 'org-1', tid: 't1', did: 'd1' }
  const baseDeps = {
    loadDeviceToken: async () => ({
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      deviceId: 'd1',
      memberId: 'm1',
      organizationId: 'org-1',
    }),
    loadMember: async () => ({ active: true, organizationId: 'org-1' }),
    loadDevice: async () => ({ revokedAt: null, organizationId: 'org-1', memberId: 'm1' }),
  }
  assert.deepEqual(await verifyLiveDeviceSession(claims, baseDeps), { ok: true, deviceId: 'd1' })
  assert.equal((await verifyLiveDeviceSession(claims, { ...baseDeps, loadDeviceToken: async () => ({ ...(await baseDeps.loadDeviceToken()), expiresAt: new Date(Date.now() - 1) }) })).ok, false)
  assert.equal((await verifyLiveDeviceSession(claims, { ...baseDeps, loadDeviceToken: async () => ({ ...(await baseDeps.loadDeviceToken()), organizationId: 'org-2' }) })).ok, false)
  assert.equal((await verifyLiveDeviceSession(claims, { ...baseDeps, loadMember: async () => ({ active: true, organizationId: 'org-2' }) })).ok, false)
  assert.equal((await verifyLiveDeviceSession(claims, { ...baseDeps, loadDevice: async () => ({ revokedAt: new Date(), organizationId: 'org-1', memberId: 'm1' }) })).ok, false)
  assert.equal((await verifyLiveDeviceSession(claims, { ...baseDeps, loadDevice: async () => ({ revokedAt: null, organizationId: 'org-2', memberId: 'm1' }) })).ok, false)
  assert.equal((await verifyLiveDeviceSession(claims, { ...baseDeps, loadDevice: async () => ({ revokedAt: null, organizationId: 'org-1', memberId: 'm2' }) })).ok, false)
  assert.equal((await verifyLiveDeviceSession(claims, { ...baseDeps, loadDevice: async () => null })).ok, false)

  // A refresh revokes the row the tunnel connected with: tunnel re-checks accept it while the device's family has a live token.
  const rotatedDeps = { ...baseDeps, loadDeviceToken: async () => ({ ...(await baseDeps.loadDeviceToken()), revokedAt: new Date() }) }
  const families: unknown[] = []
  const withFamily = (live: boolean) => ({ ...rotatedDeps, hasLiveDeviceToken: async (f: unknown) => (families.push(f), live) })
  assert.equal((await verifyLiveDeviceSession(claims, withFamily(true))).ok, false, 'the upgrade itself still needs a live token')
  assert.deepEqual(await verifyLiveDeviceSession(claims, withFamily(true), { acceptRotated: true }), { ok: true, deviceId: 'd1' })
  assert.deepEqual(families, [{ organizationId: 'org-1', memberId: 'm1', deviceId: 'd1' }])
  assert.equal((await verifyLiveDeviceSession(claims, withFamily(false), { acceptRotated: true })).ok, false, 'a revoked family closes the tunnel')
  assert.equal((await verifyLiveDeviceSession(claims, { ...withFamily(true), loadDevice: async () => ({ revokedAt: new Date(), organizationId: 'org-1', memberId: 'm1' }) }, { acceptRotated: true })).ok, false, 'a revoked device closes the tunnel')
  assert.equal((await verifyLiveDeviceSession(claims, { ...withFamily(true), loadMember: async () => ({ active: false, organizationId: 'org-1' }) }, { acceptRotated: true })).ok, false, 'an offboarded Member closes the tunnel')
  const deviceless = { ...withFamily(true), loadDeviceToken: async () => ({ ...(await rotatedDeps.loadDeviceToken()), deviceId: null }) }
  assert.equal((await verifyLiveDeviceSession(claims, deviceless, { acceptRotated: true })).ok, false, 'a token with no device is never treated as rotated')
})

test('tunnel upgrade handler handles socket/ws errors safely, routes all rejections via rejectUpgrade, and active tunnels enforce revocation, heartbeat, and inbound rate limit', async () => {
  const { EventEmitter } = await import('node:events')
  const { WebSocketServer } = await import('ws')

  // 1. Socket error event on upgrade never throws uncaught; rejections use Connection: close.
  const wss = new WebSocketServer({ noServer: true })
  const handler = createTunnelUpgradeHandler(wss, {
    isShuttingDown: () => false,
    checkUpgradeIp: () => ({ allowed: true }),
    verifyToken: () => null,
    verifySession: async () => ({ ok: true, deviceId: 'd1' }),
  })

  const makeSocket = () => {
    const writes: string[] = []
    const sock = Object.assign(new EventEmitter(), {
      writable: true,
      destroyed: false,
      end(chunk?: string) {
        if (chunk) writes.push(chunk)
      },
      destroy() {
        this.destroyed = true
      },
    })
    return { sock, writes }
  }

  const { sock: s1, writes: w1 } = makeSocket()
  handler({ url: '/tunnel', headers: {} } as never, s1 as never, Buffer.alloc(0))
  assert.match(w1[0] ?? '', /^HTTP\/1\.1 401 Unauthorized\r\nConnection: close/)
  assert.doesNotThrow(() => s1.emit('error', new Error('ECONNRESET')))
  assert.equal(s1.destroyed, true)

  const { sock: s2, writes: w2 } = makeSocket()
  handler({ url: '/other', headers: {} } as never, s2 as never, Buffer.alloc(0))
  assert.match(w2[0] ?? '', /^HTTP\/1\.1 404 Not Found\r\nConnection: close/)
  wss.close()

  // The upgrade checks the token strictly; only the periodic re-check accepts a rotated one.
  {
    const sessionOpts: unknown[] = []
    const fakeWs = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      close() { this.readyState = 3 },
      terminate() { this.readyState = 3 },
      ping() {},
      send() {},
    })
    const fakeWss = { handleUpgrade: (_req: unknown, _sock: unknown, _head: unknown, cb: (ws: unknown) => void) => cb(fakeWs) }
    const upgrade = createTunnelUpgradeHandler(fakeWss as never, {
      isShuttingDown: () => false,
      checkUpgradeIp: () => ({ allowed: true }),
      verifyToken: () => ({ sub: 'm1', org: 'org-1', tid: 't1', did: 'dev-opts' }) as never,
      verifySession: async (_claims, opts) => (sessionOpts.push(opts), { ok: true, deviceId: 'dev-opts' }),
      tunnelOptions: { pingIntervalMs: 0, recheckIntervalMs: 20 },
    })
    const { sock } = makeSocket()
    upgrade({ url: '/tunnel', headers: { authorization: 'Bearer x' } } as never, sock as never, Buffer.alloc(0))
    await new Promise((r) => setTimeout(r, 75))
    assert.equal(isTunnelConnected('dev-opts'), true)
    assert.equal(sessionOpts[0], undefined, 'the upgrade itself needs a live token')
    assert.ok(sessionOpts.length >= 2, 'the re-check ran')
    assert.ok(sessionOpts.slice(1).every((o) => (o as { acceptRotated?: boolean } | undefined)?.acceptRotated === true))
    unregisterTunnel('dev-opts', fakeWs as never)
  }

  // 2. Active tunnel: periodic revocation closes with 4001, missed heartbeat terminates, message flood closes with 1008.
  const makeFakeWs = () => {
    const closed: [number, string][] = []
    const ws = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      terminated: false,
      pings: 0,
      close(code: number, reason: string) {
        closed.push([code, reason])
        this.readyState = 3
      },
      terminate() {
        this.terminated = true
        this.readyState = 3
      },
      ping() {
        this.pings++
      },
      send() {},
    })
    return { ws, closed, get terminated() { return ws.terminated }, get pings() { return ws.pings } }
  }

  // Inbound message rate limit
  const flood = makeFakeWs()
  registerTunnel('dev-flood', flood.ws as never, { pingIntervalMs: 0, maxMessagesPerWindow: 2 })
  handleTunnelMessage('dev-flood', '{"type":"ping"}')
  handleTunnelMessage('dev-flood', '{"type":"ping"}')
  assert.equal(isTunnelConnected('dev-flood'), true)
  handleTunnelMessage('dev-flood', '{"type":"ping"}')
  assert.equal(isTunnelConnected('dev-flood'), false)
  assert.deepEqual(flood.closed, [[1008, 'rate_limited']])

  // Late messages from a replaced socket must not count toward or close the replacement tunnel.
  const oldSock = makeFakeWs()
  const newSock = makeFakeWs()
  registerTunnel('dev-replace', oldSock.ws as never, { pingIntervalMs: 0, maxMessagesPerWindow: 2 })
  registerTunnel('dev-replace', newSock.ws as never, { pingIntervalMs: 0, maxMessagesPerWindow: 2 })
  assert.deepEqual(oldSock.closed, [[4000, 'replaced']])
  for (let i = 0; i < 5; i++) {
    handleTunnelMessage('dev-replace', '{"type":"ping"}', Date.now(), oldSock.ws as never)
  }
  assert.equal(isTunnelConnected('dev-replace'), true, 'old socket frames must not rate-limit replacement socket')
  assert.deepEqual(newSock.closed, [])
  unregisterTunnel('dev-replace', newSock.ws as never)

  // Periodic revocation re-check
  let live = true
  const rev = makeFakeWs()
  registerTunnel('dev-rev', rev.ws as never, {
    pingIntervalMs: 0,
    recheckIntervalMs: 25,
    recheckAuth: async () => live,
  })
  live = false
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(isTunnelConnected('dev-rev'), false)
  assert.deepEqual(rev.closed, [[4001, 'revoked']])

  // Missed heartbeat terminates stale socket
  const stale = makeFakeWs()
  registerTunnel('dev-stale', stale.ws as never, { pingIntervalMs: 25 })
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(isTunnelConnected('dev-stale'), false)
  assert.equal(stale.pings >= 1, true)
  assert.equal(stale.terminated, true)
  unregisterTunnel('dev-stale', stale.ws as never)
})

test('assertUpstreamTransportSecurity rejects non-loopback http: with credentials in production', () => {
  const prev = process.env.NODE_ENV
  try {
    process.env.NODE_ENV = 'production'
    assert.throws(
      () => assertUpstreamTransportSecurity(new URL('http://api.example.com/mcp'), true),
      UpstreamUrlBlockedError,
    )
    assert.doesNotThrow(() => assertUpstreamTransportSecurity(new URL('https://api.example.com/mcp'), true))
    assert.doesNotThrow(() => assertUpstreamTransportSecurity(new URL('http://api.example.com/mcp'), false))
    assert.doesNotThrow(() => assertUpstreamTransportSecurity(new URL('http://127.0.0.1:8080/mcp'), true))
    process.env.NODE_ENV = 'development'
    assert.doesNotThrow(() => assertUpstreamTransportSecurity(new URL('http://api.example.com/mcp'), true))
  } finally {
    if (prev === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prev
  }
})

test('lookupPinnedAnnotations ignores Object.prototype keys and POST /internal/connectors/test enforces IP rate limit', async () => {
  const plain = { jira: { delete_issue: { readOnlyHint: false, destructiveHint: true } } }
  assert.equal(lookupPinnedAnnotations(plain, 'jira', 'toString'), undefined)
  assert.equal(lookupPinnedAnnotations(plain, 'jira', 'constructor'), undefined)
  assert.equal(lookupPinnedAnnotations(plain, 'constructor', 'toString'), undefined)
  assert.deepEqual(lookupPinnedAnnotations(plain, 'jira', 'delete_issue'), { readOnlyHint: false, destructiveHint: true })

  const prev = process.env.GATEWAY_INTERNAL_TEST_IP_RPM
  gatewayRateLimits.internalTestIp.reset()
  try {
    process.env.GATEWAY_INTERNAL_TEST_IP_RPM = '2'
    const req = () =>
      internal.request(CONNECTOR_TEST_PATH, {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.99' },
      })
    assert.equal((await req()).status, 401)
    assert.equal((await req()).status, 401)
    assert.equal((await req()).status, 429)
  } finally {
    gatewayRateLimits.internalTestIp.reset()
    if (prev === undefined) delete process.env.GATEWAY_INTERNAL_TEST_IP_RPM
    else process.env.GATEWAY_INTERNAL_TEST_IP_RPM = prev
  }
})

test('brokeredToken drops account safely if refreshTokenCiphertext becomes null while waiting on lock', async () => {
  const kek = randomBytes(32)
  const orgId = 'org-null-rt'
  const wrapped = new Map<string, Uint8Array>()
  const keyStore = {
    load: async (id: string) => wrapped.get(id) ?? null,
    createIfAbsent: async (id: string, w: Buffer) => void (wrapped.has(id) || wrapped.set(id, w)),
  }
  const key = await orgDataKey(kek, orgId, keyStore)
  const ids = { organizationId: orgId, memberId: 'm-1', appId: 'app-1' }
  let droppedReason = ''
  const stale = {
    id: 'acct-1',
    ...ids,
    accessTokenCiphertext: new Uint8Array(seal(key, 'old-access', tokenAad(ids, 'access'))),
    refreshTokenCiphertext: new Uint8Array(seal(key, 'old-refresh', tokenAad(ids, 'refresh'))),
    accessTokenExpiresAt: new Date(Date.now() - 1_000),
    lastUsedAt: new Date(),
  }
  const res = await brokeredToken(orgId, 'm-1', { id: 'github', url: 'https://mcp.example.com' }, {
    kek,
    keyStore,
    fetch: async () => {
      throw new Error('must not fetch when refreshTokenCiphertext is null')
    },
    loadApp: async () => ({
      id: ids.appId,
      organizationId: orgId,
      mcpServerId: 'github',
      clientId: 'cid',
      clientSecretCiphertext: null,
      tokenEndpoint: 'https://as.example.com/token',
      revocationEndpoint: null,
      scopes: [],
    }),
    loadAccount: async () => stale,
    withAccountLock: async (_id, fn) =>
      fn({ ...stale, refreshTokenCiphertext: null }, {
        saveTokens: async () => {},
        dropAccount: async (_acct, reason) => {
          droppedReason = reason
        },
      }),
    saveTokens: async () => {},
    dropAccount: async () => {},
    touch: async () => {},
    now: () => new Date(),
  })
  assert.deepEqual(res, { kind: 'not_linked', reason: 'not_linked' })
  assert.equal(droppedReason, 'expired_without_refresh_token')
  assert.equal(MAX_CATALOG_TOOLS, 5_000)
})

test('gateway org-endpoint and device ingress reject JSON-RPC batch arrays with 400 and -32600', async () => {
  const { Hono } = await import('hono')
  const { handleOrgEndpoint } = await import('../src/mcp/org-endpoint.js')
  const { handleMcpIngress } = await import('../src/mcp/ingress.js')

  const testApp = new Hono()
  testApp.post('/org', (c) =>
    handleOrgEndpoint(
      c,
      { organizationId: 'org-1', memberId: 'm-1', deviceId: null, oauthClientId: 'c1', grantId: 'g1' },
      null,
    ),
  )
  testApp.post('/ingress', (c) => handleMcpIngress(c, 'github'))

  for (const path of ['/org', '/ingress']) {
    const res = await testApp.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]),
    })
    assert.equal(res.status, 400, `${path} must reject batch arrays with 400`)
    const body = (await res.json()) as { error: { code: number } }
    assert.equal(body.error.code, -32600, `${path} must return JSON-RPC -32600`)
  }
})

test('tunnel: replies to gateway RPCs never count toward the message limit; a slow call keeps the tunnel, silence with nothing pending ends it', async () => {
  const { EventEmitter } = await import('node:events')
  const fakeWs = () => {
    const sent: string[] = []
    const closed: [number, string][] = []
    const ws = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      terminated: false,
      close(code: number, reason: string) { closed.push([code, reason]); this.readyState = 3 },
      terminate() { this.terminated = true; this.readyState = 3 },
      ping() {},
      send(data: string) { sent.push(data) },
    })
    return { ws, sent, closed }
  }

  // Five RPC round-trips under a limit of 2: replies are bounded by what the gateway asked for.
  const busy = fakeWs()
  registerTunnel('dev-replies', busy.ws as never, { pingIntervalMs: 0, maxMessagesPerWindow: 2 })
  for (let i = 0; i < 5; i++) {
    const reply = forwardViaTunnel('dev-replies', 'srv', new TextEncoder().encode('{}'))
    const { id } = JSON.parse(busy.sent.at(-1)!) as { id: string }
    handleTunnelMessage('dev-replies', JSON.stringify({ type: 'rpc', id, body: `r${i}` }), Date.now(), busy.ws as never)
    assert.equal(new TextDecoder().decode(await reply), `r${i}`)
  }
  assert.equal(isTunnelConnected('dev-replies'), true)
  // Unsolicited frames (an unknown id, junk, pings) still count.
  handleTunnelMessage('dev-replies', JSON.stringify({ type: 'rpc', id: 'unknown', body: 'x' }), Date.now(), busy.ws as never)
  handleTunnelMessage('dev-replies', 'not json', Date.now(), busy.ws as never)
  handleTunnelMessage('dev-replies', '{"type":"ping"}', Date.now(), busy.ws as never)
  assert.equal(isTunnelConnected('dev-replies'), false)
  assert.deepEqual(busy.closed, [[1008, 'rate_limited']])

  // No pong while an RPC is pending (the device is inside a slow call): the tunnel stays.
  const slow = fakeWs()
  registerTunnel('dev-slow', slow.ws as never, { pingIntervalMs: 20 })
  const pending = forwardViaTunnel('dev-slow', 'srv', new TextEncoder().encode('{}')).catch((err: Error) => err.message)
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(isTunnelConnected('dev-slow'), true, 'a pending call keeps a silent tunnel open')
  unregisterTunnel('dev-slow', slow.ws as never)
  assert.equal(await pending, 'tunnel closed')
})

test('verifyOrgAccessToken: a signing-key outage throws KeysUnavailableError instead of failing the token', async () => {
  const expected = { issuer: 'https://api.example', audience: 'https://gw.example/org/acme/mcp' }
  const outage = async () => { throw new TypeError('fetch failed') }
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const wellFormed = `${b64({ alg: 'ES256', typ: 'at+jwt', kid: 'k1' })}.${b64({ sub: 'm1' })}.c2ln`
  await assert.rejects(verifyOrgAccessToken(wellFormed, outage as never, expected), KeysUnavailableError)
  const { errors } = await import('jose')
  const badKeySet = async () => { throw new errors.JWKSInvalid('JSON Web Key Set malformed') }
  await assert.rejects(verifyOrgAccessToken(wellFormed, badKeySet as never, expected), KeysUnavailableError)
  // A malformed token is still just invalid, whatever the key source.
  assert.equal(await verifyOrgAccessToken('not-a-jwt', outage as never, expected), null)
})

test('Org endpoint: a signing-key outage answers 503 with Retry-After and refunds the pre-auth cap', async () => {
  const { orgAuthDeps } = await import('../src/middleware/org.js')
  const saved = { ...orgAuthDeps }
  const prevHard = process.env.GATEWAY_UNAUTH_HARD_IP_RPM
  orgAuthDeps.loadOrgId = async (slug) => (slug === 'acme' ? 'org-a' : null)
  orgAuthDeps.verifyAccessToken = async () => { throw new KeysUnavailableError(new TypeError('fetch failed')) }
  gatewayRateLimits.unauthIp.reset()
  gatewayRateLimits.unauthHardIp.reset()
  gatewayRateLimits.orgPreAuthIp.reset()
  failedTokenCache.reset()
  process.env.GATEWAY_UNAUTH_HARD_IP_RPM = '1'
  try {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const token = `${b64({ alg: 'ES256', typ: 'at+jwt', kid: 'k1' })}.${b64({ sub: 'm1', exp: Math.floor(Date.now() / 1000) + 300 })}.c2ln`
    for (let i = 0; i < 3; i++) {
      const res = await org.request('/org/acme/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.90', authorization: `Bearer ${token}` },
        body: '{}',
      })
      assert.equal(res.status, 503, 'a key outage is not a bad token: never 401, and never fills the cap to 429')
      assert.equal(res.headers.get('retry-after'), '5')
    }
  } finally {
    Object.assign(orgAuthDeps, saved)
    if (prevHard === undefined) delete process.env.GATEWAY_UNAUTH_HARD_IP_RPM
    else process.env.GATEWAY_UNAUTH_HARD_IP_RPM = prevHard
    gatewayRateLimits.unauthHardIp.reset()
    failedTokenCache.reset()
  }
})
