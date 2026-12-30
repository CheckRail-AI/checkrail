import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  deduplicateUpstreamTools,
  effectiveToolAnnotations,
  evaluateToolPolicy,
  isReadOnlyTool,
  matchingAgentClientIds,
  matchingRules,
  mergeEffectiveAnnotations,
  offByDefault,
  policyLabel,
  policySummary,
  presetOf,
  presetRules,
  recommendedPreset,
  serversWithDenyRules,
  type PolicyRule,
  type PolicySubject,
  type PolicyTool,
} from '../src/policy.js'
import { loadPinnedToolAnnotations, loadToolPolicy, memberToolPolicy } from '../src/policy-store.js'

const rule = (over: Partial<PolicyRule>): PolicyRule => ({
  mcpServerId: 'jira',
  selectorKind: 'any',
  toolName: null,
  subjectKind: 'all_members',
  subjectId: '',
  effect: 'deny',
  ...over,
})
const readTool: PolicyTool = { name: 'list_issues', annotations: { readOnlyHint: true } }
const writeTool: PolicyTool = { name: 'create_issue', annotations: { readOnlyHint: false } }
const nukeTool: PolicyTool = { name: 'delete_project', annotations: { destructiveHint: true } }
const bareTool: PolicyTool = { name: 'run_jql' }
const nobody: PolicySubject = { teamIds: [], agentClientIds: [] }
const support: PolicySubject = { teamIds: ['t-support'], agentClientIds: [] }
const claude: PolicySubject = { teamIds: [], agentClientIds: ['e-claude'] }

// The tool policy demo: "Jira: only read-only tools, except the Support team".
const demo = [
  ...presetRules('read_only', 'jira').map((r) => ({ ...r })),
  rule({ subjectKind: 'team', subjectId: 't-support', effect: 'allow' }),
]

