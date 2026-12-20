import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5433/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
const { createMcpHandler } = await import('@modelcontextprotocol/server')
const { TOOLS, visibleTools, createCheckRailMcpFactory, mintConfirmToken, checkrailAccessSummary, verifyConfirmToken } = await import(
  '../src/mcp/server.js'
)
const { createSkillPackVersionFromFiles, AuthoringError } = await import('../src/catalog/authoring.js')
const { orgEndpointAudience } = await import('../src/routes/checkrail-mcp.js')
const { UnsecuredJWT } = await import('jose')
const { env } = await import('../src/env.js')

const READ = 'checkrail:read'
const AUTHOR = 'checkrail:author'

// ADR-0014: no approve / reject / publish / assign / archive or member/SSO/SCIM/billing/operator tool, ever.
// The 2026-10-21 amendment adds: enabling or disabling a connector, its access grants, and tool policy.
const FORBIDDEN_TOKENS = new Set([
  'approve', 'reject', 'publish', 'unpublish', 'assign', 'unassign', 'archive', 'unarchive',
  'delete', 'revoke', 'invite', 'member', 'members', 'role', 'roles', 'sso', 'scim', 'billing', 'operator',
  'enable', 'disable', 'grant', 'access', 'policy', 'rule', 'rules',
])

describe('CheckRail MCP Server write boundary', () => {
  it('registers no forbidden tool', () => {
    for (const tool of TOOLS) {
      const hit = tool.name.split('_').find((token) => FORBIDDEN_TOKENS.has(token))
      assert.equal(hit, undefined, `${tool.name} crosses the ADR-0014 write boundary`)
    }
  })

  it('writes stop at draft + submit: the only checkrail:author tools', () => {
    assert.deepEqual(
      TOOLS.filter((t) => t.scope === AUTHOR).map((t) => t.name).sort(),
      [
        'create_bundle_draft',
        'create_connector_draft',
        'create_skill_pack_version',
        'submit_connector_for_review',
        'submit_for_review',
        'update_bundle_draft',
      ],
    )
    for (const tool of TOOLS) assert.ok(tool.outputSchema, tool.name)
  })
})

describe('CheckRail MCP Server role and scope filtering', () => {
  const names = (roles: string[], scopes = [READ, AUTHOR]) =>
    visibleTools({ productRoles: roles as never, scopes }).map((t) => t.name).sort()

  it('an editor never sees security- or admin-gated tools', () => {
    assert.deepEqual(names(['editor']), [
      'create_bundle_draft',
      'create_connector_draft',
      'create_skill_pack_version',
      'get_bundle_version',
      'get_skill_pack_version',
      'list_bundles',
      'list_skill_packs',
      'search_catalog',
      'search_mcp_registry',
      'submit_connector_for_review',
      'submit_for_review',
      'update_bundle_draft',
      'validate_manifest',
    ])
  })

  it('an editor with only checkrail:read sees no write tool', () => {
    assert.ok(names(['editor'], [READ]).every((n) => TOOLS.find((t) => t.name === n)!.scope === READ))
  })

  it('security sees only what the review side reads, and can never write', () => {
    assert.deepEqual(names(['security']), [
      'get_bundle_version',
      'get_review_risk_report',
      'get_skill_pack_version',
      'list_review_requests',
    ])
  })

  it('the CheckRail row (consent, My access) never promises a security reviewer a write (ADR-0023)', () => {
    assert.match(checkrailAccessSummary(['admin'])!, /draft/)
    assert.match(checkrailAccessSummary(['editor'])!, /draft/)
    assert.doesNotMatch(checkrailAccessSummary(['security'])!, /draft/)
    assert.equal(checkrailAccessSummary([]), null)
  })

  it('admin sees every tool; a member with no product role sees none', () => {
    assert.deepEqual(names(['admin']), TOOLS.map((t) => t.name).sort())
    assert.deepEqual(names([]), [])
  })

  it('scopes gate independently: author-only sees just the write tools, neither sees nothing', () => {
    assert.deepEqual(
      names(['admin'], [AUTHOR]),
      TOOLS.filter((t) => t.scope === AUTHOR).map((t) => t.name).sort(),
    )
    assert.deepEqual(names(['admin'], []), [])
  })
})

