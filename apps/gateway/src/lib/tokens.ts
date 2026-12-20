import { createHmac, timingSafeEqual } from 'node:crypto'
import { env } from '../env.js'

export interface DeviceAccessClaims {
  sub: string
  org: string
  tid: string
  did: string | null
  iat: number
  exp: number
}

const ACCESS_TOKEN_TTL_SECONDS = 15 * 60

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url')
}

function hmac(data: string): string {
  return createHmac('sha256', env.deviceJwtSecret).update(data).digest('base64url')
}

/**
 * A token we signed whose only fault is that it has expired. Clients refresh these
 * routinely, so they are not counted as failed authentication (hosted clients share
 * egress IPs across tenants); `sub` and `org` come from the verified payload.
 */
export interface ExpiredToken {
  expired: true
  sub: string
  org: string
}

/** Signature and shape only; expiry is the caller's call. */
function decodeDeviceAccessToken(token: string): DeviceAccessClaims | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [header, payload, signature] = parts
  const expected = Buffer.from(hmac(`${header}.${payload}`))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as DeviceAccessClaims
    if (typeof claims.exp !== 'number') return null
    if (!claims.sub || !claims.org || !claims.tid) return null
    return claims
  } catch {
    return null
  }
}

export function verifyDeviceAccessToken(
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): DeviceAccessClaims | null {
  const claims = decodeDeviceAccessToken(token)
  return claims && claims.exp > nowSeconds ? claims : null
}

/** The device token carries our HMAC and a well-formed payload, expired or not. A local check: no I/O. */
export function deviceTokenSignedByUs(token: string): boolean {
  return decodeDeviceAccessToken(token) !== null
}

/**
 * The token's own `exp` (unverified) is in the past, so it cannot authenticate whoever
 * signed it: answering it with 401 needs no signature check or database work.
 */
export function pastUnverifiedExp(token: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  const parts = token.split('.')
  if (parts.length !== 3) return false
  try {
    const exp = (JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()) as { exp?: unknown }).exp
    return typeof exp === 'number' && exp <= nowSeconds
  } catch {
    return false
  }
}

/** The device token is ours and well-formed but past `exp`. */
export function expiredDeviceAccessToken(
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): ExpiredToken | null {
  const claims = decodeDeviceAccessToken(token)
  return claims && claims.exp <= nowSeconds ? { expired: true, sub: claims.sub, org: claims.org } : null
}

export { ACCESS_TOKEN_TTL_SECONDS }