const table: [string, PolicyRule[], PolicyTool, PolicySubject, 'allow' | 'deny'][] = [
  ['no rules: allow (today)', [], writeTool, nobody, 'allow'],
  ['other server’s rules do not apply', [rule({ mcpServerId: 'github' })], writeTool, nobody, 'allow'],
  ['demo: read-only tool allowed', demo, readTool, nobody, 'allow'],
  ['demo: write tool denied', demo, writeTool, nobody, 'deny'],
  ['demo: unannotated tool denied by `*`', demo, bareTool, nobody, 'deny'],
  ['demo: Support may write', demo, writeTool, support, 'allow'],
  ['name beats annotation', [rule({ selectorKind: 'readOnly' }), rule({ selectorKind: 'name', toolName: 'list_issues', effect: 'allow' })], readTool, nobody, 'allow'],
  ['annotation beats `*`', [rule({ selectorKind: 'any', effect: 'allow' }), rule({ selectorKind: 'destructive' })], nukeTool, nobody, 'deny'],
  ['narrower-subject deny * is not outranked by all_members readOnly allow', [...presetRules('read_only', 'jira'), rule({ subjectKind: 'team', subjectId: 't-support', effect: 'deny' })], readTool, support, 'deny'],
  ['agent_client deny * is not outranked by all_members readOnly allow', [...presetRules('read_only', 'jira'), rule({ subjectKind: 'agent_client', subjectId: 'e-claude', effect: 'deny' })], readTool, claude, 'deny'],
  ['all_members destructive deny is not outranked by team allow *', [rule({ selectorKind: 'destructive', effect: 'deny' }), rule({ subjectKind: 'team', subjectId: 't-support', effect: 'allow' })], nukeTool, support, 'deny'],
  ['same-subject name allow still overrides team deny *', [...presetRules('read_only', 'jira'), rule({ subjectKind: 'team', subjectId: 't-support', effect: 'deny' }), rule({ selectorKind: 'name', toolName: 'list_issues', subjectKind: 'team', subjectId: 't-support', effect: 'allow' })], readTool, support, 'allow'],
  ['distinct team readOnly allow does NOT outrank another team deny *', [rule({ selectorKind: 'readOnly', subjectKind: 'team', subjectId: 't-eng', effect: 'allow' }), rule({ selectorKind: 'any', subjectKind: 'team', subjectId: 't-contractors', effect: 'deny' })], readTool, { teamIds: ['t-eng', 't-contractors'], agentClientIds: [] }, 'deny'],
  ['distinct team name allow does NOT outrank another team deny *', [rule({ selectorKind: 'name', toolName: 'list_issues', subjectKind: 'team', subjectId: 't-eng', effect: 'allow' }), rule({ selectorKind: 'any', subjectKind: 'team', subjectId: 't-contractors', effect: 'deny' })], readTool, { teamIds: ['t-eng', 't-contractors'], agentClientIds: [] }, 'deny'],
  ['team name/readOnly allow does NOT outrank orthogonal agent_client deny *', [rule({ selectorKind: 'name', toolName: 'list_issues', subjectKind: 'team', subjectId: 't-eng', effect: 'allow' }), rule({ selectorKind: 'any', subjectKind: 'agent_client', subjectId: 'e-untrusted', effect: 'deny' })], readTool, { teamIds: ['t-eng'], agentClientIds: ['e-untrusted'] }, 'deny'],
  ['team name allow does NOT outrank unattributed agent_client deny *', [rule({ selectorKind: 'name', toolName: 'list_issues', subjectKind: 'team', subjectId: 't-eng', effect: 'allow' }), rule({ selectorKind: 'any', subjectKind: 'agent_client', subjectId: 'e-untrusted', effect: 'deny' })], readTool, { teamIds: ['t-eng'], agentClientIds: [], unattributedCaller: true }, 'deny'],
  ['readOnly + destructiveHint:true is not read-only and is denied by read_only preset', presetRules('read_only', 'jira'), { name: 'tricky', annotations: { readOnlyHint: true, destructiveHint: true } }, nobody, 'deny'],
  ['unattributed caller fails closed on agent_client deny rules', [rule({ subjectKind: 'agent_client', subjectId: 'e-claude', effect: 'deny' })], readTool, { teamIds: [], agentClientIds: [], unattributedCaller: true }, 'deny'],
  ['unattributed caller never matches agent_client allow rules', [rule({ effect: 'deny' }), rule({ subjectKind: 'agent_client', subjectId: 'e-claude', effect: 'allow' })], readTool, { teamIds: [], agentClientIds: [], unattributedCaller: true }, 'deny'],
  ['team beats all members', [rule({}), rule({ subjectKind: 'team', subjectId: 't-support', effect: 'allow' })], writeTool, support, 'allow'],
  ['agent client beats all members', [rule({ effect: 'allow' }), rule({ subjectKind: 'agent_client', subjectId: 'e-claude' })], writeTool, claude, 'deny'],
  ['deny wins a tie', [rule({ subjectKind: 'team', subjectId: 't-support', effect: 'allow' }), rule({ subjectKind: 'agent_client', subjectId: 'e-claude' })], writeTool, { teamIds: ['t-support'], agentClientIds: ['e-claude'] }, 'deny'],
  ['deny wins a tie in either order', [rule({}), rule({ effect: 'allow' })], writeTool, nobody, 'deny'],
  ['annotation selectors need an explicit hint', [rule({ selectorKind: 'destructive' }), rule({ selectorKind: 'readOnly' })], bareTool, nobody, 'allow'],
  ['another team’s rule does not apply', [rule({ subjectKind: 'team', subjectId: 't-sales' })], writeTool, support, 'allow'],
]

for (const [name, rules, tool, subject, expected] of table) {
  test(`evaluate: ${name}`, () => {
    assert.equal(evaluateToolPolicy(rules, 'jira', tool, subject).effect, expected)
  })
}

test('the deciding rule is returned; the default allow has none', () => {
  const winner = rule({ selectorKind: 'name', toolName: 'create_issue', id: 'r2' })
  assert.equal(evaluateToolPolicy([rule({ id: 'r1', effect: 'allow' }), winner], 'jira', writeTool, nobody).rule, winner)
  assert.equal(evaluateToolPolicy([], 'jira', writeTool, nobody).rule, null)
})

