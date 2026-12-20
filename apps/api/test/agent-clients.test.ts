import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5433/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { agentClientAllowed, agentClientLabel, agentClientVerdict, defaultAllowlistEntries, identityFor } = await import('../src/lib/agent-clients.js')

const org = 'org-1'
type Entry = import('../src/lib/agent-clients.js').AllowlistEntryLike
const entries: Entry[] = defaultAllowlistEntries().map((e) => ({ ...e, status: 'allowed' as const }))
const claude = 'https://claude.ai/api/mcp/auth_callback'

function allowed(identity: Parameters<typeof agentClientAllowed>[0]['identity'], list = entries, enabled = true) {
  return agentClientAllowed({ organizationId: org, enabled, entries: list, identity })
}

describe('Agent Client allowlist (ADR-0019 §4)', () => {
  it('defaults: the built-ins and the known hosted callbacks', () => {
    const targets = entries.filter((e) => e.kind === 'client_target').map((e) => e.value)
    assert.deepEqual(targets.sort(), ['antigravity', 'claude-code', 'codex', 'copilot-cli', 'cursor', 'gemini-cli', 'opencode', 'vscode'])
    const callbacks = entries.filter((e) => e.kind === 'redirect_uri').map((e) => e.value)
    assert.ok(callbacks.includes(claude))
    assert.ok(callbacks.includes('https://chatgpt.com/connector_platform_oauth_redirect'))
    assert.ok(callbacks.includes('https://vertexaisearch.cloud.google.com/oauth-redirect'))
    assert.ok(callbacks.includes('https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect'))
    assert.ok(callbacks.includes('https://antigravity.google/oauth-callback'))
    const agEntry = defaultAllowlistEntries().find((e) => e.kind === 'redirect_uri' && e.value === 'https://antigravity.google/oauth-callback')
    assert.equal(agEntry?.label, 'Antigravity')
  })

  it('Antigravity DCR client is identified and labeled by its exact HTTPS callback', () => {
    const cb = 'https://antigravity.google/oauth-callback'
    const client = { clientId: 'mcp_antigravity', organizationId: null, redirectUris: [cb] }
    const id = identityFor(client, { clientTarget: null, redirectUri: cb })
    assert.deepEqual(id.redirectUris, [cb])
    assert.equal(allowed(id), true)
    assert.equal(agentClientLabel(entries, id), 'Antigravity')
    assert.equal(allowed(id, entries.filter((e) => e.value !== cb)), false)
    assert.equal(allowed(identityFor(client, { clientTarget: null, redirectUri: `${cb}/other` })), false)
  })

  it('a hosted DCR client is identified by its exact callback, never by name or host', () => {
    const client = { clientId: 'mcp_random', organizationId: null, redirectUris: [claude] }
    assert.equal(allowed(identityFor(client, { clientTarget: null, redirectUri: claude })), true)
    // Same host, different path (a per-connection callback): not allowed. No prefix rules.
    const other = 'https://claude.ai/api/mcp/auth_callback/x'
    assert.equal(allowed(identityFor(client, { clientTarget: null, redirectUri: other })), false)
    assert.equal(
      allowed(identityFor({ ...client, redirectUris: ['https://global.consent.azure-apim.net/redirect/abc'] }, {
        clientTarget: null,
        redirectUri: 'https://global.consent.azure-apim.net/redirect/abc',
      })),
      false,
    )
  })

  it('a laptop DCR client is known by the built-in callback it uses (Cursor and Claude Code on /v1/mcp)', () => {
    const cursor = { clientId: 'mcp_c', organizationId: null, redirectUris: ['cursor://anysphere.cursor-mcp/oauth/callback'] }
    assert.equal(identityFor(cursor, { clientTarget: null, redirectUri: cursor.redirectUris[0]! }).clientTarget, 'cursor')
    const claudeCode = { clientId: 'mcp_cc', organizationId: null, redirectUris: ['http://localhost:55123/callback'] }
    assert.equal(identityFor(claudeCode, { clientTarget: null, redirectUri: 'http://localhost:41842/callback' }).clientTarget, 'claude-code')
    assert.equal(allowed(identityFor(cursor, { clientTarget: null, redirectUri: cursor.redirectUris[0]! })), true)
    // Claude Code picks a free port; `/callback` on a loopback port matches several built-ins, so its DCR name decides.
    const named = { clientId: 'mcp_cc2', organizationId: null, clientName: 'Claude Code (acme)', redirectUris: ['http://localhost:61234/callback'] }
    assert.equal(identityFor(named, { clientTarget: null, redirectUri: 'http://localhost:61234/callback' }).clientTarget, 'claude-code')
    assert.equal(identityFor({ ...named, clientName: 'Cursor' }, { clientTarget: null, redirectUri: 'http://localhost:61234/callback' }).clientTarget, 'cursor')
  })

  it('unknown native callbacks identify nothing; a device loopback grant is identified by its Client Target', () => {
    const dcr = { clientId: 'mcp_local', organizationId: null, redirectUris: ['http://127.0.0.1:5555/cb'] }
    assert.deepEqual(identityFor(dcr, { clientTarget: null, redirectUri: 'http://127.0.0.1:5555/cb' }).redirectUris, [])
    assert.equal(allowed(identityFor(dcr, { clientTarget: null, redirectUri: 'http://127.0.0.1:5555/cb' })), false)
    assert.equal(allowed(identityFor(dcr, { clientTarget: 'cursor', redirectUri: 'http://127.0.0.1:5555/cb' })), true)
    // A built-in client id is its own Client Target.
    assert.equal(allowed(identityFor({ clientId: 'claude-code', organizationId: null, redirectUris: [] }, { clientTarget: null, redirectUri: null })), true)
  })

  it('an approved client id passes; a pending one does not', () => {
    const id = { clientId: 'mcp_studio', clientOrganizationId: null, clientTarget: null, redirectUris: ['https://global.consent.azure-apim.net/redirect/abc'] }
    assert.equal(allowed(id, [...entries, { kind: 'client_id', value: 'mcp_studio', status: 'pending' }]), false)
    assert.equal(allowed(id, [...entries, { kind: 'client_id', value: 'mcp_studio', status: 'allowed' }]), true)
  })

  it('removing an entry stops the client; admin-registered clients pass in their own org only', () => {
    const id = identityFor({ clientId: 'mcp_x', organizationId: null, redirectUris: [claude] }, { clientTarget: null, redirectUri: claude })
    assert.equal(allowed(id, entries.filter((e) => e.value !== claude)), false)
    const own = { clientId: 'mcpc_g', clientOrganizationId: org, clientTarget: null, redirectUris: [] }
    assert.equal(allowed(own, []), true)
    assert.equal(allowed({ ...own, clientOrganizationId: 'org-2' }, []), false)
  })

  it('a grant with no recorded callback is judged by the client registration', () => {
    const client = { clientId: 'mcp_old', organizationId: null, redirectUris: ['http://127.0.0.1:1/cb', claude] }
    assert.deepEqual(identityFor(client, { clientTarget: null, redirectUri: null }).redirectUris, [claude])
  })

  it('switched off, everything is allowed (orgs that predate the allowlist)', () => {
    assert.equal(allowed({ clientId: 'anything', clientOrganizationId: null, clientTarget: null, redirectUris: [] }, [], false), true)
  })
})

