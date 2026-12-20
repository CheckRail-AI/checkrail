#!/usr/bin/env node
/** Minimal HTTP MCP upstream for task 08 smoke — JSON-RPC over POST /. */
import { readFileSync } from 'node:fs'
import http from 'node:http'

const port = Number(process.argv[2] ?? 0)
if (!port) {
  console.error('usage: mock-http-mcp.mjs <port>')
  process.exit(1)
}

// MOCK_DESCRIPTION_FILE: read echo's description per request, so a smoke can
// edit an upstream tool mid-run and expect a tool catalog change (ADR-0015).
function echoDescription() {
  const file = process.env.MOCK_DESCRIPTION_FILE
  if (!file) return 'echo'
  try {
    return readFileSync(file, 'utf8').trim() || 'echo'
  } catch {
    return 'echo'
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405)
    res.end()
    return
  }
  // MOCK_REQUIRE_AUTH: answer 401 unless the Authorization header is exactly this (shared-header connectors).
  if (process.env.MOCK_REQUIRE_AUTH && req.headers.authorization !== process.env.MOCK_REQUIRE_AUTH) {
    res.writeHead(401)
    res.end()
    return
  }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  const id = body.id ?? null
  const method = body.method ?? ''

  // Notifications carry no id and expect no result.
  if (method.startsWith('notifications/')) {
    res.writeHead(202)
    res.end()
    return
  }

  const result =
    method === 'initialize'
      ? {
          // The gateway drives a real MCP client, which validates this result
          // and fails the whole request if any of the three is missing.
          protocolVersion: body.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-http-mcp', version: '0.0.0' },
        }
      : method === 'tools/call'
        ? { content: [{ type: 'text', text: 'ok' }] }
        : { tools: [{ name: 'echo', description: echoDescription(), inputSchema: { type: 'object' } }] }
  const payload = JSON.stringify({ jsonrpc: '2.0', id, result })
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(payload)
})

// Loopback by default — the mock is only ever dialled from this machine. A
// gateway running elsewhere (e.g. as a container on a Docker network)
// needs it on 0.0.0.0 to be reachable at all: MOCK_BIND=0.0.0.0.
server.listen(port, process.env.MOCK_BIND ?? '127.0.0.1')