describe('CheckRail MCP Server over both protocol eras', () => {
  const principal = {
    organizationId: 'org-1',
    memberId: 'member-1',
    productRoles: ['editor'],
    scopes: [READ, AUTHOR],
    clientId: 'mcp_test',
    grantId: 'grant-1',
  }
  const handler = createMcpHandler(createCheckRailMcpFactory(), { legacy: 'stateless', responseMode: 'json' })
  // Stands in for routes/checkrail-mcp.ts: the route authenticates, then hands the principal through.
  const fetch = async (input: string | URL | Request, init?: RequestInit) =>
    handler.fetch(new Request(input, init), {
      authInfo: { token: 't', clientId: principal.clientId, scopes: principal.scopes, extra: { principal } },
    })

  async function connect(mode: 'legacy' | { pin: string }) {
    const client = new Client(
      { name: 'test', version: '0.0.0' },
      { versionNegotiation: { mode } },
    )
    await client.connect(new StreamableHTTPClientTransport(new URL('http://api.test/v1/mcp'), { fetch }))
    return client
  }

  for (const mode of ['legacy', { pin: '2026-07-28' }] as const) {
    const label = mode === 'legacy' ? 'legacy (2025-11-25)' : 'modern (2026-07-28)'

    it(`${label}: lists exactly the tools the member's role allows`, async () => {
      const client = await connect(mode)
      const { tools } = await client.listTools()
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        visibleTools(principal as never).map((t) => t.name).sort(),
      )
      for (const tool of tools) {
        const isWrite = TOOLS.find((t) => t.name === tool.name)!.scope === AUTHOR
        assert.equal(tool.annotations?.readOnlyHint, !isWrite, tool.name)
        assert.equal(tool.annotations?.destructiveHint, false, tool.name)
        assert.equal(tool.outputSchema?.type, 'object', tool.name)
        // A closed schema makes clients reject the whole result when a handler adds a field.
        assert.notEqual(tool.outputSchema?.additionalProperties, false, tool.name)
      }
      await client.close()
    })

    it(`${label}: validate_manifest returns typed issues as structuredContent`, async () => {
      const client = await connect(mode)
      const result = await client.callTool({
        name: 'validate_manifest',
        arguments: { manifest: 'apiVersion: checkrail/v1\nkind: Bundle\nmetadata: { name: x }\nspec: {}\n' },
      })
      const structured = result.structuredContent as { valid: boolean; issues: { path: string }[] }
      assert.equal(structured.valid, false)
      assert.ok(structured.issues.length > 0)
      await client.close()
    })

    it(`${label}: serves the authoring guide and client-target resources`, async () => {
      const client = await connect(mode)
      const guide = await client.readResource({ uri: 'checkrail://guide/authoring' })
      assert.match(String((guide.contents[0] as { text: string }).text), /KEYCHAIN/)
      const targets = await client.readResource({ uri: 'checkrail://schema/client-targets' })
      const doc = JSON.parse(String((targets.contents[0] as { text: string }).text))
      assert.equal(doc.macos.cursor.mcpConfigFile, '~/.cursor/mcp.json')
      await client.close()
    })
  }
})

describe('Org endpoint tokens on /v1/mcp (ADR-0023)', () => {
  const token = (aud: string) => new UnsecuredJWT({}).setAudience(aud).encode()
  const gw = env.gatewayUrl!

  it("accepts only an org's aggregated endpoint and its checkrail route as audience", () => {
    for (const aud of [`${gw}/org/acme/mcp`, `${gw}/org/acme/mcp/checkrail`]) {
      assert.equal(orgEndpointAudience(token(aud)), aud)
    }
    for (const aud of [
      `${gw}/org/acme/mcp/github`,
      `${env.betterAuthUrl}/v1/mcp`,
      'https://evil.example/org/acme/mcp',
      'http://127.0.0.1:37621/mcp/device-1/cursor/github',
    ]) {
      assert.equal(orgEndpointAudience(token(aud)), null, aud)
    }
    assert.equal(orgEndpointAudience('not-a-jwt'), null)
  })
})

