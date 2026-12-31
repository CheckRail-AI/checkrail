import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { apiFetch, prefetch } from '../src/lib/api.js'
import { PAGE_DATA } from '../src/lib/page-data.js'

describe('prefetch', () => {
  let calls: string[] = []
  let now = 1_000_000
  let status = 200
  beforeEach(() => {
    calls = []
    status = 200
    now += 60_000
    Object.assign(globalThis, { document: { querySelector: () => null }, window: globalThis })
    mock.method(Date, 'now', () => now)
    mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      calls.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`)
      return Response.json({ n: calls.length }, { status })
    })
  })

  afterEach(() => mock.restoreAll())

  it('hands the answer to the next read, once', async () => {
    prefetch(['/v1/a'])
    prefetch(['/v1/a'])
    assert.deepEqual(await apiFetch('/v1/a'), { n: 1 })
    assert.deepEqual(await apiFetch('/v1/a'), { n: 2 })
  })

  it('never serves an answer older than 5 seconds, or older than a write', async () => {
    prefetch(['/v1/a'])
    now += 5000
    assert.deepEqual(await apiFetch('/v1/a'), { n: 2 })
    prefetch(['/v1/a'])
    await apiFetch('/v1/b', { method: 'POST' })
    await apiFetch('/v1/a')
    assert.deepEqual(calls.slice(2), ['GET /v1/a', 'POST /v1/b', 'GET /v1/a'])
  })

  it('passes a refusal on to the page, and respects its abort signal', async () => {
    status = 403
    prefetch(['/v1/a'])
    await assert.rejects(apiFetch('/v1/a'), { status: 403 })
    status = 200
    prefetch(['/v1/a'])
    await assert.rejects(apiFetch('/v1/a', { signal: AbortSignal.abort() }), { name: 'AbortError' })
    status = 500
    now += 60_000
    prefetch(['/v1/a'])
    const ac = new AbortController()
    const read = apiFetch('/v1/a', { signal: ac.signal })
    ac.abort()
    await assert.rejects(read, { name: 'AbortError' }, 'not the 500 behind it')
  })

  it('lists only paths their page asks for', () => {
    for (const [page, paths] of Object.entries(PAGE_DATA)) {
      const source = readFileSync(new URL(`../src/app/(dashboard)${page === '/' ? '' : page}/page.tsx`, import.meta.url), 'utf8')
      for (const path of paths) assert.ok(source.includes(path.split('?')[0]!), `${page} does not ask for ${path}`)
    }
  })
})
