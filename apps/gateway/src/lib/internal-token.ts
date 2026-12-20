import type { KeyObject } from 'node:crypto'
import { jwtVerify, type JWTVerifyGetKey } from 'jose'

type VerifyKey = JWTVerifyGetKey | CryptoKey | KeyObject

/** The JWT `typ` of API → gateway calls: never an access token, so neither can stand in for the other. */
export const INTERNAL_TOKEN_TYP = 'checkrail-internal+jwt'

export interface ConnectorTestClaims {
  /** The Member running the test, whose own linked account is used. */
  sub: string
  org: string
  /** The connector's slug. */
  cid: string
}

/**
 * Verify the short-lived token the API mints for "Test with your account"
 *: ES256 from the API's MCP signing key, this exact audience, the
 * internal `typ`, and the member, org and connector claims.
 */
export async function verifyConnectorTestToken(
  token: string,
  key: VerifyKey,
  expected: { issuer: string; audience: string },
): Promise<ConnectorTestClaims | null> {
  try {
    const { payload } = await jwtVerify(token, key as JWTVerifyGetKey, {
      issuer: expected.issuer,
      audience: expected.audience,
      algorithms: ['ES256'],
      typ: INTERNAL_TOKEN_TYP,
      maxTokenAge: '2m',
    })
    if (typeof payload.sub !== 'string' || typeof payload.org !== 'string' || typeof payload.cid !== 'string') return null
    return { sub: payload.sub, org: payload.org, cid: payload.cid }
  } catch {
    return null
  }
}
