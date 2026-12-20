import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'
process.env.BLOB_BACKEND = 'postgres'

const { copyBlob, readBlob, resetBlobStoreForTests, writeBlob } = await import(
  '../src/lib/blob-store.js'
)
const { prismaBase } = await import('../src/db.js')

const prefix = `test-${process.pid}/`
let dbAvailable = true

describe('postgres blob store (requires migrated Postgres)', () => {
  before(async () => {
    try {
      await prismaBase.$queryRaw`SELECT 1 FROM "blob" LIMIT 0`
    } catch {
      dbAvailable = false
    }
  })

  after(async () => {
    if (dbAvailable) await prismaBase.blob.deleteMany({ where: { key: { startsWith: prefix } } })
  })

  it('round-trips, overwrites, and copies bytes', async (t) => {
    if (!dbAvailable) return t.skip('no migrated Postgres')
    resetBlobStoreForTests()
    const src = `${prefix}staging/a.zip`
    const dest = `${prefix}skill-packs/a.zip`
    await writeBlob(src, Buffer.from('first'))
    await writeBlob(src, Buffer.from('promoted'))
    assert.equal((await readBlob(src)).toString('utf8'), 'promoted')

    await writeBlob(dest, Buffer.from('stale'))
    await copyBlob(src, dest)
    assert.equal((await readBlob(dest)).toString('utf8'), 'promoted')
  })

  it('throws on missing keys and unsafe keys', async (t) => {
    if (!dbAvailable) return t.skip('no migrated Postgres')
    resetBlobStoreForTests()
    await assert.rejects(() => readBlob(`${prefix}missing.zip`), /blob not found/)
    await assert.rejects(() => copyBlob(`${prefix}missing.zip`, `${prefix}x.zip`), /blob not found/)
    await assert.rejects(() => writeBlob('../escape.zip', Buffer.from('nope')), /invalid blob key/)
  })
})
