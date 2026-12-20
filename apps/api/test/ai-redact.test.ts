import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assertAiInputSafe } from '../src/lib/ai/redact.js'
import { AiRedactionError } from '../src/lib/ai/errors.js'

describe('ai redaction guard', () => {
  it('allows neutral manifest-like input', () => {
    assert.doesNotThrow(() =>
      assertAiInputSafe({
        subject: 'bundle',
        body: 'apiVersion: checkrail/v1\nkind: Bundle\nmetadata:\n  name: demo\n',
      }),
    )
  })

  it('rejects KEYCHAIN references', () => {
    assert.throws(
      () => assertAiInputSafe({ env: { TOKEN: '${KEYCHAIN:github_pat}' } }),
      (err: unknown) => err instanceof AiRedactionError && err.path.includes('TOKEN'),
    )
  })

  it('rejects OpenAI-style raw secrets', () => {
    assert.throws(
      () => assertAiInputSafe({ note: 'key is sk-abcdefghijklmnopqrstuvwxyz1234' }),
      AiRedactionError,
    )
  })

  it('rejects GitHub PATs', () => {
    assert.throws(
      () => assertAiInputSafe({ token: 'ghp_abcdefghijklmnopqrstuvwxyz12' }),
      AiRedactionError,
    )
  })

  it('rejects JWT-shaped tokens', () => {
    assert.throws(
      () =>
        assertAiInputSafe({
          access:
            'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
        }),
      AiRedactionError,
    )
  })
})