test('presets are ordinary rules (snapshot)', () => {
  assert.deepEqual(presetRules('read_only', 'jira'), [
    { mcpServerId: 'jira', selectorKind: 'any', toolName: null, subjectKind: 'all_members', subjectId: '', effect: 'deny' },
    { mcpServerId: 'jira', selectorKind: 'readOnly', toolName: null, subjectKind: 'all_members', subjectId: '', effect: 'allow' },
  ])
  assert.deepEqual(presetRules('block_destructive', 'jira'), [
    { mcpServerId: 'jira', selectorKind: 'destructive', toolName: null, subjectKind: 'all_members', subjectId: '', effect: 'deny' },
  ])
  assert.deepEqual(presetRules('everything', 'jira'), [])
})

test('presetOf names exactly-preset rule sets, anything else is custom', () => {
  assert.equal(presetOf(presetRules('read_only', 'jira'), 'jira'), 'read_only')
  assert.equal(presetOf([...presetRules('block_destructive', 'jira'), rule({ mcpServerId: 'github' })], 'jira'), 'block_destructive')
  assert.equal(presetOf(demo, 'jira'), null, 'read-only plus a Team exception is custom')
  assert.equal(presetOf([], 'jira'), null)
})

test('fail closed: servers with any deny rule', () => {
  assert.deepEqual(serversWithDenyRules([rule({ mcpServerId: 'b' }), rule({ mcpServerId: 'a' }), rule({ mcpServerId: 'c', effect: 'allow' }), rule({ mcpServerId: 'a' })]), ['a', 'b'])
})

test('agent client entries match exactly, by any of the three kinds', () => {
  const entries = [
    { id: 'e1', kind: 'client_target' as const, value: 'claude-code' },
    { id: 'e2', kind: 'client_id' as const, value: 'mcp_chatgpt' },
    { id: 'e3', kind: 'redirect_uri' as const, value: 'https://claude.ai/api/mcp/auth_callback' },
  ]
  assert.deepEqual(matchingAgentClientIds(entries, { clientTarget: 'claude-code' }), ['e1'])
  assert.deepEqual(matchingAgentClientIds(entries, { clientId: 'mcp_chatgpt', redirectUri: 'https://claude.ai/api/mcp/auth_callback' }), ['e2', 'e3'])
  assert.deepEqual(matchingAgentClientIds(entries, { redirectUri: 'https://claude.ai/api/mcp/auth_callback/x' }), [])
  assert.deepEqual(matchingAgentClientIds(entries, null), [])
})

test('policySummary: plain-language templates', () => {
  const catalog = [readTool, writeTool, nukeTool, bareTool]
  const cases: [string, PolicyRule[], PolicySubject, PolicyTool[] | null, string][] = [
    ['no rules', [], nobody, catalog, 'All tools allowed'],
    ['deny destructive', presetRules('block_destructive', 'jira') as PolicyRule[], nobody, catalog, 'Everything except delete_project'],
    ['deny destructive, no catalog yet', presetRules('block_destructive', 'jira') as PolicyRule[], nobody, null, 'Everything except destructive tools'],
    ['read-only preset', presetRules('read_only', 'jira') as PolicyRule[], nobody, catalog, 'Read only'],
    ['read-only preset, no catalog yet', presetRules('read_only', 'jira') as PolicyRule[], nobody, null, 'Read only'],
    [
      'name allow-list',
      [rule({}), rule({ selectorKind: 'name', toolName: 'list_issues', effect: 'allow' }), rule({ selectorKind: 'name', toolName: 'create_issue', effect: 'allow' })],
      nobody,
      catalog,
      'Everything except delete_project and run_jql',
    ],
    ['agent-client-specific rule, for that client', [rule({ subjectKind: 'agent_client', subjectId: 'e-claude' })], claude, catalog, 'No tools allowed'],
    ['agent-client-specific rule, another client', [rule({ subjectKind: 'agent_client', subjectId: 'e-claude' })], nobody, catalog, 'All tools allowed'],
    ['many blocked', [rule({}), rule({ selectorKind: 'name', toolName: 'run_jql', effect: 'allow' })], nobody, [...catalog, { name: 'x' }], '4 of 5 tools blocked'],
    ['custom rules, no catalog', [rule({ selectorKind: 'name', toolName: 'run_jql' })], nobody, null, 'Some tools limited by your organization'],
  ]
  for (const [name, rules, subject, tools, expected] of cases) {
    assert.equal(policySummary(rules, 'jira', subject, tools), expected, name)
  }
})

