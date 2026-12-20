import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { createMcpHandler, isLegacyRequest, McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { normalizeMcpResponse } from '../src/mcp/ingress.js'

test('isLegacyRequest classifies 2025-era initialize as legacy', async () => {
  const request = new Request('http://localhost/mock', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    }),
  })
  assert.equal(await isLegacyRequest(request), true)
})

test('isLegacyRequest treats modern envelope traffic as non-legacy', async () => {
  const request = new Request('http://localhost/mock', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/list',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  })
  assert.equal(await isLegacyRequest(request), false)
})

test('createMcpHandler serves tools/list through legacy stateless fallback', async () => {
  const port = await new Promise<number>((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        method?: string
        id?: number
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202)
        res.end()
        return
      }
      const result =
        body.method === 'initialize'
          ? {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock', version: '1' },
            }
          : { tools: [{ name: 'echo', description: 'echo' }] }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result }))
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      assert.ok(address && typeof address === 'object')
      resolve(address.port)
      server.unref()
    })
  })

  const handler = createMcpHandler(
    async () => {
      const server = new McpServer({ name: 'fixture', version: '1.0.0' })
      server.registerTool(
        'echo',
        { description: 'echo', inputSchema: z.object({}) },
        async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      )
      return server
    },
    { legacy: 'stateless' },
  )

  const request = new Request('http://localhost/mock', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    }),
  })

  const response = await normalizeMcpResponse(await handler.fetch(request))
  const body = (await response.json()) as { result?: { tools?: unknown[] } }
  assert.ok(body.result?.tools && body.result.tools.length > 0)
})

test('normalizeMcpResponse returns an unread Response when SSE has no data line', async () => {
  const sseWithoutData = new Response(': keepalive\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
  const normalized = await normalizeMcpResponse(sseWithoutData)
  assert.equal(normalized.bodyUsed, false)
  assert.equal(await normalized.text(), ': keepalive\n\n')
})
