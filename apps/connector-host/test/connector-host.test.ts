import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { SignJWT } from 'jose'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  assertConnectorHostSecret,
  connectorHostOrigin,
  createHandler,
  loadCatalog,
  GATEWAY_TOKEN_HEADER,
  GATEWAY_TOKEN_ISSUER,
  GATEWAY_TOKEN_TYP,
  MAX_BODY,
} from '../src/app.js'

const secret = 'x'.repeat(32)
const audience = 'https://connectors.example.test'
const token = (aud = audience, iss: string | null = GATEWAY_TOKEN_ISSUER) => {
  const jwt = new SignJWT({}).setProtectedHeader({ alg: 'HS256', typ: GATEWAY_TOKEN_TYP }).setAudience(aud).setIssuedAt().setExpirationTime('5m')
  if (iss !== null) jwt.setIssuer(iss)
  return jwt.sign(new TextEncoder().encode(secret))
}
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`

// Mailjet calls https.request directly: record each call and answer 200 {}.
const calls: { hostname: string; authorization: string }[] = []
mock.method(https, 'request', (options: { hostname: string; headers: Record<string, string> }, cb: (res: unknown) => void) => {
  calls.push({ hostname: options.hostname, authorization: options.headers.Authorization! })
  const req = new EventEmitter() as EventEmitter & { write(): void; end(): void }
  req.write = () => {}
  req.end = () => cb(Object.assign(Readable.from([Buffer.from('{"Count":0,"Data":[]}')]), { statusCode: 200 }))
  return req
})

const server: Server = createServer(createHandler({ secret, audience, catalog: await loadCatalog() }))
await new Promise<void>((r) => server.listen(0, r))
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
test.after(() => server.close())

async function connect(slug: string, headers: Record<string, string>) {
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/${slug}/mcp`), { requestInit: { headers } }))
  return client
}

test('refuses callers without a valid gateway token', async () => {
  const init = { method: 'POST', headers: { 'content-type': 'application/json', authorization: basic('k', 's') }, body: '{}' }
  assert.equal((await fetch(`${base}/mailjet/mcp`, init)).status, 401)
  const wrongAud = { ...init, headers: { ...init.headers, [GATEWAY_TOKEN_HEADER]: await token('https://other.test') } }
  assert.equal((await fetch(`${base}/mailjet/mcp`, wrongAud)).status, 401)
  const missingIss = { ...init, headers: { ...init.headers, [GATEWAY_TOKEN_HEADER]: await token(audience, null) } }
  assert.equal((await fetch(`${base}/mailjet/mcp`, missingIss)).status, 401)
  const wrongIss = { ...init, headers: { ...init.headers, [GATEWAY_TOKEN_HEADER]: await token(audience, 'other-issuer') } }
  assert.equal((await fetch(`${base}/mailjet/mcp`, wrongIss)).status, 401)
  assert.equal((await fetch(`${base}/nope/mcp`, init)).status, 404)
})

test('rejects oversize body with 413 and JSON-RPC batch arrays with 400/-32600', async () => {
  const authHeaders = {
    'content-type': 'application/json',
    [GATEWAY_TOKEN_HEADER]: await token(),
    authorization: basic('k', 's'),
  }
  const big = await fetch(`${base}/mailjet/mcp`, {
    method: 'POST',
    headers: authHeaders,
    body: 'a'.repeat(MAX_BODY + 64),
  })
  assert.equal(big.status, 413)

  // Streaming chunked body without Content-Length must still flush a clean 413 JSON-RPC error before closing.
  const chunked = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(`${base}/mailjet/mcp`, { method: 'POST', headers: authHeaders }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (data += c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }))
    })
    req.on('error', () => {
      // Server closes socket after flushing 413 while client may still be writing.
    })
    req.on('close', () => {})
    const chunk = Buffer.alloc(64 * 1024, 0x61)
    let written = 0
    const writeMore = () => {
      while (written <= MAX_BODY + 64 * 1024 && !req.destroyed) {
        written += chunk.length
        if (!req.write(chunk)) {
          req.once('drain', writeMore)
          return
        }
      }
      if (!req.destroyed) req.end()
    }
    writeMore()
    setTimeout(() => reject(new Error('timed out waiting for chunked 413')), 5_000).unref()
  })
  assert.equal(chunked.status, 413)
  assert.equal((JSON.parse(chunked.body) as { error: { message: string } }).error.message, 'request body too large')

  const batch = await fetch(`${base}/mailjet/mcp`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]),
  })
  assert.equal(batch.status, 400)
  const batchBody = (await batch.json()) as { error: { code: number } }
  assert.equal(batchBody.error.code, -32600)
})

test('assertConnectorHostSecret rejects placeholders in production and connectorHostOrigin strips :3003 on https', () => {
  assert.throws(
    () => assertConnectorHostSecret('change-me-connector-host-secret-32-chars', { NODE_ENV: 'production' }),
    /placeholders/,
  )
  assert.throws(
    () => assertConnectorHostSecret('dev-connector-host-secret-000000000000', { NODE_ENV: 'production' }),
    /placeholders/,
  )
  assert.throws(
    () => assertConnectorHostSecret('replace-with-32-byte-secret-value-here', { DEPLOYMENT_MODE: 'self_hosted' }),
    /placeholders/,
  )
  assert.doesNotThrow(() => assertConnectorHostSecret('c'.repeat(40), { NODE_ENV: 'production' }))
  assert.equal(connectorHostOrigin('https://connectors.example:3003'), 'https://connectors.example')
  assert.equal(connectorHostOrigin('https://connectors.example:8443'), 'https://connectors.example:8443')
  assert.equal(connectorHostOrigin('http://localhost:3003'), 'http://localhost:3003')
})

test('missing credential is a JSON-RPC error naming the fix', async () => {
  const res = await fetch(`${base}/mailjet/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [GATEWAY_TOKEN_HEADER]: await token() },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
  })
  assert.equal(res.status, 400)
  const body = (await res.json()) as { id: number; error: { message: string } }
  assert.equal(body.id, 7)
  assert.match(body.error.message, /API key as username/)
})

test('each request uses its own credential and region, and schemas carry no $ref', async () => {
  const us = await connect('mailjet', { [GATEWAY_TOKEN_HEADER]: await token(), authorization: basic('keyA', 'secretA') })
  const { tools } = await us.listTools()
  assert.ok(tools.length > 50, `expected the Mailjet catalog, got ${tools.length} tools`)
  assert.ok(!JSON.stringify(tools).includes('"$ref"'), 'Copilot Studio drops tools whose schemas use $ref')
  const tool = tools.find((t) => !t.inputSchema.required?.length)!
  await us.callTool({ name: tool.name, arguments: {} })

  const eu = await connect('mailjet-eu', { [GATEWAY_TOKEN_HEADER]: await token(), authorization: basic('keyB', 'secretB') })
  await eu.callTool({ name: tool.name, arguments: {} })

  assert.deepEqual(calls, [
    { hostname: 'api.mailjet.com', authorization: basic('keyA', 'secretA') },
    { hostname: 'api.eu.mailjet.com', authorization: basic('keyB', 'secretB') },
  ])
  await us.close()
  await eu.close()
})
