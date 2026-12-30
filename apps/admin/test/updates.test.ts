import { strict as assert } from 'node:assert'
import { it, mock } from 'node:test'
import { loadUpdates, saveUpdateCheck } from '../src/lib/updates.js'

it('shares one request, and drops an answer that is older than a save', async () => {
  Object.assign(globalThis, { window: new EventTarget(), document: { querySelector: () => null } })
  const gets: ((enabled: boolean) => void)[] = []
  mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) =>
    init.method === 'PATCH'
      ? Promise.resolve(Response.json({ enabled: false }))
      : new Promise((resolve) => gets.push((enabled) => resolve(Response.json({ enabled })))),
  )

  const early = [loadUpdates(), loadUpdates()]
  assert.equal(gets.length, 1)
  await saveUpdateCheck(false)

  const late = loadUpdates()
  assert.equal(gets.length, 2, 'asks again instead of joining the old request')
  gets[0]!(true)
  assert.deepEqual(await Promise.all(early), [null, null])
  gets[1]!(false)
  assert.equal((await late)?.enabled, false)
})
