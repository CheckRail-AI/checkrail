import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { prisma } = await import('../src/db.js')
const { policyStore } = await import('@checkrail-ai/database/governance')
const { evaluateToolPolicy } = await import('@checkrail-ai/mcp-governance')
const { loadToolPolicy, memberToolPolicy } = await import('@checkrail-ai/mcp-governance/policy-store')

const run = Date.now()
const organizationId = `org-tp-${run}`
const userId = `u-tp-${run}`
const memberId = `m-tp-${run}`
const support = `t-support-${run}`
const sales = `t-sales-${run}`
let claudeEntry = ''

before(async () => {
  await prisma.organization.create({ data: { id: organizationId, name: 'Tp', slug: `tp-${run}`, createdAt: new Date() } })
  await prisma.user.create({ data: { id: userId, name: 'Pat', email: `${userId}@tp.test` } })
  await prisma.member.create({ data: { id: memberId, organizationId, userId, createdAt: new Date() } })
  for (const id of [support, sales]) await prisma.team.create({ data: { id, name: id, organizationId, createdAt: new Date() } })
  await prisma.teamMember.create({ data: { id: `tm-${run}`, teamId: support, userId } })
  claudeEntry = (await prisma.agentClientAllowlistEntry.create({ data: { organizationId, kind: 'client_target', value: 'claude-code' } })).id
  const rule = (data: Record<string, unknown>) =>
    prisma.toolPolicyRule.create({ data: { organizationId, mcpServerId: 'jira', subjectKind: 'all_members', selectorKind: 'any', effect: 'deny', ...data } as never })
  await rule({})
  await rule({ selectorKind: 'readOnly', effect: 'allow' })
  await rule({ subjectKind: 'team', subjectId: support, effect: 'allow' })
  await rule({ subjectKind: 'team', subjectId: sales, selectorKind: 'name', toolName: 'list_issues', effect: 'deny' })
  await rule({ subjectKind: 'agent_client', subjectId: claudeEntry, selectorKind: 'name', toolName: 'delete_issue' })
  await rule({ mcpServerId: 'github', selectorKind: 'readOnly', effect: 'allow' })
})

after(async () => {
  const where = { organizationId }
  await prisma.toolPolicyRule.deleteMany({ where })
  await prisma.agentClientAllowlistEntry.deleteMany({ where })
  await prisma.teamMember.deleteMany({ where: { userId } })
  await prisma.team.deleteMany({ where })
  await prisma.member.deleteMany({ where })
  await prisma.user.deleteMany({ where: { id: userId } })
  await prisma.organization.delete({ where: { id: organizationId } })
  await prisma.$disconnect()
})

test('a device gets its Member’s rules only: other Teams’ rules stay server-side', async () => {
  const policy = await memberToolPolicy(policyStore, organizationId, memberId)
  assert.deepEqual(policy.teamIds, [support])
  assert.equal(policy.rules.some((r) => r.subjectId === sales), false)
  assert.equal(policy.rules.length, 5)
  assert.deepEqual(policy.agentClients, [{ id: claudeEntry, kind: 'client_target', value: 'claude-code' }])
  assert.deepEqual(policy.serversWithDenyRules, ['jira'], 'github has only an allow rule: the Rust proxy may serve it')
})

test('the tool policy demo end to end: Support may write; the agent_client rule binds only its client', async () => {
  const write = { name: 'create_issue', annotations: { readOnlyHint: false } }
  const nuke = { name: 'delete_issue', annotations: { destructiveHint: true } }
  const viaCursor = await loadToolPolicy(policyStore, { organizationId, memberId, caller: { clientTarget: 'cursor' } })
  assert.equal(evaluateToolPolicy(viaCursor.rules, 'jira', write, viaCursor.subject).effect, 'allow', 'Support team exception')
  assert.equal(evaluateToolPolicy(viaCursor.rules, 'jira', nuke, viaCursor.subject).effect, 'allow')
  const viaClaude = await loadToolPolicy(policyStore, { organizationId, memberId, caller: { clientTarget: 'claude-code' } })
  assert.deepEqual(viaClaude.subject.agentClientIds, [claudeEntry])
  assert.equal(evaluateToolPolicy(viaClaude.rules, 'jira', nuke, viaClaude.subject).effect, 'deny', 'a name rule beats the Team’s `*`')
  // Leave Support: back to read-only.
  await prisma.teamMember.deleteMany({ where: { userId } })
  const plain = await loadToolPolicy(policyStore, { organizationId, memberId, caller: null })
  assert.equal(evaluateToolPolicy(plain.rules, 'jira', write, plain.subject).effect, 'deny')
  assert.equal(evaluateToolPolicy(plain.rules, 'jira', { name: 'list_issues', annotations: { readOnlyHint: true } }, plain.subject).effect, 'allow')
})
