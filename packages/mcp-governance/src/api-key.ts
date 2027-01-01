import { createHash, randomBytes } from 'node:crypto'
// Type-only: erased at runtime. The API passes its Prisma 7 client, the gateway (Prisma 8) an ApiKeyStore.
import type { PrismaClient } from '../../../apps/api/src/generated/client.js'

/**
 * Member API keys for the Org endpoint (ADR-0025). The API issues them
 * and the API and gateway both accept them, so the check lives here once.
 */
export const MEMBER_API_KEY_PREFIX = 'smk_'

/**
 * Stands in for the OAuth client (`azp`) wherever a caller is recorded. Real
 * client ids start with `mcp_` or `mcpc_`, so this cannot collide with one.
 */
export const API_KEY_CLIENT_ID = 'api_key'
/** How usage views name it. */
export const API_KEY_CLIENT_NAME = 'API key'

/** Don't write `lastUsedAt` on every call: once a minute is enough to show "last used". */
const TOUCH_INTERVAL_MS = 60_000

type Db = Pick<PrismaClient, 'memberApiKey' | 'organizationSettings'>

/** The queries behind a key check. */
export interface ApiKeyStore {
  findKey(keyHash: string): Promise<{
    id: string
    organizationId: string
    memberId: string
    expiresAt: Date | null
    revokedAt: Date | null
    lastUsedAt: Date | null
    member: { active: boolean; organizationId: string } | null
  } | null>
  keysEnabled(organizationId: string): Promise<boolean>
  touch(id: string, now: Date): Promise<unknown>
}

const prisma7Store = (db: Db): ApiKeyStore => ({
  findKey: (keyHash) =>
    db.memberApiKey.findUnique({
      where: { keyHash },
      select: {
        id: true,
        organizationId: true,
        memberId: true,
        expiresAt: true,
        revokedAt: true,
        lastUsedAt: true,
        member: { select: { active: true, organizationId: true } },
      },
    }),
  keysEnabled: async (organizationId) =>
    (await db.organizationSettings.findUnique({ where: { organizationId }, select: { memberApiKeysEnabled: true } }))?.memberApiKeysEnabled ?? false,
  touch: (id, now) => db.memberApiKey.update({ where: { id }, data: { lastUsedAt: now } }),
})

export function isMemberApiKey(token: string): boolean {
  return token.startsWith(MEMBER_API_KEY_PREFIX)
}

export function hashMemberApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

/** A new key: the value (shown once), its display prefix, and the hash that is stored. */
export function generateMemberApiKey(): { key: string; prefix: string; keyHash: string } {
  const key = `${MEMBER_API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`
  return { key, prefix: key.slice(0, 12), keyHash: hashMemberApiKey(key) }
}

export interface MemberApiKeyPrincipal {
  apiKeyId: string
  organizationId: string
  memberId: string
}

/**
 * Authenticate a Member API key. Checked on every request, like an OAuth grant:
 * not revoked, not expired, in `organizationId` when given, Member still active,
 * and the org still allows keys. Anything else is null.
 */
export async function authenticateMemberApiKey(
  db: Db | ApiKeyStore,
  token: string,
  organizationId?: string,
  now = new Date(),
): Promise<MemberApiKeyPrincipal | null> {
  if (!isMemberApiKey(token)) return null
  const store = 'findKey' in db ? db : prisma7Store(db)
  const row = await store.findKey(hashMemberApiKey(token))
  if (
    !row ||
    row.revokedAt ||
    (row.expiresAt && row.expiresAt <= now) ||
    (organizationId !== undefined && row.organizationId !== organizationId) ||
    row.member?.organizationId !== row.organizationId ||
    !row.member.active
  ) {
    return null
  }
  if (!(await store.keysEnabled(row.organizationId))) return null

  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > TOUCH_INTERVAL_MS) {
    void store
      .touch(row.id, now)
      .catch((error: unknown) => console.warn('[api-key] lastUsedAt update failed:', error))
  }
  return { apiKeyId: row.id, organizationId: row.organizationId, memberId: row.memberId }
}