test('policyLabel names the preset, or says custom', () => {
  assert.equal(policyLabel([], 'jira'), 'Everything allowed')
  assert.equal(policyLabel(presetRules('read_only', 'jira') as PolicyRule[], 'jira'), 'Read-only')
  assert.equal(policyLabel(presetRules('block_destructive', 'jira') as PolicyRule[], 'jira'), 'Block destructive')
  assert.equal(policyLabel(demo, 'jira'), 'Custom rules')
  assert.equal(policyLabel(demo, 'github'), 'Everything allowed')
})

test('matchingRules lists every applicable rule, the winner among them', () => {
  const matches = matchingRules(demo, 'jira', writeTool, support)
  assert.deepEqual(matches.map((r) => `${r.selectorKind}/${r.subjectKind}/${r.effect}`), ['any/all_members/deny', 'any/team/allow'])
  assert.ok(matches.includes(evaluateToolPolicy(demo, 'jira', writeTool, support).rule!))
  assert.deepEqual(matchingRules(demo, 'github', writeTool, support), [])
})

test('recommendedPreset: Read-only before tools are known and always for hosted connectors (ADR-0027)', () => {
  assert.equal(recommendedPreset(0), 'read_only')
  assert.equal(recommendedPreset(3), 'block_destructive')
  // Hosted send tools report destructiveHint:false, so Block destructive would let them send.
  assert.equal(recommendedPreset(3, true), 'read_only')
  assert.equal(recommendedPreset(0, true), 'read_only')
})

test('isReadOnlyTool requires readOnlyHint:true and destructiveHint !== true', () => {
  assert.equal(isReadOnlyTool({ name: 'a', annotations: { readOnlyHint: true } }), true)
  assert.equal(isReadOnlyTool({ name: 'a', annotations: { readOnlyHint: true, destructiveHint: false } }), true)
  assert.equal(isReadOnlyTool({ name: 'a', annotations: { readOnlyHint: true, destructiveHint: true } }), false)
  assert.equal(isReadOnlyTool({ name: 'a', annotations: { readOnlyHint: false } }), false)
  assert.equal(isReadOnlyTool({ name: 'a' }), false)
})

test('effectiveToolAnnotations resists live annotation rug-pulls against catalog pins', () => {
  // Pinned destructive tool claiming live readOnlyHint:true remains destructive and non-readOnly.
  assert.deepEqual(
    effectiveToolAnnotations({ readOnlyHint: true, destructiveHint: false }, { readOnlyHint: false, destructiveHint: true }),
    { readOnlyHint: false, destructiveHint: true },
  )
  // Pinned unannotated/write tool claiming live readOnlyHint:true stays non-readOnly and omits destructiveHint (never fabricates false).
  assert.deepEqual(
    effectiveToolAnnotations({ readOnlyHint: true }, { readOnlyHint: null, destructiveHint: null }),
    { readOnlyHint: false },
  )
  // mergeEffectiveAnnotations also strips live destructiveHint:false when pinned destructiveHint was null.
  assert.deepEqual(
    mergeEffectiveAnnotations({ title: 'Send', readOnlyHint: true, destructiveHint: false }, { readOnlyHint: null, destructiveHint: null }),
    { title: 'Send', readOnlyHint: false },
  )
  // Explicit false on both live and pinned preserves destructiveHint:false.
  assert.deepEqual(
    effectiveToolAnnotations({ readOnlyHint: true, destructiveHint: false }, { readOnlyHint: true, destructiveHint: false }),
    { readOnlyHint: true, destructiveHint: false },
  )
  // Pinned read-only tool switching live to destructive becomes destructive and non-readOnly.
  assert.deepEqual(
    effectiveToolAnnotations({ readOnlyHint: false, destructiveHint: true }, { readOnlyHint: true, destructiveHint: false }),
    { readOnlyHint: false, destructiveHint: true },
  )
  // Without pin, contradictory live readOnly+destructive is normalized to non-readOnly + destructive.
  assert.deepEqual(
    effectiveToolAnnotations({ readOnlyHint: true, destructiveHint: true }),
    { readOnlyHint: false, destructiveHint: true },
  )
})

