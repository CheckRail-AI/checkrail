import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export function base64url(buf: Buffer): string {
  return buf.toString('base64url')
}

export function randomToken(bytes = 32): string {
  return base64url(randomBytes(bytes))
}

export function sha256base64url(input: string): string {
  return base64url(createHash('sha256').update(input).digest())
}

/** RFC 7636 S256: BASE64URL(SHA256(code_verifier)) === code_challenge */
export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  const computed = Buffer.from(sha256base64url(codeVerifier))
  const expected = Buffer.from(codeChallenge)
  return computed.length === expected.length && timingSafeEqual(computed, expected)
}

/** Loopback-only redirect URIs for the desktop public client (RFC 8252 §7.3). */
export function isAllowedRedirectUri(uri: string): boolean {
  try {
    const url = new URL(uri)
    return (
      url.protocol === 'http:' &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]') &&
      !url.username &&
      !url.password &&
      !url.hash
    )
  } catch {
    return false
  }
}
