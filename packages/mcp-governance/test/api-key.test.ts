import assert from 'node:assert/strict'
import { test } from 'node:test'
import { authenticateMemberApiKey, generateMemberApiKey, hashMemberApiKey } from '../src/api-key.js'

const { key, prefix, keyHash } = generateMemberApiKey()

function db(overrides: Partial<{ revokedAt: Date; expiresAt: Date | null; active: boolean; enabled: boolean; org: string }> = {}) {
  const updates: unknown[] = []
  const row = {
    id: 'key-1',
    organizationId: 'org-a',
    memberId: 'member-1',
    expiresAt: overrides.expiresAt === undefined ? new Date(Date.now() + 60_000) : overrides.expiresAt,
    revokedAt: overrides.revokedAt ?? null,
    lastUsedAt: null,
    member: { active: overrides.active ?? true, organizationId: overrides.org ?? 'org-a' },
  }
  return {
    updates,
    memberApiKey: {
      findUnique: async ({ where }: { where: { keyHash: string } }) => (where.keyHash === keyHash ? row : null),
      update: async (args: unknown) => void updates.push(args),
    },
    organizationSettings: {
      findUnique: async () => ({ memberApiKeysEnabled: overrides.enabled ?? true }),
    },
  } as unknown as Parameters<typeof authenticateMemberApiKey>[0] & { updates: unknown[] }
}

test('a generated key is smk_-prefixed, shown by its first 12 characters, and stored only as its hash', () => {
  assert.match(key, /^smk_[A-Za-z0-9_-]{43}$/)
  assert.equal(prefix, key.slice(0, 12))
  assert.equal(keyHash, hashMemberApiKey(key))
  assert.notEqual(generateMemberApiKey().key, key)
})

test('a live key authenticates as its Member and records last use', async () => {
  const d = db()
  assert.deepEqual(await authenticateMemberApiKey(d, key, 'org-a'), { apiKeyId: 'key-1', organizationId: 'org-a', memberId: 'member-1' })
  assert.equal(d.updates.length, 1)
  // No expiry is a "never expires" key.
  assert.ok(await authenticateMemberApiKey(db({ expiresAt: null }), key))
})

test('revoked, expired, wrong-org, inactive-member, org-disabled and unknown keys are refused', async () => {
  assert.equal(await authenticateMemberApiKey(db({ revokedAt: new Date() }), key), null)
  assert.equal(await authenticateMemberApiKey(db({ expiresAt: new Date(Date.now() - 1) }), key), null)
  assert.equal(await authenticateMemberApiKey(db(), key, 'org-b'), null)
  assert.equal(await authenticateMemberApiKey(db({ org: 'org-b' }), key), null)
  assert.equal(await authenticateMemberApiKey(db({ active: false }), key), null)
  assert.equal(await authenticateMemberApiKey(db({ enabled: false }), key), null)
  assert.equal(await authenticateMemberApiKey(db(), generateMemberApiKey().key), null)
  assert.equal(await authenticateMemberApiKey(db(), 'eyJhbGciOi.not-a-key'), null)
})
