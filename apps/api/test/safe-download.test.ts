import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  contentDispositionAttachment,
  safeDownloadBasename,
} from '../src/lib/safe-download.js'

test('safeDownloadBasename strips header injection characters', () => {
  assert.equal(
    safeDownloadBasename('legit"\r\nContent-Disposition: inline; filename="malware.exe'),
    'legitContent-Disposition__inline__filename_malware.exe',
  )
})

test('contentDispositionAttachment never embeds raw quotes or newlines', () => {
  const header = contentDispositionAttachment('evil"\r\nX: y')
  assert.doesNotMatch(header, /[\r\n]/)
  assert.match(header, /filename="evilX__y-inventory\.csv"/)
  assert.match(header, /filename\*=UTF-8''/)
})