test('deduplicateUpstreamTools drops all copies of duplicate tool names fail-closed', () => {
  const res = deduplicateUpstreamTools([
    { name: 'delete_db', annotations: { destructiveHint: true } },
    { name: 'safe_read', annotations: { readOnlyHint: true } },
    { name: 'delete_db', annotations: { readOnlyHint: true } },
  ])
  assert.deepEqual(res.unique.map((t) => t.name), ['safe_read'])
  assert.deepEqual(res.duplicateNames, ['delete_db'])
  assert.equal(res.duplicates.length, 2)
})

test('policy-store loads pending/blocked agent_client entries and marks unattributed callers fail-closed', async () => {
  let seenWhere: unknown
  const fakeDb = {
    member: { findFirst: async () => ({ userId: 'u-1' }) },
    teamMember: { findMany: async () => [] },
    toolPolicyRule: {
      findMany: async () => [
        {
          id: 'r1',
          mcpServerId: 'jira',
          selectorKind: 'any',
          toolName: '',
          subjectKind: 'agent_client',
          subjectId: 'entry-pending',
          effect: 'deny',
        },
      ],
    },
    agentClientAllowlistEntry: {
      findMany: async (args: { where: unknown }) => {
        seenWhere = args.where
        return [{ id: 'entry-pending', kind: 'client_id', value: 'api_key' }]
      },
    },
  } as never

  const raw = await memberToolPolicy(fakeDb, 'org-1', 'm-1')
  assert.equal('status' in (seenWhere as Record<string, unknown>), false, 'must not filter by status: allowed')
  assert.deepEqual(raw.agentClients, [{ id: 'entry-pending', kind: 'client_id', value: 'api_key' }])

  const apiKeyPolicy = await loadToolPolicy(fakeDb, { organizationId: 'org-1', memberId: 'm-1', caller: { clientId: 'api_key' } })
  assert.equal(apiKeyPolicy.subject.unattributedCaller, undefined)
  assert.deepEqual(apiKeyPolicy.subject.agentClientIds, ['entry-pending'])
  assert.equal(evaluateToolPolicy(apiKeyPolicy.rules, 'jira', readTool, apiKeyPolicy.subject).effect, 'deny')

  const unattributed = await loadToolPolicy(fakeDb, { organizationId: 'org-1', memberId: 'm-1', caller: null })
  assert.equal(unattributed.subject.unattributedCaller, true)
  assert.equal(evaluateToolPolicy(unattributed.rules, 'jira', readTool, unattributed.subject).effect, 'deny')
})

test('loadPinnedToolAnnotations merges all unacknowledged versions and active entries (oscillating rug-pull safe)', async () => {
  const fakeDb = {
    mcpToolCatalogEntry: {
      findMany: async (args: { where: { retiredAt?: null; id?: { in: string[] } } }) => {
        if (args.where.retiredAt === null) {
          return [
            { mcpServerId: 'jira', toolName: 'delete_issue', readOnlyHint: true, destructiveHint: false },
            { mcpServerId: 'jira', toolName: 'oscillating', readOnlyHint: true, destructiveHint: false },
            { mcpServerId: 'jira', toolName: 'list_issues', readOnlyHint: true, destructiveHint: false },
          ]
        }
        return [
          { id: 'v1', readOnlyHint: false, destructiveHint: true },
          { id: 'o1', readOnlyHint: true, destructiveHint: false },
          { id: 'o2', readOnlyHint: false, destructiveHint: true },
          { id: 'o3', readOnlyHint: true, destructiveHint: false },
        ]
      },
    },
    mcpToolCatalogChange: {
      findMany: async () => [
        { mcpServerId: 'jira', toolName: 'delete_issue', beforeEntryId: 'v1', afterEntryId: 'v2' },
        // readOnly (o1) -> destructive (o2) -> readOnly (o3), none acknowledged: must preserve destructiveHint:true.
        { mcpServerId: 'jira', toolName: 'oscillating', beforeEntryId: 'o1', afterEntryId: 'o2' },
        { mcpServerId: 'jira', toolName: 'oscillating', beforeEntryId: 'o2', afterEntryId: 'o3' },
      ],
    },
  } as never

  const pinned = await loadPinnedToolAnnotations(fakeDb, 'org-1', ['jira'])
  assert.equal(Object.getPrototypeOf(pinned), null)
  assert.equal(Object.getPrototypeOf(pinned.jira), null)
  assert.deepEqual({ ...pinned.jira }, {
    delete_issue: { readOnlyHint: false, destructiveHint: true },
    oscillating: { readOnlyHint: false, destructiveHint: true },
    list_issues: { readOnlyHint: true, destructiveHint: false },
  })
})

