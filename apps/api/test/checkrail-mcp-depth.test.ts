import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { after, before, describe, it } from 'node:test'

process.env.NODE_ENV ??= 'test'
process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret-000000000000000000000000'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-0000000000000000'
process.env.AI_PROVIDER = 'stub'

const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
const { createMcpHandler } = await import('@modelcontextprotocol/server')
const { prisma } = await import('../src/db.js')
const { env } = await import('../src/env.js')
const { resetAiRateLimitBucketsForTests, resetTypeSafeStub, setForceStubProvider, setTypeSafeStub } =
  await import('../src/lib/ai/index.js')
const { searchCatalog } = await import('../src/catalog/search.js')
const { createCheckRailMcpFactory } = await import('../src/mcp/server.js')
const { checkrailMcp } = await import('../src/routes/checkrail-mcp.js')
const { API_KEY_CLIENT_ID, generateMemberApiKey } = await import('@checkrail-ai/mcp-governance/api-key')
const { issueMcpAccessToken } = await import('../src/lib/mcp-oauth.js')
const { setMcpSigningKeyForTests } = await import('../src/lib/mcp-signing.js')

const suffix = Date.now()
const orgId = `mcp-depth-org-${suffix}`
const editorMemberId = `mcp-depth-editor-${suffix}`
const reviewerMemberId = `mcp-depth-reviewer-${suffix}`
let reviewRequestId = ''
let prBundleId = ''
let dbAvailable = true

