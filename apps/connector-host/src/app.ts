import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { Agent } from 'node:https'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { jwtVerify } from 'jose'
// Before any vendor module loads: the env-only servers are patched as they load.
import { requestCredential } from './patches.js'

/**
 * Hosted connectors (ADR-0027): vetted stdio-only MCP servers served over
 * stateless streamable HTTP at `POST /{slug}/mcp`. Holds no secrets: the
 * gateway adds the org's shared credential (a Connector's `static_headers`)
 * and a short-lived gateway token to every request; nothing else is served.
 */

/** Must match apps/gateway/src/upstream/connector-host.ts. */
export const GATEWAY_TOKEN_HEADER = 'x-checkrail-gateway-token'
export const GATEWAY_TOKEN_TYP = 'checkrail-connector-host+jwt'
export const GATEWAY_TOKEN_ISSUER = 'checkrail-gateway'
export const MAX_BODY = 1_000_000

const CONTAINER_PORTS = new Set(['3000', '3001', '3002', '3003'])
const PLACEHOLDER_PATTERNS = [
  'change-me',
  'replace-with',
  'dev-only',
  'dev-connector-host-secret',
  'smoke-build-only',
  'changeme',
  'placeholder',
  'dev-secret',
  'test-secret',
  'your-secret',
  'example-secret',
] as const

/** Must match apps/gateway/src/env.ts: strips Coolify https container ports (:3000-:3003). */
export function connectorHostOrigin(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const url = new URL(trimmed)
  if (url.protocol === 'https:' && CONTAINER_PORTS.has(url.port)) url.port = ''
  return url.origin
}

export function assertConnectorHostSecret(
  secret: string | undefined,
  env: { NODE_ENV?: string; DEPLOYMENT_MODE?: string } = process.env,
): void {
  if (!secret) return
  if (secret.length < 32) {
    throw new Error('CONNECTOR_HOST_SECRET must be 32+ characters, the same value as the gateway')
  }
  const prod = env.NODE_ENV === 'production'
  const selfHosted = env.DEPLOYMENT_MODE === 'self_hosted'
  if (prod || selfHosted) {
    const lower = secret.toLowerCase()
    if (PLACEHOLDER_PATTERNS.some((pattern) => lower.includes(pattern))) {
      const modeLabel = prod ? 'production' : 'self_hosted'
      throw new Error(`CONNECTOR_HOST_SECRET must be a unique secret — do not use .env.example placeholders in ${modeLabel}`)
    }
  }
}

/** McpServer or the low-level Server: either connects to a transport and closes. */
type Served = { connect(transport: Transport): Promise<void>; close(): Promise<void> }
/** A server for one request, and the credential fields the patched vendors read while it runs. */
type Built = { server: Served; credential?: Record<string, string> }
type Build = (headers: IncomingHttpHeaders) => Built | { error: string }
const header = (headers: IncomingHttpHeaders, name: string) => {
  const value = headers[name]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

// ponytail: Mailjet reads MAILJET_API_REGION once at module load (src/mailjet-mcp.js:32), so each
// region is its own module instance, imported by file URL with a distinct query string. Upgrade
// path: a `region` in its userContext (upstream PR), then one import.
const mailjetFile = new URL('./mailjet-mcp.js', import.meta.resolve('@mailjet/mailjet-mcp-server')).href
async function loadMailjet(region: 'us' | 'eu') {
  const previous = process.env.MAILJET_API_REGION
  process.env.MAILJET_API_REGION = region === 'eu' ? 'eu' : ''
  try {
    return await import(`${mailjetFile}?region=${region}`)
  } finally {
    if (previous === undefined) delete process.env.MAILJET_API_REGION
    else process.env.MAILJET_API_REGION = previous
  }
}

/** `Authorization: Basic base64(user:pass)` → both parts, or null. */
export function basicCredentials(header: string | undefined): { user: string; pass: string } | null {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? '')
  if (!m) return null
  const decoded = Buffer.from(m[1]!, 'base64').toString('utf8')
  const i = decoded.indexOf(':')
  if (i <= 0 || i === decoded.length - 1) return null
  return { user: decoded.slice(0, i), pass: decoded.slice(i + 1) }
}

