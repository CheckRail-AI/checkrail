#!/usr/bin/env node
/**
 * Fake third-party MCP server with its own OAuth AS, for the credential broker
 * smoke: RFC 9728 + RFC 8414 discovery, auto-approving authorize, token
 * endpoint (PKCE, client_secret_basic, rotating refresh tokens), RFC 7009
 * revocation, RFC 7591 registration, and an MCP endpoint that demands its own
 * access token. GET /__state shows what happened (for the smoke only).
 *
 * usage: mock-oauth-upstream.mjs <port> [clientId] [clientSecret]
 */
import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'

const port = Number(process.argv[2] ?? 0)
const clientId = process.argv[3] ?? 'mock-client'
const clientSecret = process.argv[4] ?? 'mock-secret'
if (!port) {
  console.error('usage: mock-oauth-upstream.mjs <port> [clientId] [clientSecret]')
  process.exit(1)
}
const base = `http://127.0.0.1:${port}`
const codes = new Map()
const state = { access: new Set(), refresh: new Set(), issued: [], revoked: [], authorizeRequests: [], mcpAuth: [] }
const token = (prefix) => `${prefix}-${randomBytes(12).toString('hex')}`
const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))

function clientOk(req, params) {
  const basic = req.headers.authorization?.startsWith('Basic ')
    ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString().split(':').map(decodeURIComponent)
    : [params.get('client_id'), params.get('client_secret')]
  return basic[0] === clientId && basic[1] === clientSecret
}

function issue() {
  const access = token('upstream-access')
  const refresh = token('upstream-refresh')
  state.access.add(access)
  state.refresh.add(refresh)
  state.issued.push({ access, refresh })
  return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600, scope: 'repo' }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', base)
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString()

  if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
    return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] })
  }
  if (url.pathname === '/.well-known/oauth-authorization-server') {
    return json(res, 200, {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      revocation_endpoint: `${base}/revoke`,
      registration_endpoint: `${base}/register`,
      code_challenge_methods_supported: ['S256'],
    })
  }
  if (url.pathname === '/authorize') {
    const p = url.searchParams
    state.authorizeRequests.push(Object.fromEntries(p))
    const code = token('code')
    codes.set(code, { challenge: p.get('code_challenge'), redirectUri: p.get('redirect_uri') })
    const back = new URL(p.get('redirect_uri'))
    back.searchParams.set('code', code)
    back.searchParams.set('state', p.get('state') ?? '')
    return res.writeHead(302, { location: back.toString() }).end()
  }
  if (url.pathname === '/token' && req.method === 'POST') {
    const p = new URLSearchParams(raw)
    if (!clientOk(req, p)) return json(res, 401, { error: 'invalid_client' })
    if (p.get('grant_type') === 'authorization_code') {
      const entry = codes.get(p.get('code'))
      codes.delete(p.get('code'))
      const challenge = createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url')
      if (!entry || entry.challenge !== challenge || entry.redirectUri !== p.get('redirect_uri')) return json(res, 400, { error: 'invalid_grant' })
      return json(res, 200, issue())
    }
    if (p.get('grant_type') === 'refresh_token' && state.refresh.delete(p.get('refresh_token'))) return json(res, 200, issue())
    return json(res, 400, { error: 'invalid_grant' })
  }
  if (url.pathname === '/revoke' && req.method === 'POST') {
    const p = new URLSearchParams(raw)
    if (!clientOk(req, p)) return json(res, 401, { error: 'invalid_client' })
    state.revoked.push(p.get('token'))
    state.access.delete(p.get('token'))
    state.refresh.delete(p.get('token'))
    return res.writeHead(200).end()
  }
  if (url.pathname === '/register' && req.method === 'POST') {
    return json(res, 201, { client_id: clientId, client_secret: clientSecret })
  }
  if (url.pathname === '/__state') {
    return json(res, 200, { issued: state.issued, revoked: state.revoked, authorizeRequests: state.authorizeRequests, mcpAuth: state.mcpAuth })
  }
  if (url.pathname === '/mcp' && req.method === 'POST') {
    const bearer = req.headers.authorization?.replace(/^Bearer /, '')
    state.mcpAuth.push(bearer ? 'bearer' : 'none')
    if (!bearer || !state.access.has(bearer)) return res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` }).end()
    const body = JSON.parse(raw)
    if (String(body.method).startsWith('notifications/')) return res.writeHead(202).end()
    const result =
      body.method === 'initialize'
        ? { protocolVersion: body.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock-github', version: '1' } }
        : body.method === 'tools/call'
          ? { content: [{ type: 'text', text: 'issue created' }] }
          : { tools: [{ name: 'create_issue', description: 'Create an issue', inputSchema: { type: 'object' } }] }
    return json(res, 200, { jsonrpc: '2.0', id: body.id ?? null, result })
  }
  res.writeHead(404).end()
})

server.listen(port, process.env.MOCK_BIND ?? '127.0.0.1')
