import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

process.env.DATABASE_URL ??= 'postgresql://unused:unused@localhost:5432/unused'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret-0000000000000000'

const { buildApp } = await import('../src/app.js')

// A wrong path to version.txt reads as null, which nothing else would notice.
test('GET /health/detail names the release', async () => {
  const res = await buildApp().request('/health/detail')
  assert.equal(res.status, 200)
  const released = readFileSync(new URL('../../../version.txt', import.meta.url), 'utf8').trim()
  assert.equal(((await res.json()) as { version: string }).version, released)
})
