import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { assertSelfHostedSecrets } from '../src/lib/self-hosted-secrets.js'

describe('assertSelfHostedSecrets', () => {
  const ok = {
    betterAuthSecret: 'a'.repeat(32),
    deviceJwtSecret: 'b'.repeat(32),
    connectorHostSecret: 'c'.repeat(32),
  }

  it('accepts unique 32+ byte secrets', () => {
    assert.doesNotThrow(() => assertSelfHostedSecrets(ok))
  })

  it('rejects change-me placeholders', () => {
    assert.throws(
      () =>
        assertSelfHostedSecrets({
          ...ok,
          betterAuthSecret: 'change-me-at-least-32-random-bytes-here',
        }),
      /betterAuthSecret/,
    )
  })

  it('rejects short secrets', () => {
    assert.throws(
      () =>
        assertSelfHostedSecrets({
          ...ok,
          deviceJwtSecret: 'too-short',
        }),
      /at least 32/,
    )
  })
})