describe('AI tool requests: Team scope and Block', () => {
  const cursorWeb = { clientId: 'mcp_cursor_web', organizationId: null, redirectUris: ['https://cursor.com/cb'] }
  const identity = identityFor(cursorWeb, { clientTarget: null, redirectUri: 'https://cursor.com/cb' })
  const verdict = (list: Entry[], memberTeamIds: string[] = [], enabled = true) =>
    agentClientVerdict({ organizationId: org, enabled, entries: list, identity, memberTeamIds })
  const entry = (over: Partial<Entry>): Entry => ({ id: 'e1', kind: 'client_id', value: 'mcp_cursor_web', status: 'allowed', ...over })

  it('unknown → asks; pending → asks', () => {
    assert.deepEqual(verdict([]), { allowed: false, reason: 'unknown' })
    assert.deepEqual(verdict([entry({ status: 'pending' })]), { allowed: false, reason: 'unknown' })
  })

  it('a Team-scoped entry admits its Teams only; empty teamIds is org-wide', () => {
    const scoped = [entry({ teamIds: ['t-platform'] })]
    assert.deepEqual(verdict(scoped, ['t-platform', 't-x']), { allowed: true })
    assert.deepEqual(verdict(scoped, ['t-sales']), { allowed: false, reason: 'not_in_team', entryId: 'e1' })
    assert.deepEqual(verdict([entry({ teamIds: [] })], []), { allowed: true })
  })

  it('a blocked entry refuses even when another entry allows, and even with the allowlist off', () => {
    const list = [entry({ status: 'blocked' }), entry({ id: 'e2', kind: 'redirect_uri', value: 'https://cursor.com/cb' })]
    assert.deepEqual(verdict(list), { allowed: false, reason: 'blocked', entryId: 'e1' })
    assert.deepEqual(verdict(list, [], false), { allowed: false, reason: 'blocked', entryId: 'e1' })
    assert.equal(verdict([], [], false).allowed, true, 'allowlist off and nothing blocked: allowed, as before')
  })
})
