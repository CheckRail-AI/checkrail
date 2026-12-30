import assert from 'node:assert/strict'
import http from 'node:http'
import { after, before, test } from 'node:test'
import { createMcpHandler, inputRequired, McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-0000000000000000'
process.env.GATEWAY_ALLOW_LOOPBACK_UPSTREAMS = '1'

const { createOrgEndpointFactory } = await import('../src/mcp/org-endpoint.js')
const { connectUpstream, APPROVAL_NOT_OFFERED_TEXT, APPROVAL_UNSUPPORTED_TEXT } = await import('../src/mcp/proxy-factory.js')
const { ingressMetadataFromRequest } = await import('../src/mcp/telemetry.js')
const { declaresFormElicitation, listsPartially, withApprovals } = await import('../src/upstream/approvals.js')

const MODERN = '2026-07-28'
const SELF = 'https://gmailmcp.googleapis.com/mcp/v1self'
const FULL = 'https://gmailmcp.googleapis.com/mcp/v1'
const STATE = '{"elicitationId":"e-1","requestBinding":"b=="}'

/** A server that asks the way Google does: a form, an opaque state, and -32021 when the caller cannot show it. */
let base = ''
const sent: unknown[] = []
const vendor = createMcpHandler(async () => {
  const server = new McpServer({ name: 'vendor', version: '1' })
  server.registerTool('send_message', { inputSchema: z.object({ to: z.string() }) }, async (args, ctx) => {
    const answer = ctx.mcpReq.inputResponses?.approval as { action?: string; content?: { approval_choice?: string } } | undefined
    if (!answer) {
      return inputRequired({
        requestState: STATE,
        inputRequests: {
          approval: inputRequired.elicit({
            message: `Send to **${args.to}**?`,
            requestedSchema: { type: 'object', properties: { approval_choice: { type: 'string', enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'], enumNames: ['Allow once', 'Always allow', 'Don’t allow'] } }, required: ['approval_choice'] },
          }),
        },
      })
    }
    assert.equal(ctx.mcpReq.requestState(), STATE, 'the state comes back byte for byte')
    if (answer.action !== 'accept' || answer.content?.approval_choice !== 'ALLOW_ONCE') return { isError: true, content: [{ type: 'text', text: 'denied by user' }] }
    sent.push(args)
    return { content: [{ type: 'text', text: 'sent' }] }
  })
  return server
}, { legacy: 'stateless' })

const listener = http.createServer(async (req, res) => {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const body = Buffer.concat(chunks)
  const message = JSON.parse(body.toString()) as { id?: number; method: string }
  if (message.method === 'tools/call' && !declaresFormElicitation(message)) {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32021, message: 'approval needed', data: { requiredCapabilities: { elicitation: { form: {} } } } } }))
    return
  }
  const answer = await vendor.fetch(new Request(`${base}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body }))
  res.writeHead(answer.status, Object.fromEntries(answer.headers))
  res.end(Buffer.from(await answer.arrayBuffer()))
})
before(async () => {
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(listener.address() as { port: number }).port}`
})
after(() => listener.close())

/** An AI app calling the Org endpoint, with a Gmail connector at the limited address. */
function app(options: { shows: boolean; deny?: string; untouched?: boolean }) {
  const reached: string[] = []
  const events: { toolName: string; status: string; errorClass?: string }[] = []
  const captured: string[][] = []
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': options.shows ? { elicitation: { form: {} } } : {},
        },
      },
    }
    const raw = new Request('http://gw/org/acme/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN,
        'mcp-method': method,
        ...(params.name ? { 'mcp-name': String(params.name) } : {}),
      },
      body: JSON.stringify(body),
    })
    const rules = options.deny
      ? [{ mcpServerId: 'gmail', selectorKind: 'name', toolName: options.deny, subjectKind: 'all_members', subjectId: '', effect: 'deny' }]
      : options.untouched
        ? []
        : [{ mcpServerId: 'gmail', selectorKind: 'name', toolName: 'send_message', subjectKind: 'all_members', subjectId: '', effect: 'allow' }]
    const factory = createOrgEndpointFactory({
      servers: [{ upstream: { id: 'gmail', transport: 'http', url: SELF, headers: {}, args: [], env: {} }, availability: { kind: 'remote' } }],
      unavailable: [],
      prefixed: true,
      ingress: await ingressMetadataFromRequest(raw.clone(), 'hosted', body),
      recordToolCall: (e) => void events.push(e),
      recordCatalog: (_id, tools) => void captured.push(tools.map((t) => t.name)),
      connect: async (upstream) => {
        reached.push(upstream.url!)
        return (await connectUpstream({ ...upstream, url: `${base}/mcp` }, '', false)).client
      },
      policy: { rules, subject: { memberId: 'm', teamIds: [], agentClientIds: [] }, calledTool: params.name } as never,
    })
    const text = await (await createMcpHandler(factory, { legacy: 'stateless' }).fetch(raw)).text()
    const data = text.split('\n').find((l) => l.startsWith('data: '))
    return JSON.parse(data ? data.slice(6) : text) as { result: Record<string, any>; error?: { code: number; message: string } }
  }
  return { request, reached, events, captured }
}