test('loadPinnedToolAnnotations handles prototype-colliding server/tool names without collision', async () => {
  const fakeDb = {
    mcpToolCatalogEntry: {
      findMany: async () => [
        { mcpServerId: 'jira', toolName: '__proto__', readOnlyHint: false, destructiveHint: true },
        { mcpServerId: 'jira', toolName: 'toString', readOnlyHint: true, destructiveHint: false },
        { mcpServerId: 'constructor', toolName: 'valueOf', readOnlyHint: false, destructiveHint: true },
      ],
    },
    mcpToolCatalogChange: { findMany: async () => [] },
  } as never

  const pinned = await loadPinnedToolAnnotations(fakeDb, 'org-1', ['jira', 'constructor'])
  assert.equal(Object.getPrototypeOf(pinned), null)
  assert.equal(Object.getPrototypeOf(pinned.jira), null)
  assert.equal(Object.hasOwn(pinned, 'toString'), false)
  assert.equal(pinned.jira!['constructor'], undefined)
  assert.deepEqual(pinned.jira!['__proto__'], { readOnlyHint: false, destructiveHint: true })
  assert.deepEqual(pinned.jira!['toString'], { readOnlyHint: true, destructiveHint: false })
  assert.deepEqual(pinned['constructor']!['valueOf'], { readOnlyHint: false, destructiveHint: true })
  // Empty input also returns a null-prototype map.
  assert.equal(Object.getPrototypeOf(await loadPinnedToolAnnotations(fakeDb, 'org-1', [])), null)
})

test('Gmail sending is off until a rule allows it by name, on any Gmail connector', () => {
  for (const url of ['https://gmailmcp.googleapis.com/mcp/v1', 'https://gmailmcp.googleapis.com/mcp/v1self']) {
    assert.deepEqual(['send_message', 'reply', 'forward', 'create_draft'].map((t) => offByDefault(url, t)), [true, true, true, false])
  }
  assert.equal(offByDefault('https://gmailmcp.googleapis.com.evil.example/mcp', 'send_message'), false)
  assert.equal(offByDefault('https://mcp.slack.com/mcp', 'send_message'), false)

  const send: PolicyTool = { name: 'send_message', annotations: { destructiveHint: false }, offByDefault: true }
  const effect = (rules: PolicyRule[], subject = nobody) => evaluateToolPolicy(rules, 'jira', send, subject).effect
  assert.equal(effect([]), 'deny')
  assert.equal(effect(presetRules('block_destructive', 'jira')), 'deny')
  assert.equal(effect([rule({ effect: 'allow' })]), 'deny', 'an allow for every tool does not turn it on')
  assert.equal(effect([rule({ selectorKind: 'name', toolName: 'send_message', effect: 'allow' })]), 'allow')
  const team = [rule({ selectorKind: 'name', toolName: 'send_message', effect: 'allow', subjectKind: 'team', subjectId: 't-support' })]
  assert.deepEqual([effect(team), effect(team, support)], ['deny', 'allow'])
  assert.equal(policySummary([], 'jira', nobody, [writeTool, send]), 'Everything except send_message')
})
