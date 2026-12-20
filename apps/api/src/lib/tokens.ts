import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { ACCESS_TOKEN_TTL_SECONDS, env } from '../env.js'

export interface DeviceAccessClaims {
  /** memberId */
  sub: string
  /** organizationId */
  org: string
  /** DeviceToken row id (refresh chain) */
  tid: string
  /** deviceId once registered */
  did: string | null
  iat: number
  exp: number
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url')
}

function hmac(data: string): string {
  return createHmac('sha256', env.deviceJwtSecret).update(data).digest('base64url')
}

/** Minimal HS256 JWT — avoids a JOSE dependency for a single internal token type. */
export function signDeviceAccessToken(
  claims: Omit<DeviceAccessClaims, 'iat' | 'exp'>,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const payload = b64url(
    JSON.stringify({
      ...claims,
      iat: nowSeconds,
      exp: nowSeconds + ACCESS_TOKEN_TTL_SECONDS,
    } satisfies DeviceAccessClaims),
  )
  return `${header}.${payload}.${hmac(`${header}.${payload}`)}`
}

export function verifyDeviceAccessToken(
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): DeviceAccessClaims | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [header, payload, signature] = parts
  const expected = Buffer.from(hmac(`${header}.${payload}`))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as DeviceAccessClaims
    if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds) return null
    if (!claims.sub || !claims.org || !claims.tid) return null
    return claims
  } catch {
    return null
  }
}

/** Refresh tokens are stored hashed — a DB leak must not leak usable tokens. */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}
