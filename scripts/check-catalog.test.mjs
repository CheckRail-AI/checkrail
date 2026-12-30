import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { check, probe, report } from './check-catalog.mjs'

const INIT = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'x', version: '1' } } })
const JSON_TYPE = { 'content-type': 'application/json' }
let base
let flaky = 0
const seen = []
const server = createServer((req, res) => {
  seen.push(req.headers)
  const status = Number(req.url.slice(1))
  if (status) return res.writeHead(status, status === 308 ? { location: 'https://new.example/mcp' } : {}).end()
  if (req.url === '/json') return res.writeHead(200, JSON_TYPE).end(INIT)
  // Held open after the answer, as streaming servers may do.
  if (req.url === '/stream') return res.writeHead(200, { 'content-type': 'Text/Event-Stream; charset=utf-8' }).write(`event: message\ndata: ${INIT}\n\n`)
  if (req.url === '/html') return res.writeHead(200, { 'content-type': 'text/html' }).end('<html>domain for sale</html>')
  if (req.url === '/rpc-error') return res.writeHead(200, JSON_TYPE).end('{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"server retired"}}')
  if (req.url === '/bot-wall') return res.writeHead(403, { 'cf-mitigated': 'challenge' }).end()
  if (req.url === '/flaky') return res.writeHead(++flaky < 3 ? 503 : 401).end()
  req.socket.destroy()
})
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => {
  server.closeAllConnections()
  server.close()
})
const entry = (path, signIn = 'dcr', transport = 'http') => ({ slug: 'acme', name: 'Acme', url: `${base}${path}`, signIn, transport })

test('a sign-in challenge or an MCP answer is healthy, and no credentials are sent', async () => {
  for (const [path, signIn, transport] of [
    ['/401', 'dcr'], ['/401', 'org_app'], ['/401', 'headers'], ['/403', 'headers'],
    ['/json', 'none'], ['/stream', 'none'], ['/json', 'dcr'], ['/stream', 'none', 'sse'], ['/401', 'dcr', 'sse'],
  ]) {
    const result = await probe(entry(path, signIn, transport))
    assert.equal(result.ok, true, `${path} ${signIn}: ${result.detail}`)
  }
  assert.ok(seen.every((headers) => !headers.authorization && !headers['x-api-key'] && !headers.cookie))
})

test('says why an address failed', async () => {
  for (const [path, signIn, why, transport] of [
    ['/401', 'none', /now asks for sign-in/],
    ['/403', 'dcr', /HTTP 403.*blocking/],
    ['/bot-wall', 'headers', /HTTP 403.*blocking/],
    ['/404', 'dcr', /nothing at this address/],
    ['/410', 'dcr', /nothing at this address/],
    ['/405', 'dcr', /HTTP 405/],
    ['/308', 'dcr', /https:\/\/new\.example\/mcp/],
    ['/html', 'none', /not an MCP answer/],
    ['/html', 'none', /not an event stream/, 'sse'],
    ['/rpc-error', 'none', /server retired/],
  ]) {
    const result = await probe(entry(path, signIn, transport))
    assert.equal(result.ok, false, path)
    assert.ok(!result.retry, `${path} will not fix itself`)
    assert.match(result.detail, why)
  }
})

test('a brief outage is retried; a lasting one is reported with the number of tries', async () => {
  assert.equal((await check(entry('/flaky'), { waits: [0, 0] })).ok, true)
  for (const [path, why] of [['/503', /HTTP 503.*after 3 tries/], ['/429', /HTTP 429.*after 3 tries/], ['/drop', /could not connect.*after 3 tries/]]) {
    const result = await check(entry(path), { waits: [0, 0] })
    assert.equal(result.ok, false)
    assert.match(result.detail, why)
  }
  const allAddressesFail = async () => { throw new TypeError('fetch failed', { cause: new AggregateError([Object.assign(new Error('x'), { code: 'ECONNREFUSED' })]) }) }
  assert.match((await probe(entry('/x'), allAddressesFail)).detail, /could not connect: ECONNREFUSED/)
  const timeout = async () => { throw new DOMException('timed out', 'TimeoutError') }
  assert.match((await check(entry('/x'), { fetchFn: timeout, waits: [0] })).detail, /no answer within 10s, after 2 tries/)
})

test('the report names every failing entry, and vendor text cannot break out of it', () => {
  const { failed, log, annotations, summary } = report([
    { slug: 'fine', name: 'Fine', url: 'https://fine.example/mcp', ok: true, detail: 'asks for sign-in (HTTP 401)' },
    { slug: 'gone', name: 'Gone', url: 'https://gone.example/mcp', ok: false, detail: 'nothing at this address (HTTP 404)' },
    { slug: 'evil', name: 'Evil', url: 'https://evil.example/mcp', ok: false, detail: 'refused: a|b\n::error::<img>' },
  ], ['mailjet'])
  assert.deepEqual(failed.map((r) => r.slug), ['gone', 'evil'])
  for (const text of [log, annotations.join('\n'), summary]) {
    assert.match(text, /gone.*HTTP 404/)
    assert.match(text, /evil.*refused/)
    assert.doesNotMatch(text, /^::error::/m)
  }
  assert.match(log, /1 of 3 catalog addresses/)
  assert.match(log, /connector-host serves them: mailjet/)
  assert.doesNotMatch(summary, /a\|b|<img>/)
})