describe('CheckRail MCP Server depth (requires Postgres)', () => {
  before(async () => {
    try {
      await prisma.$queryRaw`SELECT 1`
    } catch {
      dbAvailable = false
      return
    }
    setForceStubProvider(true)
    await prisma.organization.create({
      data: { id: orgId, name: 'MCP Depth Org', slug: `mcp-depth-${suffix}`, createdAt: new Date() },
    })
    await prisma.organizationCommercial.create({
      data: { organizationId: orgId, status: 'active', deploymentMode: 'cloud', planTier: 'trial', seatLimit: 10 },
    })
    await prisma.organizationSettings.create({ data: { organizationId: orgId, aiEnabled: false } })
    for (const [memberId, role] of [
      [editorMemberId, 'member'],
      [reviewerMemberId, 'member'],
    ] as const) {
      await prisma.user.create({
        data: {
          id: `${memberId}-u`,
          name: memberId,
          email: `${memberId}@example.com`,
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      })
      await prisma.member.create({
        data: { id: memberId, organizationId: orgId, userId: `${memberId}-u`, role, createdAt: new Date() },
      })
    }

    const pr = await prisma.bundle.create({
      data: {
        organizationId: orgId,
        slug: 'pr-review',
        displayName: 'PR review',
        description: 'GitHub and code review tooling',
        createdByMemberId: editorMemberId,
      },
    })
    prBundleId = pr.id
    await prisma.bundle.create({
      data: {
        organizationId: orgId,
        slug: 'design',
        displayName: 'Design',
        description: 'Figma for designers',
        createdByMemberId: editorMemberId,
      },
    })
    await prisma.skillPack.create({
      data: { organizationId: orgId, slug: 'triage', displayName: 'Issue triage', description: 'Label GitHub issues' },
    })
    const version = await prisma.bundleVersion.create({
      data: {
        organizationId: orgId,
        bundleId: pr.id,
        version: 1,
        status: 'pending_security',
        createdByMemberId: editorMemberId,
        manifest: {
          apiVersion: 'checkrail/v1',
          kind: 'Bundle',
          metadata: { name: 'pr-review' },
          spec: {
            clientTargets: ['cursor'],
            mcpServers: [{ id: 'docs', transport: 'http', url: 'https://docs.example.com/mcp', proxy: false }],
          },
        },
      },
    })
    reviewRequestId = (
      await prisma.reviewRequest.create({
        data: { organizationId: orgId, artifactType: 'bundle', bundleVersionId: version.id, submittedByMemberId: editorMemberId },
      })
    ).id
  })

  after(async () => {
    if (!dbAvailable) return
    setForceStubProvider(false)
    setMcpSigningKeyForTests(null)
    await prisma.toolPolicyRule.deleteMany({ where: { organizationId: orgId } })
    await prisma.agentClientAllowlistEntry.deleteMany({ where: { organizationId: orgId } })
    await prisma.memberApiKey.deleteMany({ where: { organizationId: orgId } })
    await prisma.mcpClientGrant.deleteMany({ where: { organizationId: orgId } })
    await prisma.mcpOAuthClient.deleteMany({ where: { clientId: `mcp_depth_client_${suffix}` } })
    await prisma.productRoleAssignment.deleteMany({ where: { memberId: { in: [editorMemberId, reviewerMemberId] } } })
    await prisma.invocationEvent.deleteMany({ where: { organizationId: orgId } })
    await prisma.aiUsageEvent.deleteMany({ where: { organizationId: orgId } })
    await prisma.reviewRequest.deleteMany({ where: { organizationId: orgId } })
    await prisma.skillPack.deleteMany({ where: { organizationId: orgId } })
    await prisma.bundle.deleteMany({ where: { organizationId: orgId } })
    await prisma.member.deleteMany({ where: { organizationId: orgId } })
    await prisma.user.deleteMany({ where: { id: { in: [`${editorMemberId}-u`, `${reviewerMemberId}-u`] } } })
    await prisma.organizationSettings.deleteMany({ where: { organizationId: orgId } })
    await prisma.organizationCommercial.deleteMany({ where: { organizationId: orgId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('search_catalog falls back to an ILIKE keyword match when AI is disabled', async (t) => {
    if (!dbAvailable) return t.skip('Postgres unavailable')
    const result = await searchCatalog(orgId, editorMemberId, 'github review')
    assert.equal(result.ranking, 'keyword')
    assert.equal(result.degradedReason, 'ai_disabled')
    // pr-review matches both words (one in its name); triage matches only "github"; design matches nothing.
    assert.deepEqual(
      result.results.map((r) => r.slug),
      ['pr-review', 'triage'],
    )
    assert.equal((await searchCatalog(orgId, editorMemberId, 'kubernetes')).results.length, 0)
  })

  it('search_catalog reranks a keyword shortlist with TypeSafe and drops entries below the relevance cut-off', async (t) => {
    if (!dbAvailable) return t.skip('Postgres unavailable')
    await prisma.organizationSettings.update({
      where: { organizationId: orgId },
      data: { aiEnabled: true, aiCredentialSource: 'vendor' },
    })
    resetAiRateLimitBucketsForTests()
    let seenState: unknown
    // Relevance by entry: triage outranks pr-review although keyword order is the reverse.
    const relevance: Record<string, number> = { triage: 0.95, 'pr-review': 0.7, design: 0.1 }
    setTypeSafeStub((state, questions) => {
      seenState = state
      return Object.fromEntries(
        Object.entries(questions).map(([id, q]) => [id, relevance[(q.instructions as { entry: { slug: string } }).entry.slug]!]),
      )
    })
    try {
      const result = await searchCatalog(orgId, editorMemberId, 'help me review pull requests')
      assert.equal(result.ranking, 'ai')
      assert.deepEqual(
        result.results.map((r) => r.slug),
        ['triage', 'pr-review'],
      )
      assert.equal((seenState as { query: string }).query, 'help me review pull requests')
      const usage = await prisma.aiUsageEvent.findFirst({
        where: { organizationId: orgId, feature: 'catalog_search' },
        orderBy: { createdAt: 'desc' },
      })
      assert.equal(usage?.provider, 'typesafe')
      assert.equal(usage?.status, 'ok')
    } finally {
      resetTypeSafeStub()
      await prisma.organizationSettings.update({ where: { organizationId: orgId }, data: { aiEnabled: false } })
    }
  })

  it('search_catalog falls back to keywords without calling TypeSafe when TYPESAFE_API_KEY is unset', async (t) => {
    if (!dbAvailable) return t.skip('Postgres unavailable')
    await prisma.organizationSettings.update({ where: { organizationId: orgId }, data: { aiEnabled: true } })
    const typesafeApiKey = env.typesafeApiKey
    env.typesafeApiKey = undefined
    resetAiRateLimitBucketsForTests()
    const provider = process.env.AI_PROVIDER
    delete process.env.AI_PROVIDER
    setForceStubProvider(false)
    const realFetch = globalThis.fetch
    globalThis.fetch = () => assert.fail('TypeSafe must not be called without a key')
    try {
      const result = await searchCatalog(orgId, editorMemberId, 'github review')
      assert.equal(result.ranking, 'keyword')
      assert.equal(result.degradedReason, 'ai_disabled')
    } finally {
      globalThis.fetch = realFetch
      env.typesafeApiKey = typesafeApiKey
      process.env.AI_PROVIDER = provider
      setForceStubProvider(true)
      await prisma.organizationSettings.update({ where: { organizationId: orgId }, data: { aiEnabled: false } })
    }
  })

  it('a reviewer triages from their Agent Client, but the decision stays in the browser', async (t) => {
    if (!dbAvailable) return t.skip('Postgres unavailable')
    const principal = {
      organizationId: orgId,
      memberId: reviewerMemberId,
      productRoles: ['security'],
      scopes: ['checkrail:read', 'checkrail:author'],
      clientId: 'mcp_depth_test',
      grantId: `grant-${suffix}`,
    }
    const token = `secret-bearer-${suffix}`
    const handler = createMcpHandler(createCheckRailMcpFactory(), { legacy: 'stateless', responseMode: 'json' })
    const fetch = async (input: string | URL | Request, init?: RequestInit) =>
      handler.fetch(new Request(input, init), {
        authInfo: { token, clientId: principal.clientId, scopes: principal.scopes, extra: { principal } },
      })
    const client = new Client({ name: 'test', version: '0.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
    await client.connect(new StreamableHTTPClientTransport(new URL('http://api.test/v1/mcp'), { fetch }))

    // No tool the reviewer can see changes anything.
    const { tools } = await client.listTools()
    assert.ok(tools.length > 0)
    assert.ok(tools.every((tool) => tool.annotations?.readOnlyHint === true), JSON.stringify(tools.map((x) => x.name)))

    const queue = await client.callTool({ name: 'list_review_requests', arguments: {} })
    const rows = (queue.structuredContent as { reviewRequests: { id: string; severity: string | null }[] }).reviewRequests
    const row = rows.find((r) => r.id === reviewRequestId)
    assert.equal(row?.severity, 'high', 'proxy: false is flagged high, and the chip is filled on first load')

    const brief = await client.callTool({ name: 'get_review_risk_report', arguments: { reviewRequestId } })
    const structured = brief.structuredContent as {
      riskReport: { severity: string; findings: { code: string }[] }
      reviewUrl: string
    }
    assert.equal(structured.riskReport.severity, 'high')
    assert.ok(!('aiSummary' in structured), 'the review summary was removed (ADR-0030)')

    // The deep link contains no credential: just the admin origin, the request id, and from=mcp.
    const url = new URL(structured.reviewUrl)
    assert.equal(`${url.origin}${url.pathname}`, `${env.adminOrigin}/review/${reviewRequestId}`)
    assert.deepEqual([...url.searchParams.keys()], ['from'])
    assert.equal(url.searchParams.get('from'), 'mcp')
    assert.equal(url.username + url.password + url.hash, '')
    for (const secret of [token, principal.grantId, principal.clientId]) {
      assert.ok(!structured.reviewUrl.includes(secret), secret)
    }

    // Other orgs' requests are invisible.
    const foreign = await client.callTool({ name: 'get_review_risk_report', arguments: { reviewRequestId: 'nope' } })
    assert.equal(foreign.isError, true)

    // Triage changed nothing: approval only happens in the admin UI.
    const after = await prisma.reviewRequest.findUniqueOrThrow({ where: { id: reviewRequestId } })
    assert.equal(after.status, 'pending')
    assert.equal(after.decidedByMemberId, null)
    await client.close()
  })

  it('submit tools refuse a missing artifact before asking the user to confirm', async (t) => {
    if (!dbAvailable) return t.skip('Postgres unavailable')
    const principal = {
      organizationId: orgId,
      memberId: editorMemberId,
      productRoles: ['editor'],
      scopes: ['checkrail:read', 'checkrail:author'],
      clientId: 'mcp_depth_test',
      grantId: `grant-editor-${suffix}`,
    }
    const handler = createMcpHandler(createCheckRailMcpFactory(), { legacy: 'stateless', responseMode: 'json' })
    const fetch = async (input: string | URL | Request, init?: RequestInit) =>
      handler.fetch(new Request(input, init), {
        authInfo: { token: 't', clientId: principal.clientId, scopes: principal.scopes, extra: { principal } },
      })
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL('http://api.test/v1/mcp'), { fetch }))
    for (const [name, args] of [
      ['submit_connector_for_review', { connector: 'nope' }],
      ['submit_for_review', { bundleVersionId: 'nope' }],
      ['submit_for_review', { skillPackVersionId: 'nope' }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args })
      assert.equal(result.isError, true, name)
      assert.equal((result.structuredContent as { error: string }).error, 'not_found', name)
    }
    await client.close()
  })

  it('POST /v1/mcp enforces ToolPolicyRules for both Org OAuth tokens and Member API keys', async (t) => {
    if (!dbAvailable) return t.skip('Postgres unavailable')
    await prisma.organizationSettings.update({
      where: { organizationId: orgId },
      data: { memberApiKeysEnabled: true },
    })
    await prisma.productRoleAssignment.create({
      data: { organizationId: orgId, memberId: editorMemberId, role: 'editor' },
    })
    const clientId = `mcp_depth_client_${suffix}`
    await prisma.mcpOAuthClient.create({
      data: { clientId, clientName: 'Depth Test Client', redirectUris: ['https://claude.ai/api/mcp/auth_callback'] },
    })
    const gatewayResource = `${env.gatewayUrl}/org/mcp-depth-${suffix}/mcp`
    const grant = await prisma.mcpClientGrant.create({
      data: {
        organizationId: orgId,
        memberId: editorMemberId,
        oauthClientId: clientId,
        kind: 'gateway',
        resource: gatewayResource,
        scope: 'mcp',
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        expiresAt: new Date(Date.now() + 3600_000),
      },
    })
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    setMcpSigningKeyForTests(privateKey)
    const oauthToken = await issueMcpAccessToken(
      { issuer: env.mcpOauthIssuer, privateKey, kid: env.mcpOauthKid, ttlSeconds: 300 },
      {
        subject: editorMemberId,
        organizationId: orgId,
        deviceId: null,
        clientTarget: null,
        clientId,
        grantId: grant.id,
        resource: gatewayResource,
        scope: 'mcp',
      },
    )
    const apiKey = generateMemberApiKey()
    await prisma.memberApiKey.create({
      data: {
        organizationId: orgId,
        memberId: editorMemberId,
        name: 'Depth test key',
        prefix: apiKey.prefix,
        keyHash: apiKey.keyHash,
      },
    })

    // Add rules:
    // 1. Deny create_bundle_draft for all_members on checkrail
    // 2. Deny list_bundles specifically for API_KEY_CLIENT_ID (even with status: pending!)
    const apiKeyEntry = await prisma.agentClientAllowlistEntry.create({
      data: { organizationId: orgId, kind: 'client_id', value: API_KEY_CLIENT_ID, status: 'pending' },
    })
    await prisma.toolPolicyRule.createMany({
      data: [
        {
          organizationId: orgId,
          mcpServerId: 'checkrail',
          selectorKind: 'name',
          toolName: 'create_bundle_draft',
          subjectKind: 'all_members',
          subjectId: '',
          effect: 'deny',
        },
        {
          organizationId: orgId,
          mcpServerId: 'checkrail',
          selectorKind: 'name',
          toolName: 'list_bundles',
          subjectKind: 'agent_client',
          subjectId: apiKeyEntry.id,
          effect: 'deny',
        },
      ],
    })

    const postMcp = async (token: string, body: unknown) => {
      const res = await checkrailMcp.request('/v1/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
        },
        body: JSON.stringify(body),
      })
      assert.equal(res.status, 200)
      const text = await res.text()
      const data = text.split('\n').find((line) => line.startsWith('data: '))
      return JSON.parse(data ? data.slice(6) : text) as { result: Record<string, unknown> }
    }

    // 1. Org OAuth token: create_bundle_draft is hidden & refused; list_bundles is allowed.
    const oauthList = await postMcp(oauthToken, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const oauthNames = (oauthList.result.tools as { name: string }[]).map((x) => x.name)
    assert.equal(oauthNames.includes('create_bundle_draft'), false)
    assert.equal(oauthNames.includes('list_bundles'), true)
    const oauthCallDenied = await postMcp(oauthToken, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'create_bundle_draft', arguments: { manifest: 'x' } },
    })
    assert.equal(oauthCallDenied.result.isError, true)
    assert.deepEqual(oauthCallDenied.result.content, [{ type: 'text', text: "Blocked by your organization's tool policy" }])

    // 2. Member API key: both create_bundle_draft and list_bundles (pending agent_client rule) are hidden & refused.
    const keyList = await postMcp(apiKey.key, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} })
    const keyNames = (keyList.result.tools as { name: string }[]).map((x) => x.name)
    assert.equal(keyNames.includes('create_bundle_draft'), false)
    assert.equal(keyNames.includes('list_bundles'), false)
    assert.equal(keyNames.includes('validate_manifest'), true)
    const keyCallDenied = await postMcp(apiKey.key, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'list_bundles', arguments: {} },
    })
    assert.equal(keyCallDenied.result.isError, true)
    assert.deepEqual(keyCallDenied.result.content, [{ type: 'text', text: "Blocked by your organization's tool policy" }])
  })
})