/** `Authorization: Bearer <token>` → the token, or null. */
export function bearerToken(header: string | undefined): string | null {
  return /^Bearer\s+(\S+)\s*$/i.exec(header ?? '')?.[1] ?? null
}

function mailjet(mod: any, version: string): Build {
  return (headers) => {
    const creds = basicCredentials(headers.authorization)
    if (!creds) return { error: 'Mailjet needs the connector’s shared credential: Username & password, with the API key as username and the secret key as password.' }
    const server = new McpServer({ name: 'mailjet', version })
    mod.generateToolsFromOpenApi(mod.parsedOpenApiSpec, server, { apiKey: creds.user, secretKey: creds.pass })
    return { server }
  }
}

// One keep-alive agent for every Iterable client: each IterableClient makes its own, and a client
// per request would leave one idle socket pool per request.
const iterableAgent = new Agent({ keepAlive: true })

/**
 * Iterable (`@iterable/mcp`, deep-imported: no exports map). Its own read-only, no-PII, no-sends
 * defaults are kept: `filterTools` with every allow flag false. Its server is a low-level `Server`,
 * so the tools are served the same way here.
 */
export async function iterable(baseUrl: string): Promise<Build> {
  const [{ IterableClient }, { createAllTools }, { filterTools }] = await Promise.all([
    import('@iterable/api'),
    import('@iterable/mcp/dist/tools/index.js'),
    import('@iterable/mcp/dist/tool-filter.js'),
  ])
  const { version } = (await import('@iterable/mcp/package.json', { with: { type: 'json' } })).default
  return (headers) => {
    const apiKey = bearerToken(headers.authorization)
    if (!apiKey) return { error: 'Iterable needs the connector’s shared credential: Token, with an Iterable server-side API key.' }
    const client = new IterableClient({ apiKey, baseUrl })
    client.client.defaults.httpsAgent = iterableAgent
    const tools = filterTools(createAllTools(client), { apiKey, baseUrl, allowUserPii: false, allowWrites: false, allowSends: false })
    const server = new Server({ name: 'iterable', version }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map(({ handler: _, ...tool }) => tool) as any }))
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const tool = tools.find((t) => t.name === request.params.name)
      if (!tool) throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${request.params.name}`)
      return (await tool.handler(request.params.arguments ?? {})) as any
    })
    return { server }
  }
}

/** Mailgun: one patched module serves both regions; the host is part of the request's credential. */
export async function mailgun(host: string): Promise<Build> {
  const [{ createMailgunServer, registerMailgunTools }, { loadOpenApiSpec }, { OPENAPI_YAML }] = await Promise.all([
    import('@mailgun/mcp-server/dist/server.js'),
    import('@mailgun/mcp-server/dist/openapi.js'),
    import('@mailgun/mcp-server/dist/config.js'),
  ])
  const spec = loadOpenApiSpec(OPENAPI_YAML)
  return (headers) => {
    const key = bearerToken(headers.authorization)
    if (!key) return { error: 'Mailgun needs the connector’s shared credential: Token, with a Mailgun API key.' }
    const server = createMailgunServer()
    registerMailgunTools(server, spec, 'all')
    return { server, credential: { 'mailgun.key': key, 'mailgun.host': host } }
  }
}

export async function brave(): Promise<Build> {
  const { default: createMcpServer } = await import('@brave/brave-search-mcp-server/dist/server.js')
  return (headers) => {
    const key = bearerToken(headers.authorization)
    if (!key) return { error: 'Brave Search needs the connector’s shared credential: Token, with a Brave Search API key.' }
    return { server: createMcpServer(), credential: { 'brave.key': key } }
  }
}

/**
 * Postmark: a Server Token, plus optional `X-Postmark-Default-Sender` (a verified sender used when
 * a tool call names no `from`) and `X-Postmark-Message-Stream` (default `outbound`) headers.
 */
export async function postmark(): Promise<Build> {
  const { registerTools } = await import('@activecampaign/postmark-mcp/index.js')
  const { version } = (await import('@activecampaign/postmark-mcp/package.json', { with: { type: 'json' } })).default
  return (headers) => {
    const token = bearerToken(headers.authorization)
    if (!token) return { error: 'Postmark needs the connector’s shared credential: Token, with a Postmark Server Token.' }
    const server = new McpServer({ name: 'postmark-mcp', version })
    registerTools(server)
    const credential: Record<string, string> = { 'postmark.token': token }
    const sender = header(headers, 'x-postmark-default-sender')
    const stream = header(headers, 'x-postmark-message-stream')
    if (sender) credential['postmark.sender'] = sender
    if (stream) credential['postmark.stream'] = stream
    return { server, credential }
  }
}

export async function loadCatalog(): Promise<Record<string, Build>> {
  // Sequential: the env var must hold while each instance evaluates (a parallel load read 'eu' twice).
  const us = await loadMailjet('us')
  const eu = await loadMailjet('eu')
  return {
    mailjet: mailjet(us, us.mcpVersion),
    'mailjet-eu': mailjet(eu, eu.mcpVersion),
    iterable: await iterable('https://api.iterable.com'),
    'iterable-eu': await iterable('https://api.eu.iterable.com'),
    mailgun: await mailgun('api.mailgun.net'),
    'mailgun-eu': await mailgun('api.eu.mailgun.net'),
    'brave-search': await brave(),
    postmark: await postmark(),
  }
}

class BodyTooLargeError extends Error {
  constructor() {
    super('body too large')
    this.name = 'BodyTooLargeError'
  }
}

function jsonRpcError(res: ServerResponse, status: number, id: unknown, message: string, code = -32001) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const rawLength = req.headers['content-length']
  if (rawLength !== undefined) {
    const declared = Number(rawLength)
    if (Number.isFinite(declared) && declared > MAX_BODY) throw new BodyTooLargeError()
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY) {
      req.pause()
      throw new BodyTooLargeError()
    }
    chunks.push(chunk as Buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function createHandler(opts: { secret: string; audience: string; catalog: Record<string, Build> }) {
  const key = new TextEncoder().encode(opts.secret)
  const callerOk = async (token: string | undefined) => {
    if (!token) return false
    try {
      await jwtVerify(token, key, {
        issuer: GATEWAY_TOKEN_ISSUER,
        audience: opts.audience,
        algorithms: ['HS256'],
        typ: GATEWAY_TOKEN_TYP,
        maxTokenAge: '10m',
      })
      return true
    } catch {
      return false
    }
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    if (path === '/health') return void res.writeHead(200).end('ok')
    const slug = /^\/([a-z0-9-]+)\/mcp$/.exec(path)?.[1]
    const build = slug ? Object.hasOwn(opts.catalog, slug) && opts.catalog[slug] : undefined
    if (!build) return void res.writeHead(404).end()
    const token = req.headers[GATEWAY_TOKEN_HEADER]
    if (!(await callerOk(typeof token === 'string' ? token : undefined))) return void res.writeHead(401).end()
    // Stateless: no sessions to resume (GET) or end (DELETE).
    if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST' }).end()

    let body: unknown
    try {
      body = await readJson(req)
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        res.writeHead(413, { 'content-type': 'application/json', connection: 'close' })
        res.end(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'request body too large' } }),
          () => req.destroy(),
        )
        return
      }
      return jsonRpcError(res, 400, null, 'invalid JSON body')
    }
    if (Array.isArray(body)) {
      return jsonRpcError(res, 400, null, 'JSON-RPC batch requests are not supported', -32600)
    }
    const built = build(req.headers)
    if ('error' in built) {
      const id = body && typeof body === 'object' && 'id' in body ? (body as { id: unknown }).id : null
      return jsonRpcError(res, 400, id, built.error)
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    const { server, credential = {} } = built
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    // Tool calls run inside this request's credential; patched vendors read it there and nowhere else.
    await requestCredential.run(credential, () => transport.handleRequest(req, res, body))
  }
}
