import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'
import { createReadStream, type ReadStream } from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CopyObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

const DEFAULT_TTL_SEC = 15 * 60

export interface BlobStore {
  write(key: string, bytes: Buffer): Promise<void>
  read(key: string): Promise<Buffer<ArrayBuffer>>
  openStream(key: string): ReadStream
  copy(srcKey: string, destKey: string): Promise<void>
  /** Presigned GET (S3) or HMAC token URL (local). */
  signedGetUrl(key: string, baseUrl: string, ttlSec?: number): Promise<string>
}

const BLOB_HKDF_SALT = 'checkrail-blob-download-v1'
const BLOB_HKDF_INFO = 'checkrail:blob-signing-key'

/**
 * Derive the blob download HMAC key:
 * - Explicit `BLOB_SIGNING_SECRET` when set;
 * - Otherwise domain-separated HKDF-SHA256 derived from `BETTER_AUTH_SECRET` (never raw key reuse);
 * - Dev/test fallback `'dev-blob-secret'` only when NODE_ENV is unset, `development`, or `test`.
 */
export function deriveBlobSigningKey(
  envVars: { BLOB_SIGNING_SECRET?: string; BETTER_AUTH_SECRET?: string; NODE_ENV?: string } = process.env,
): Buffer {
  const explicit = envVars.BLOB_SIGNING_SECRET?.trim()
  if (explicit) return Buffer.from(explicit, 'utf8')
  const master = envVars.BETTER_AUTH_SECRET?.trim()
  if (master) {
    return Buffer.from(hkdfSync('sha256', master, BLOB_HKDF_SALT, BLOB_HKDF_INFO, 32))
  }
  const nodeEnv = envVars.NODE_ENV?.trim()
  if (!nodeEnv || nodeEnv === 'development' || nodeEnv === 'test') {
    return Buffer.from('dev-blob-secret', 'utf8')
  }
  throw new Error('BLOB_SIGNING_SECRET or BETTER_AUTH_SECRET is required outside development/test')
}

export function blobRoot(): string {
  const root = process.env.BLOB_LOCAL_ROOT
  if (root) return path.resolve(root)
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.blobs')
}

function assertSafeKey(blobKey: string): void {
  if (!blobKey || blobKey.startsWith('/') || blobKey.includes('..')) {
    throw new Error('invalid blob key')
  }
}

/** Reject keys that escape the blob root. */
function resolveBlobPath(blobKey: string): string {
  assertSafeKey(blobKey)
  const root = blobRoot()
  const resolved = path.resolve(root, blobKey)
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error('invalid blob key')
  }
  return resolved
}

export function signBlobDownloadToken(blobKey: string, ttlSec = DEFAULT_TTL_SEC): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSec
  const payload = `${blobKey}:${exp}`
  const sig = createHmac('sha256', deriveBlobSigningKey()).update(payload).digest('base64url')
  return Buffer.from(`${payload}:${sig}`).toString('base64url')
}

export function verifyBlobDownloadToken(token: string, blobKey: string): boolean {
  try {
    const decoded = Buffer.from(token, 'base64url').toString('utf8')
    const [key, expStr, sig] = decoded.split(':')
    if (key !== blobKey || !expStr || !sig) return false
    const exp = Number(expStr)
    if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false
    const expected = createHmac('sha256', deriveBlobSigningKey())
      .update(`${key}:${expStr}`)
      .digest('base64url')
    const a = Buffer.from(sig)
    const b = Buffer.from(expected)
    return a.length === b.length && timingSafeEqual(a, b)
  } catch {
    return false
  }
}

class LocalBlobStore implements BlobStore {
  async write(key: string, bytes: Buffer): Promise<void> {
    const file = resolveBlobPath(key)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, bytes)
  }

  async read(key: string): Promise<Buffer<ArrayBuffer>> {
    return readFile(resolveBlobPath(key))
  }

  openStream(key: string): ReadStream {
    return createReadStream(resolveBlobPath(key))
  }

  async copy(srcKey: string, destKey: string): Promise<void> {
    const dest = resolveBlobPath(destKey)
    await mkdir(path.dirname(dest), { recursive: true })
    await copyFile(resolveBlobPath(srcKey), dest)
  }

  async signedGetUrl(key: string, baseUrl: string, ttlSec = DEFAULT_TTL_SEC): Promise<string> {
    return tokenDownloadUrl(key, baseUrl, ttlSec)
  }
}

/** API-served download URL guarded by an HMAC token (backends without native presigning). */
function tokenDownloadUrl(key: string, baseUrl: string, ttlSec: number): string {
  const url = new URL('/v1/blobs/download', baseUrl)
  url.searchParams.set('key', key)
  url.searchParams.set('token', signBlobDownloadToken(key, ttlSec))
  return url.toString()
}

/** Bytes in the `blob` table: no extra service to run, and Postgres backups cover SkillPacks. */
// ponytail: reads buffer the whole row (pg sends bytea as hex, ~3x the pack size in memory)
// and hold a pooled connection for the transfer. Fine for KB-sized packs; if large packs or
// many devices contend with API queries, cap concurrent reads or move to BLOB_BACKEND=s3.
class PostgresBlobStore implements BlobStore {
  // Lazy: db.js validates auth env on import, which blob-only callers (tests, seed) may not set.
  private db = () => import('../db.js').then((m) => m.prismaBase)

