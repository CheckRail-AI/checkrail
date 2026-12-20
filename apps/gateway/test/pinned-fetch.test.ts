import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { fetch as undiciFetch } from 'undici'
import { createPinnedDispatcher } from '../src/upstream/pinned-fetch.js'

test('createPinnedDispatcher connects to the pinned address, not a fresh DNS lookup', async () => {
  const server = http.createServer((_req, res) => res.end('pinned'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }

  try {
    // This hostname does not resolve in real DNS at all — if the dispatcher fell
    // back to a live lookup instead of using the pinned address, the request
    // would fail with ENOTFOUND rather than reaching the local server.
    const dispatcher = createPinnedDispatcher('does-not-resolve.invalid', {
      address: '127.0.0.1',
      family: 4,
    })
    const res = await undiciFetch(`http://does-not-resolve.invalid:${port}/`, { dispatcher })
    assert.equal(await res.text(), 'pinned')
  } finally {
    server.close()
  }
})
