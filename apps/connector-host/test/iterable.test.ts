import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { SignJWT } from 'jose'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createHandler, iterable, GATEWAY_TOKEN_HEADER, GATEWAY_TOKEN_TYP } from '../src/app.js'

const secret = 'x'.repeat(32)
const audience = 'https://connectors.example.test'
const token = () =>
  new SignJWT({}).setProtectedHeader({ alg: 'HS256', typ: GATEWAY_TOKEN_TYP }).setIssuer('checkrail-gateway').setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode(secret))

// A fake Iterable API on loopback records the key each call carries.
const seen: string[] = []
const fake: Server = createServer((req, res) => {
  seen.push(String(req.headers['api-key']))
  res.writeHead(200, { 'content-type': 'application/json' }).end('{"campaigns":[],"lists":[]}')
})
await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r))
const host: Server = createServer(
  createHandler({ secret, audience, catalog: { iterable: await iterable(`http://127.0.0.1:${(fake.address() as { port: number }).port}`) } }),
)
await new Promise<void>((r) => host.listen(0, r))
test.after(() => {
  host.close()
  fake.close()
})

const connect = async (key: string) => {
  const client = new Client({ name: 'test', version: '0' })
  const url = new URL(`http://127.0.0.1:${(host.address() as { port: number }).port}/iterable/mcp`)
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { [GATEWAY_TOKEN_HEADER]: await token(), authorization: `Bearer ${key}` } } }))
  return client
}

test('Iterable serves its read-only, no-PII, no-sends tools with each request’s own key', async () => {
  const [a, b] = await Promise.all([connect('key-a'), connect('key-b')])
  const { tools } = await a.listTools()
  const names = tools.map((t) => t.name)
  assert.ok(names.includes('get_lists'), 'read-only tools are served')
  for (const blocked of ['send_campaign', 'delete_list', 'get_user_by_email']) assert.ok(!names.includes(blocked), `${blocked} must stay off`)
  await Promise.all([a.callTool({ name: 'get_lists', arguments: {} }), b.callTool({ name: 'get_lists', arguments: {} })])
  assert.deepEqual(seen.sort(), ['key-a', 'key-b'])
  await a.close()
  await b.close()
})
