import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/**
 * Envelope encryption for brokered upstream tokens (ADR-0020 §3). Each org has
 * a random 256-bit data key, stored wrapped by the KEK; token values are sealed
 * with the org's data key. AES-256-GCM throughout, with additional data that
 * binds every blob to where it belongs (org, member, app, which token), so a
 * blob copied to another row does not decrypt.
 *
 * ponytail: the KEK is CHECKRAIL_CREDENTIAL_KEK everywhere (cloud and
 * self_hosted), held by the API and the gateway. Ceiling: anyone with that env
 * var and the database can unwrap every org's key. Upgrade path for cloud: wrap
 * data keys with a KMS (AWS KMS / GCP KMS Encrypt/Decrypt on the 32-byte key),
 * keep this blob format, and store the KMS key id in `OrgDataKey.kekId`.
 */
const VERSION = 1
const IV_BYTES = 12
const TAG_BYTES = 16

export class VaultError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VaultError'
  }
}

/** Parse CHECKRAIL_CREDENTIAL_KEK: base64 of exactly 32 bytes. Undefined when unset (broker off). */
export function parseKek(raw: string | undefined): Buffer | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const key = Buffer.from(value, 'base64')
  if (key.length !== 32 || key.toString('base64') !== value.replace(/\s/g, '')) {
    throw new VaultError('CHECKRAIL_CREDENTIAL_KEK must be base64 of 32 random bytes (openssl rand -base64 32)')
  }
  return key
}

export function seal(key: Buffer, plaintext: string | Buffer, aad: string): Buffer {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad))
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body])
}

export function open(key: Buffer, blob: Uint8Array, aad: string): Buffer {
  const data = Buffer.from(blob)
  if (data.length < 1 + IV_BYTES + TAG_BYTES || data[0] !== VERSION) throw new VaultError('unknown ciphertext format')
  const iv = data.subarray(1, 1 + IV_BYTES)
  const tag = data.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(aad))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data.subarray(1 + IV_BYTES + TAG_BYTES)), decipher.final()])
  } catch {
    throw new VaultError('ciphertext does not decrypt with this key')
  }
}

export interface DataKeyStore {
  load(organizationId: string): Promise<Uint8Array | null>
  /** Create if absent; must not overwrite an existing key (a race loses, then reloads). */
  createIfAbsent(organizationId: string, wrapped: Buffer): Promise<void>
}

/** The org's data key, created on first use. */
export async function orgDataKey(kek: Buffer, organizationId: string, store: DataKeyStore): Promise<Buffer> {
  const aad = `org-data-key:${organizationId}`
  const existing = await store.load(organizationId)
  if (existing) return open(kek, existing, aad)
  await store.createIfAbsent(organizationId, seal(kek, randomBytes(32), aad))
  const created = await store.load(organizationId)
  if (!created) throw new VaultError('data key was not stored')
  return open(kek, created, aad)
}

/** Additional data for one token column of one linked account. */
export function tokenAad(account: { organizationId: string; memberId: string; appId: string }, kind: 'access' | 'refresh'): string {
  return `linked-account:${account.organizationId}:${account.memberId}:${account.appId}:${kind}`
}

/** Additional data for an upstream OAuth app's client secret. */
export function clientSecretAad(app: { organizationId: string; mcpServerId: string }): string {
  return `upstream-oauth-app:${app.organizationId}:${app.mcpServerId}:client-secret`
}

/** Additional data for an upstream OAuth app's cached org-shared client_credentials access token. */
export function orgTokenAad(app: { organizationId: string; id: string }): string {
  return `org-token:${app.organizationId}:${app.id}:access`
}

/** Additional data for a Connector's org-shared static_headers JSON blob. */
export function connectorHeadersAad(connector: { organizationId: string; mcpServerId: string }): string {
  return `connector-headers:${connector.organizationId}:${connector.mcpServerId}`
}