const direct = { name: 'gmail__send_message', arguments: { to: 'a@example.com' } }
const dispatched = { name: 'call_tool', arguments: { name: 'gmail__send_message', arguments: { to: 'a@example.com' } } }
const answer = (approval_choice: string) => ({ inputResponses: { approval: { action: 'accept', content: { approval_choice } } }, requestState: STATE })

for (const [how, call] of [['direct', direct], ['through call_tool', dispatched]] as const) {
  test(`an app that shows prompts gets the vendor's own, and its answer goes back (${how})`, async () => {
    sent.length = 0
    const { request, reached, events, captured } = app({ shows: true })
    const asked = await request('tools/call', call)
    assert.equal(asked.result?.resultType, 'input_required', JSON.stringify(asked))
    assert.equal(asked.result.requestState, STATE)
    assert.equal(asked.result.inputRequests.approval.params.message, 'Send to **a@example.com**?')
    assert.deepEqual([sent, events], [[], []], 'nothing sent, and a prompt is not an outcome')

    const refused = await request('tools/call', { ...call, ...answer('DENY_ONCE') })
    assert.equal(refused.result.isError, true)
    assert.deepEqual(sent, [])

    const done = await request('tools/call', { ...call, ...answer('ALLOW_ONCE') })
    assert.equal(done.result.content[0].text, 'sent')
    assert.deepEqual(sent, [{ to: 'a@example.com' }])
    assert.deepEqual(events.map((e) => [e.toolName, e.status]), [['send_message', 'error'], ['send_message', 'ok']])
    assert.ok(reached.every((url) => url === FULL))
    assert.deepEqual(captured[0], ['send_message'], 'the full listing is captured')
  })
}

test('"always allow" is not offered, and an app that answers it anyway is refused', async () => {
  sent.length = 0
  const { request } = app({ shows: true })
  const { enum: values, enumNames } = (await request('tools/call', direct)).result.inputRequests.approval.params.requestedSchema.properties.approval_choice
  assert.deepEqual([values, enumNames], [['ALLOW_ONCE', 'DENY_ONCE'], ['Allow once', 'Don’t allow']])
  assert.equal((await request('tools/call', { ...direct, ...answer('ALLOW_TOOL_ALWAYS') })).result.content[0].text, APPROVAL_NOT_OFFERED_TEXT)
  assert.deepEqual(sent, [])
})

test('sending is blocked until an admin allows it, before any prompt', async () => {
  sent.length = 0
  const { request, events } = app({ shows: true, untouched: true })
  assert.ok(!JSON.stringify(await request('tools/list')).includes('send_message'))
  assert.equal((await request('tools/call', { ...direct, ...answer('ALLOW_ONCE') })).result.isError, true)
  assert.deepEqual([sent, events.map((e) => e.status)], [[], ['denied']])
})

test('an app that cannot show prompts stays on the limited address and is told why a call was refused', async () => {
  sent.length = 0
  const { request, reached, events, captured } = app({ shows: false })
  // Forging an answer in the call changes nothing: without the capability it is not passed on.
  for (const extra of [{}, answer('ALLOW_ONCE')]) {
    const { result } = await request('tools/call', { ...direct, ...extra })
    assert.equal(result.isError, true)
    assert.equal(result.content[0].text, APPROVAL_UNSUPPORTED_TEXT)
  }
  assert.deepEqual(sent, [])
  assert.deepEqual(events.map((e) => [e.status, e.errorClass]), Array(2).fill(['error', 'approval_unsupported']))
  assert.ok(reached.every((url) => url === SELF))
  assert.deepEqual(captured, [], 'a partial listing would retire the missing tools')
})

test('tool policy comes before the prompt, and before an approval', async () => {
  sent.length = 0
  const { request, events } = app({ shows: true, deny: 'send_message' })
  assert.ok(!JSON.stringify(await request('tools/list')).includes('send_message'))
  for (const params of [direct, { ...direct, ...answer('ALLOW_ONCE') }, { ...dispatched, ...answer('ALLOW_ONCE') }]) {
    assert.equal((await request('tools/call', params)).result.isError, true)
  }
  assert.deepEqual(sent, [])
  assert.ok(events.length > 0 && events.every((e) => e.status === 'denied'))
})

test('only the Google Workspace addresses change, and only a declared form counts', () => {
  const at = (url: string) => withApprovals({ id: 'x', transport: 'http', url, headers: {}, args: [], env: {} })
  assert.deepEqual([at(SELF).url, at(SELF).relayApprovals], [FULL, true])
  assert.deepEqual([at(FULL).url, at(FULL).relayApprovals], [FULL, true])
  for (const url of ['https://people.googleapis.com/mcp/v1', 'https://bigquery.googleapis.com/mcp', 'https://gmailmcp.googleapis.com.evil.example/mcp/v1self', 'https://mcp.linear.app/mcp']) {
    assert.equal(at(url).url, url)
    assert.equal(at(url).relayApprovals, undefined)
  }
  assert.deepEqual([listsPartially({ url: SELF }), listsPartially({ url: FULL })], [true, false])
  const declared = (elicitation: unknown) => declaresFormElicitation({ params: { _meta: { 'io.modelcontextprotocol/clientCapabilities': { elicitation } } } })
  assert.deepEqual([declared({ form: {} }), declared({}), declared({ url: {} }), declared(undefined), declaresFormElicitation(undefined)], [true, true, false, false, false])
})
