import assert from 'node:assert/strict'
import { test } from 'node:test'
import { routeViaDevice, unionOrgServers, type UpstreamConfig } from '../src/upstream/resolve.js'

test('routeViaDevice sends stdio upstreams through tunnel', () => {
  const upstream: UpstreamConfig = {
    id: 'github',
    transport: 'stdio',
    headers: {},
    args: [],
    env: { GITHUB_TOKEN: '${KEYCHAIN:github_pat}' },
    command: 'npx',
  }
  assert.equal(routeViaDevice(upstream), true)
})

test('routeViaDevice keeps plain http on cloud path', () => {
  const upstream: UpstreamConfig = {
    id: 'mock',
    transport: 'http',
    url: 'http://127.0.0.1:9999/',
    headers: {},
    args: [],
    env: {},
    auth: { type: 'none' },
  }
  assert.equal(routeViaDevice(upstream), false)
})

test('routeViaDevice routes credentialed http through tunnel', () => {
  const upstream: UpstreamConfig = {
    id: 'private',
    transport: 'http',
    url: 'https://api.example.com/mcp',
    headers: { Authorization: '${KEYCHAIN:token}' },
    args: [],
    env: {},
    auth: { type: 'static_headers', headers: { Authorization: '${KEYCHAIN:token}' } },
  }
  assert.equal(routeViaDevice(upstream), true)
})

test('routeViaDevice no longer sends oauth, client_credentials, or connector static_headers upstreams to the device', () => {
  for (const auth of [
    { type: 'oauth' as const, scopes: ['repo'] },
    { type: 'client_credentials' as const, scopes: ['read'] },
    { type: 'static_headers' as const, headers: {} },
  ]) {
    const upstream: UpstreamConfig = {
      id: 'github',
      transport: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: {},
      args: [],
      env: {},
      auth,
    }
    assert.equal(routeViaDevice(upstream), false)
  }
})

test('Org endpoint union (ADR-0022 §2): Bundle servers plus direct grants, one per slug, the connector winning', () => {
  const bundle = [
    { id: 'github', transport: 'http' as const, url: 'https://old.example/mcp' },
    { id: 'fs', transport: 'stdio' as const, command: 'npx' },
  ]
  const granted = [
    { id: 'github', transport: 'http' as const, url: 'https://api.githubcopilot.com/mcp/', auth: { type: 'oauth' as const } },
    { id: 'jira', transport: 'sse' as const, url: 'https://jira.example/sse', auth: { type: 'none' as const } },
  ]
  const servers = unionOrgServers(bundle, granted)
  assert.deepEqual(
    servers.map((s) => [s.upstream.id, s.upstream.url ?? s.upstream.command, s.availability.kind]),
    [
      ['github', 'https://api.githubcopilot.com/mcp/', 'not_linked'],
      ['fs', 'npx', 'unavailable'],
      ['jira', 'https://jira.example/sse', 'remote'],
    ],
  )
  // Nothing granted: the Bundle path alone, unchanged. Nothing assigned: grants alone.
  assert.deepEqual(unionOrgServers(bundle, []).map((s) => s.upstream.url ?? s.upstream.command), ['https://old.example/mcp', 'npx'])
  assert.deepEqual(unionOrgServers([], granted).map((s) => s.upstream.id), ['github', 'jira'])
})