  async write(key: string, bytes: Buffer): Promise<void> {
    assertSafeKey(key)
    const db = await this.db()
    const data = new Uint8Array(bytes) // Prisma wants ArrayBuffer-backed bytes; Buffer may not be
    await db.blob.upsert({ where: { key }, create: { key, bytes: data }, update: { bytes: data } })
  }

  async read(key: string): Promise<Buffer<ArrayBuffer>> {
    assertSafeKey(key)
    const db = await this.db()
    const row = await db.blob.findUnique({ where: { key } })
    if (!row) throw new Error(`blob not found: ${key}`)
    return Buffer.from(row.bytes)
  }

  openStream(_key: string): ReadStream {
    throw new Error('Postgres openStream not implemented — use read()')
  }

  async copy(srcKey: string, destKey: string): Promise<void> {
    assertSafeKey(srcKey)
    assertSafeKey(destKey)
    const db = await this.db()
    // Server-side copy: the bytes never round-trip through Node.
    const n = await db.$executeRaw`
      INSERT INTO "blob" ("key", "bytes") SELECT ${destKey}, "bytes" FROM "blob" WHERE "key" = ${srcKey}
      ON CONFLICT ("key") DO UPDATE SET "bytes" = EXCLUDED."bytes"`
    if (n === 0) throw new Error(`blob not found: ${srcKey}`)
  }

  async signedGetUrl(key: string, baseUrl: string, ttlSec = DEFAULT_TTL_SEC): Promise<string> {
    assertSafeKey(key)
    return tokenDownloadUrl(key, baseUrl, ttlSec)
  }
}

class S3BlobStore implements BlobStore {
  private client: S3Client
  private bucket: string

  constructor() {
    const bucket = process.env.BLOB_S3_BUCKET
    if (!bucket) throw new Error('BLOB_S3_BUCKET required when BLOB_BACKEND=s3')
    this.bucket = bucket
    this.client = new S3Client({
      region: process.env.BLOB_S3_REGION ?? 'auto',
      ...(process.env.BLOB_S3_ENDPOINT
        ? { endpoint: process.env.BLOB_S3_ENDPOINT, forcePathStyle: true }
        : {}),
      credentials: {
        accessKeyId: process.env.BLOB_S3_ACCESS_KEY_ID ?? '',
        secretAccessKey: process.env.BLOB_S3_SECRET_ACCESS_KEY ?? '',
      },
    })
  }

  async write(key: string, bytes: Buffer): Promise<void> {
    assertSafeKey(key)
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes }),
    )
  }

  async read(key: string): Promise<Buffer<ArrayBuffer>> {
    assertSafeKey(key)
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))
    const body = res.Body
    if (!body) throw new Error('empty s3 object')
    return Buffer.from(await body.transformToByteArray())
  }

  openStream(key: string): ReadStream {
    // ponytail: stream path reads into memory; device download uses read() today
    throw new Error('S3 openStream not implemented — use read()')
  }

  async copy(srcKey: string, destKey: string): Promise<void> {
    assertSafeKey(srcKey)
    assertSafeKey(destKey)
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        CopySource: `${this.bucket}/${srcKey}`,
        Key: destKey,
      }),
    )
  }

  async signedGetUrl(key: string, _baseUrl: string, ttlSec = DEFAULT_TTL_SEC): Promise<string> {
    assertSafeKey(key)
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: ttlSec },
    )
  }
}

let cached: BlobStore | null = null

export function getBlobStore(): BlobStore {
  if (cached) return cached
  const backend = process.env.BLOB_BACKEND || 'local'
  if (backend === 's3') cached = new S3BlobStore()
  else if (backend === 'postgres') cached = new PostgresBlobStore()
  else if (backend === 'local') cached = new LocalBlobStore()
  // A typo would otherwise write to container-local disk that vanishes on redeploy.
  else throw new Error(`unknown BLOB_BACKEND ${JSON.stringify(backend)} (local | postgres | s3)`)
  return cached
}

/** Reset cached store (tests). */
export function resetBlobStoreForTests(): void {
  cached = null
}

export async function writeBlob(blobKey: string, bytes: Buffer): Promise<void> {
  return getBlobStore().write(blobKey, bytes)
}

export async function readBlob(blobKey: string): Promise<Buffer<ArrayBuffer>> {
  return getBlobStore().read(blobKey)
}

export function openBlobStream(blobKey: string): ReadStream {
  return getBlobStore().openStream(blobKey)
}

export async function copyBlob(srcKey: string, destKey: string): Promise<void> {
  return getBlobStore().copy(srcKey, destKey)
}

export async function signedBlobGetUrl(
  blobKey: string,
  baseUrl: string,
  ttlSec?: number,
): Promise<string> {
  return getBlobStore().signedGetUrl(blobKey, baseUrl, ttlSec)
}

export function localBlobPath(blobKey: string): string {
  return resolveBlobPath(blobKey)
}

export function stagingBlobKey(orgId: string, versionId: string, contentHash: string): string {
  const hex = contentHash.replace(/^sha256:/, '')
  return `${orgId}/skill-packs-staging/${versionId}/${hex}.zip`
}

export function publishedBlobKey(
  orgId: string,
  slug: string,
  version: number,
  contentHash: string,
): string {
  const hex = contentHash.replace(/^sha256:/, '')
  return `${orgId}/skill-packs/${slug}/v${version}/${hex}.zip`
}