describe('write confirmation', () => {
  const payload = { manifest: 'apiVersion: checkrail/v1' }

  it('a confirmToken is bound to grant, tool and exact payload, and expires', () => {
    const token = mintConfirmToken('grant-1', 'create_bundle_draft', payload)
    assert.equal(verifyConfirmToken(token, 'grant-1', 'create_bundle_draft', payload), true)
    assert.equal(verifyConfirmToken(token, 'grant-2', 'create_bundle_draft', payload), false)
    assert.equal(verifyConfirmToken(token, 'grant-1', 'submit_for_review', payload), false)
    assert.equal(verifyConfirmToken(token, 'grant-1', 'create_bundle_draft', { manifest: 'changed' }), false)
    assert.equal(verifyConfirmToken(token, 'grant-1', 'create_bundle_draft', payload, Date.now() + 6 * 60_000), false)
    assert.equal(verifyConfirmToken(undefined, 'grant-1', 'create_bundle_draft', payload), false)
    assert.equal(verifyConfirmToken('123.forged', 'grant-1', 'create_bundle_draft', payload), false)
  })

  const principal = {
    organizationId: 'org-1',
    memberId: 'member-1',
    productRoles: ['editor'],
    scopes: [READ, AUTHOR],
    clientId: 'mcp_test',
    grantId: 'grant-1',
  }
  const handler = createMcpHandler(createCheckRailMcpFactory(), { legacy: 'stateless', responseMode: 'json' })
  const fetch = async (input: string | URL | Request, init?: RequestInit) =>
    handler.fetch(new Request(input, init), {
      authInfo: { token: 't', clientId: principal.clientId, scopes: principal.scopes, extra: { principal } },
    })
  const manifest = 'apiVersion: checkrail/v1\nkind: Bundle\nmetadata: { name: demo }\nspec: { clientTargets: [cursor] }\n'

  it('legacy clients get confirmation_required with a token before anything is created', async () => {
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL('http://api.test/v1/mcp'), { fetch }))
    const result = await client.callTool({ name: 'create_bundle_draft', arguments: { manifest } })
    const structured = result.structuredContent as { status: string; confirmToken: string; message: string }
    assert.equal(structured.status, 'confirmation_required')
    assert.match(structured.message, /bundle "demo"/)
    assert.equal(verifyConfirmToken(structured.confirmToken, 'grant-1', 'create_bundle_draft', { manifest }), true)
    // Text-only clients (claude.ai through call_tool) must see the token too.
    assert.ok((result.content as { text: string }[])[0]!.text.includes(structured.confirmToken))
    await client.close()
  })

  it('refuses an invalid manifest before asking the user to confirm', async () => {
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL('http://api.test/v1/mcp'), { fetch }))
    const invalid = 'apiVersion: checkrail/v1\nkind: Bundle\nmetadata: { name: demo }\nspec: {}\n'
    const result = await client.callTool({ name: 'create_bundle_draft', arguments: { manifest: invalid } })
    assert.equal(result.isError, true)
    assert.equal((result.structuredContent as { error: string }).error, 'invalid_manifest')
    await client.close()
  })

  it('refuses an unsubmittable request before asking the user to confirm', async () => {
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL('http://api.test/v1/mcp'), { fetch }))
    const result = await client.callTool({ name: 'submit_for_review', arguments: {} })
    assert.equal(result.isError, true)
    assert.equal((result.structuredContent as { error: string }).error, 'invalid_request')
    await client.close()
  })

  it('modern clients get an MRTR elicitation; declining creates nothing', async () => {
    let asked = ''
    const client = new Client(
      { name: 'test', version: '0.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } }, capabilities: { elicitation: { form: {} } } },
    )
    client.setRequestHandler('elicitation/create', async (request: { params: { message: string } }) => {
      asked = request.params.message
      return { action: 'decline' }
    })
    await client.connect(new StreamableHTTPClientTransport(new URL('http://api.test/v1/mcp'), { fetch }))
    const result = await client.callTool({ name: 'create_bundle_draft', arguments: { manifest } })
    assert.match(asked, /bundle "demo"/)
    assert.equal((result.structuredContent as { status: string }).status, 'cancelled')
    await client.close()
  })
})

