import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import { createServer, type Server } from 'node:http'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { SignJWT } from 'jose'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { applyEdits } from '../src/patches.js'
import { brave, createHandler, mailgun, postmark, GATEWAY_TOKEN_HEADER, GATEWAY_TOKEN_TYP } from '../src/app.js'

const secret = 'x'.repeat(32)
const audience = 'https://connectors.example.test'
const token = () =>
  new SignJWT({}).setProtectedHeader({ alg: 'HS256', typ: GATEWAY_TOKEN_TYP }).setIssuer('checkrail-gateway').setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode(secret))

// Mailgun calls https.request; Brave and Postmark call fetch. Record what each sends upstream.
const mailgunCalls: { hostname: string; authorization: string }[] = []
mock.method(https, 'request', (options: { hostname: string; headers: Record<string, string> }, cb: (res: unknown) => void) => {
  mailgunCalls.push({ hostname: options.hostname, authorization: options.headers.Authorization! })
  const req = new EventEmitter() as EventEmitter & { write(): void; end(): void }
  req.write = () => {}
  req.end = () => cb(Object.assign(Readable.from([Buffer.from('{"items":[]}')]), { statusCode: 200 }))
  return req
})
const realFetch = globalThis.fetch
const fetchCalls: { url: string; headers: Headers; body?: unknown }[] = []
mock.method(globalThis, 'fetch', async (url: string | URL, init: RequestInit = {}) => {
  fetchCalls.push({ url: String(url), headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) : undefined })
  return new Response('{"web":{"results":[]},"MessageID":"m1","Name":"srv"}', { status: 200, headers: { 'content-type': 'application/json' } })
})

const catalog = { mailgun: await mailgun('api.mailgun.net'), 'mailgun-eu': await mailgun('api.eu.mailgun.net'), 'brave-search': await brave(), postmark: await postmark() }
const host: Server = createServer(createHandler({ secret, audience, catalog }))
await new Promise<void>((r) => host.listen(0, r))
test.after(() => host.close())

async function connect(slug: string, headers: Record<string, string>) {
  const client = new Client({ name: 'test', version: '0' })
  const url = new URL(`http://127.0.0.1:${(host.address() as { port: number }).port}/${slug}/mcp`)
  // The SDK client's own fetch must not be the stub: give it the real one.
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { [GATEWAY_TOKEN_HEADER]: await token(), ...headers } }, fetch: realFetch }))
  return client
}

test('Mailgun: concurrent orgs each reach their own region with their own key', async () => {
  const [us, eu] = await Promise.all([connect('mailgun', { authorization: 'Bearer key-us' }), connect('mailgun-eu', { authorization: 'Bearer key-eu' })])
  assert.ok((await us.listTools()).tools.length > 50)
  await Promise.all([us.callTool({ name: 'get-v4-domains', arguments: {} }), eu.callTool({ name: 'get-v4-domains', arguments: {} })])
  const basic = (key: string) => `Basic ${Buffer.from(`api:${key}`).toString('base64')}`
  assert.deepEqual(
    mailgunCalls.sort((a, b) => a.hostname.localeCompare(b.hostname)),
    [
      { hostname: 'api.eu.mailgun.net', authorization: basic('key-eu') },
      { hostname: 'api.mailgun.net', authorization: basic('key-us') },
    ],
  )
  await Promise.all([us.close(), eu.close()])
})

test('Brave Search sends the request’s key; Postmark its token, default sender and stream', async () => {
  fetchCalls.length = 0
  const b = await connect('brave-search', { authorization: 'Bearer brave-key' })
  await b.callTool({ name: 'brave_web_search', arguments: { query: 'checkrail' } })
  assert.equal(fetchCalls.find((c) => c.url.startsWith('https://api.search.brave.com'))?.headers.get('x-subscription-token'), 'brave-key')

  const p = await connect('postmark', { authorization: 'Bearer pm-token', 'x-postmark-default-sender': 'ops@example.com' })
  await p.callTool({ name: 'sendEmail', arguments: { to: 'a@example.com', subject: 's', textBody: 't' } })
  const send = fetchCalls.find((c) => c.url === 'https://api.postmarkapp.com/email')!
  assert.equal(send.headers.get('x-postmark-server-token'), 'pm-token')
  assert.deepEqual([(send.body as any).From, (send.body as any).MessageStream], ['ops@example.com', 'outbound'])
  await Promise.all([b.close(), p.close()])
})

test('a vendor release that moves a patched line fails loudly instead of falling back to env', () => {
  assert.throws(() => applyEdits('x.js', 'const k = process.env.KEY', [['MAILGUN_API_KEY', 'y', 1]]), /expected 1/)
})
