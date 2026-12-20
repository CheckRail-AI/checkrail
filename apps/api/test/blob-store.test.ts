import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import {
  copyBlob,
  readBlob,
  resetBlobStoreForTests,
  signBlobDownloadToken,
  verifyBlobDownloadToken,
  writeBlob,
} from '../src/lib/blob-store.js'

process.env.BLOB_BACKEND = 'local'
process.env.BLOB_SIGNING_SECRET = 'test-blob-secret'
process.env.BLOB_LOCAL_ROOT = `/tmp/mcpe-blob-test-${process.pid}`

describe('blob store', () => {
  it('signs and verifies download tokens', () => {
    const token = signBlobDownloadToken('org/pack/v1/abc.zip', 60)
    assert.equal(verifyBlobDownloadToken(token, 'org/pack/v1/abc.zip'), true)
    assert.equal(verifyBlobDownloadToken(token, 'other'), false)
  })

  it('round-trips local blob bytes', async () => {
    resetBlobStoreForTests()
    const key = 'test/org/demo.zip'
    await writeBlob(key, Buffer.from('hello zip'))
    const bytes = await readBlob(key)
    assert.equal(bytes.toString('utf8'), 'hello zip')
  })

  it('copies blobs for staging promotion', async () => {
    resetBlobStoreForTests()
    const src = 'org/staging/v1/a.zip'
    const dest = 'org/skill-packs/slug/v1/a.zip'
    await writeBlob(src, Buffer.from('promoted'))
    await copyBlob(src, dest)
    const bytes = await readBlob(dest)
    assert.equal(bytes.toString('utf8'), 'promoted')
  })

  it('rejects blob keys that escape the root', async () => {
    resetBlobStoreForTests()
    await assert.rejects(() => readBlob('../../../etc/passwd'))
    await assert.rejects(() => writeBlob('/etc/passwd', Buffer.from('nope')))
  })
})