describe('SkillPack file guard', () => {
  const actor = { organizationId: 'org-1', memberId: 'member-1' }
  const create = (files: { path: string; content: string }[]) =>
    createSkillPackVersionFromFiles(actor, { slug: 'demo', files, source: 'imported' })

  it('refuses files holding credentials and names the file, not the value', async () => {
    const token = 'ghp_' + 'a'.repeat(36)
    await assert.rejects(
      create([
        { path: 'SKILL.md', content: '# Demo' },
        { path: 'scripts/setup.sh', content: `export GITHUB_TOKEN=${token}` },
      ]),
      (e: InstanceType<typeof AuthoringError>) =>
        e.code === 'secret_detected' && e.message.includes('scripts/setup.sh') && !e.message.includes(token),
    )
  })

  it('refuses path traversal and absolute paths', async () => {
    for (const path of ['../evil.md', '/etc/passwd', 'a/../../b', 'C:/x']) {
      await assert.rejects(create([{ path, content: 'x' }]), (e: InstanceType<typeof AuthoringError>) => e.code === 'invalid_request', path)
    }
  })
})

describe('CheckRail MCP Server prompts and resources follow the tools', () => {
  const handlerFor = (productRoles: string[], scopes = [READ, AUTHOR]) => {
    const principal = { organizationId: 'org-1', memberId: 'member-1', productRoles, scopes, clientId: 'mcp_test', grantId: 'grant-1' }
    const handler = createMcpHandler(createCheckRailMcpFactory(), { legacy: 'stateless', responseMode: 'json' })
    return async (input: string | URL | Request, init?: RequestInit) =>
      handler.fetch(new Request(input, init), {
        authInfo: { token: 't', clientId: principal.clientId, scopes, extra: { principal } },
      })
  }
  async function surface(productRoles: string[], scopes?: string[]) {
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://api.test/v1/mcp'), { fetch: handlerFor(productRoles, scopes) }),
    )
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name).sort()
    const resources = (await client.listResources()).resources.map((r) => r.uri).sort()
    return { client, prompts, resources }
  }

  it('security gets review-brief only; an editor gets the authoring prompts; admin gets all', async () => {
    const security = await surface(['security'])
    assert.deepEqual(security.prompts, ['review-brief'])
    assert.ok(!security.resources.includes('checkrail://catalog/bundles'))
    await security.client.close()

    const editor = await surface(['editor'])
    assert.deepEqual(editor.prompts, ['draft-bundle', 'draft-skill-pack', 'import-my-setup'])
    assert.ok(editor.resources.includes('checkrail://catalog/bundles'))
    assert.ok(editor.resources.includes('checkrail://catalog/skill-packs'))
    await editor.client.close()

    const admin = await surface(['admin'])
    assert.deepEqual(admin.prompts, [
      'draft-bundle', 'draft-skill-pack', 'explain-drift', 'import-my-setup', 'promote-observed-mcp', 'review-brief',
    ])
    await admin.client.close()

    // Read-only admin: explain-drift stays, nothing that would draft.
    const readOnly = await surface(['admin'], [READ])
    assert.deepEqual(readOnly.prompts, ['explain-drift', 'review-brief'])
    await readOnly.client.close()
  })

  it('review-brief puts the risk report first and the deep link last', async () => {
    const { client } = await surface(['security'])
    const result = await client.getPrompt({ name: 'review-brief', arguments: { reviewRequestId: 'rr-1' } })
    const text = (result.messages[0]!.content as { text: string }).text
    const report = text.indexOf('get_review_risk_report')
    const advisory = text.indexOf('Advisory')
    const link = text.indexOf('review link')
    assert.ok(report >= 0 && report < advisory && advisory < link, text)
    assert.match(text, /rr-1/)
    await client.close()
  })

  it('every example manifest is listed, readable, and schema-valid', async () => {
    const { validateBundle } = await import('@checkrail-ai/manifest-schema')
    const { BUNDLE_EXAMPLES } = await import('../src/mcp/examples.js')
    const { client } = await surface(['editor'])
    const { resources } = await client.listResources()
    for (const name of Object.keys(BUNDLE_EXAMPLES)) {
      const uri = `checkrail://examples/bundle/${name}`
      assert.ok(resources.some((r) => r.uri === uri), uri)
      const read = await client.readResource({ uri })
      const text = (read.contents[0] as { text: string }).text
      const { valid, issues } = await validateBundle(text)
      assert.ok(valid, `${name}: ${JSON.stringify(issues)}`)
    }
    await assert.rejects(client.readResource({ uri: 'checkrail://examples/bundle/nope' }))
    await client.close()
  })
})

