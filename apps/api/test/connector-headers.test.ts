import assert from 'node:assert/strict'
import { test } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { mergeHeaders, movesCredentials } = await import('../src/routes/connectors.js')

test('shared headers merge one at a time; names match case-insensitively', () => {
  const saved = { Authorization: 'Bearer old', 'X-Team': 't1' }
  assert.deepEqual(mergeHeaders(saved, { 'X-API-Key': 'k' }), { Authorization: 'Bearer old', 'X-Team': 't1', 'X-API-Key': 'k' })
  assert.deepEqual(mergeHeaders(saved, { authorization: 'Basic eDp5' }), { authorization: 'Basic eDp5', 'X-Team': 't1' })
  assert.deepEqual(mergeHeaders(saved, undefined, ['x-team']), { Authorization: 'Bearer old' })
  assert.deepEqual(mergeHeaders({ Authorization: 'a' }, undefined, ['Authorization']), {})
  assert.deepEqual(mergeHeaders({}, { 'X-Key': 'a', 'x-key': 'b' }), { 'x-key': 'b' })
})

test('only an admin points stored credentials at a new url or sign-in', () => {
  const secret = new Uint8Array([1])
  const cc = { url: 'https://mcp.example/mcp', authType: 'client_credentials' as const, headersCiphertext: null }
  const app = { clientSecretCiphertext: secret }
  assert.equal(movesCredentials(cc, app, {}), false)
  assert.equal(movesCredentials(cc, app, { url: cc.url, authType: 'client_credentials' }), false)
  assert.equal(movesCredentials(cc, app, { url: 'https://evil.example/mcp' }), 'admin_only')
  // Switching auth first (then the url, then back) is guarded too, whatever the current type.
  assert.equal(movesCredentials(cc, app, { authType: 'oauth' }), 'admin_only')
  assert.equal(movesCredentials({ ...cc, authType: 'oauth' }, app, { url: 'https://evil.example/mcp' }), 'admin_only')
  const headers = { url: cc.url, authType: 'static_headers' as const, headersCiphertext: secret }
  assert.equal(movesCredentials(headers, null, { url: 'https://evil.example/mcp' }), 'admin_only')
  assert.equal(movesCredentials({ ...cc, authType: 'none' }, null, { url: 'https://other.example/mcp' }), true)
})
