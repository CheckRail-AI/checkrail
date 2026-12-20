import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeJwt, decodeProtectedHeader } from 'jose'
import { connectorHostHeaders, GATEWAY_TOKEN_HEADER, GATEWAY_TOKEN_TYP } from '../src/upstream/connector-host.js'

const config = { origin: 'https://connectors.example.test', secret: 'x'.repeat(32) }

test('only connector-host upstreams get a gateway token', async () => {
  assert.deepEqual(await connectorHostHeaders(new URL('https://mcp.example.com/mcp'), config), {})
  assert.deepEqual(await connectorHostHeaders(new URL('https://connectors.example.test.evil.com/mailjet/mcp'), config), {})
  assert.deepEqual(await connectorHostHeaders(new URL('https://connectors.example.test/mailjet/mcp'), {}), {})

  const token = (await connectorHostHeaders(new URL('https://connectors.example.test/mailjet/mcp'), config))[GATEWAY_TOKEN_HEADER]!
  assert.equal(decodeProtectedHeader(token).typ, GATEWAY_TOKEN_TYP)
  assert.equal(decodeJwt(token).aud, config.origin)
})