const { normalizeRegistryServer, searchMcpRegistry } = await import('../src/catalog/mcp-registry.js')

describe('MCP Registry proxy', () => {

  it('keeps names and flags, drops templated header values', () => {
    const entry = normalizeRegistryServer({
      name: 'io.github.acme/tools',
      packages: [
        {
          registryType: 'npm',
          identifier: '@acme/mcp',
          transport: { type: 'stdio' },
          environmentVariables: [{ name: 'ACME_TOKEN', isSecret: true, isRequired: true }],
        },
      ],
      remotes: [{ type: 'streamable-http', url: 'https://mcp.acme.dev', headers: [{ name: 'Authorization' }] }],
    })!
    assert.deepEqual(entry.packages[0]!.environmentVariables, [{ name: 'ACME_TOKEN', isSecret: true, isRequired: true }])
    assert.deepEqual(entry.remotes[0], { type: 'streamable-http', url: 'https://mcp.acme.dev', headerNames: ['Authorization'] })
    assert.ok(!JSON.stringify(entry).includes('Bearer'))
    assert.equal(normalizeRegistryServer({}), null)
  })

  it('asks for the latest version of each server and fails loudly on a registry error', async () => {
    let asked: URL | undefined
    const ok = (async (url: URL) => {
      asked = url
      return Response.json({ servers: [{ server: { name: 'io.github.acme/tools' } }] })
    }) as unknown as typeof fetch
    const servers = await searchMcpRegistry('acme-unique-query', 5, ok)
    assert.equal(servers[0]!.name, 'io.github.acme/tools')
    assert.equal(asked!.searchParams.get('search'), 'acme-unique-query')
    assert.equal(asked!.searchParams.get('version'), 'latest')
    const down = (async () => new Response('nope', { status: 502 })) as unknown as typeof fetch
    await assert.rejects(searchMcpRegistry('other-query', 5, down), /502/)
  })
})

describe('CheckRail MCP Server ADR-0021 tool policy enforcement', () => {
  it('hides denied tools from tools/list, resources and prompts, and refuses direct tools/call with denied event', async () => {
    const events: { toolName: string; status: string; errorClass?: string }[] = []
    const rules = [
      {
        mcpServerId: 'checkrail',
        selectorKind: 'any' as const,
        toolName: null,
        subjectKind: 'all_members' as const,
        subjectId: '',
        effect: 'deny' as const,
      },
      {
        mcpServerId: 'checkrail',
        selectorKind: 'readOnly' as const,
        toolName: null,
        subjectKind: 'all_members' as const,
        subjectId: '',
        effect: 'allow' as const,
      },
      {
        mcpServerId: 'checkrail',
        selectorKind: 'name' as const,
        toolName: 'list_bundles',
        subjectKind: 'agent_client' as const,
        subjectId: 'entry-api-key',
        effect: 'deny' as const,
      },
    ]
    const principal = {
      organizationId: 'org-1',
      memberId: 'member-1',
      productRoles: ['editor' as const],
      scopes: [READ, AUTHOR],
      clientId: 'api_key',
      grantId: 'key-1',
      apiKeyId: 'key-1',
      viaOrgEndpoint: true,
    }
    const handler = createMcpHandler(
      createCheckRailMcpFactory({
        onToolCall: (_p, call) => events.push({ toolName: call.toolName, status: call.status, errorClass: call.errorClass }),
        loadPolicy: async () => ({
          rules,
          subject: { teamIds: [], agentClientIds: ['entry-api-key'] },
        }),
      }),
      { legacy: 'stateless', responseMode: 'json' },
    )
    const fetch = async (input: string | URL | Request, init?: RequestInit) =>
      handler.fetch(new Request(input, init), {
        authInfo: { token: 't', clientId: principal.clientId, scopes: principal.scopes, extra: { principal } },
      })

    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL('http://api.test/v1/mcp'), { fetch }))

    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name)
    assert.equal(names.includes('create_bundle_draft'), false, 'write tool denied by read_only preset')
    assert.equal(names.includes('list_bundles'), false, 'list_bundles denied by agent_client rule')
    assert.equal(names.includes('validate_manifest'), true, 'read-only tool remains allowed')

    const { resources } = await client.listResources()
    assert.equal(resources.some((r) => r.uri === 'checkrail://catalog/bundles'), false, 'catalog resource follows list_bundles policy gate')

    const { prompts } = await client.listPrompts()
    assert.equal(prompts.some((p) => p.name === 'draft-bundle'), false, 'authoring prompts hidden when write tools are denied')

    // Direct tools/call on a denied tool returns policy tool error and records status: denied.
    const blocked = await client.callTool({ name: 'create_bundle_draft', arguments: { manifest: 'x' } })
    assert.equal(blocked.isError, true)
    assert.deepEqual(blocked.content, [{ type: 'text', text: "Blocked by your organization's tool policy" }])
    assert.deepEqual(events, [{ toolName: 'create_bundle_draft', status: 'denied', errorClass: 'tool_policy' }])

    // Allowed tool still runs cleanly.
    const ok = await client.callTool({
      name: 'validate_manifest',
      arguments: { manifest: 'apiVersion: checkrail/v1\nkind: Bundle\nmetadata: { name: x }\nspec: { clientTargets: [cursor] }\n' },
    })
    assert.notEqual(ok.isError, true)
    await client.close()
  })

  it('returns an empty tools/list (not method not found) when tool policy denies every tool', async () => {
    const principal = {
      organizationId: 'org-1',
      memberId: 'member-1',
      productRoles: ['editor' as const],
      scopes: [READ, AUTHOR],
      clientId: 'mcp_test',
      grantId: 'grant-1',
    }
    const handler = createMcpHandler(
      createCheckRailMcpFactory({
        loadPolicy: async () => ({
          rules: [{ mcpServerId: 'checkrail', selectorKind: 'any', toolName: null, subjectKind: 'all_members', subjectId: '', effect: 'deny' }],
          subject: { teamIds: [], agentClientIds: [] },
        }),
      }),
      { legacy: 'stateless', responseMode: 'json' },
    )
    const fetch = async (input: string | URL | Request, init?: RequestInit) =>
      handler.fetch(new Request(input, init), {
        authInfo: { token: 't', clientId: principal.clientId, scopes: principal.scopes, extra: { principal } },
      })
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL('http://api.test/v1/mcp'), { fetch }))
    const { tools } = await client.listTools()
    assert.deepEqual(tools, [])
    await client.close()
  })
})
