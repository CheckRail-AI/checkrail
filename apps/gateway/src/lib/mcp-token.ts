import type { KeyObject } from 'node:crypto'
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose'
import type { ExpiredToken } from './tokens.js'

type VerifyKey = JWTVerifyGetKey | CryptoKey | KeyObject

/**
 * The AS's signing keys could not be fetched (timeout, network error, bad response). That says
 * nothing about the token, so callers must not count or cache it as a failed sign-in.
 */
export class KeysUnavailableError extends Error {
  constructor(cause: unknown) {
    super('MCP OAuth signing keys unavailable', { cause })
  }
}

const keysUnavailable = (error: unknown) =>
  !(error instanceof errors.JOSEError) || error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid || error.code === 'ERR_JOSE_GENERIC'

/** Claims of an MCP access token issued by the API's MCP OAuth AS for the Org endpoint. */
export interface OrgAccessClaims {
  sub: string
  org: string
  azp: string
  gid: string
  scope: string
}

/**
 * Verify an MCP access token for one Org endpoint resource: ES256, `at+jwt`,
 * the AS issuer, `aud` equal to this exact resource, and member-scoped claims
 * with no device binding (`did`/`tgt` belong to loopback tokens only).
 * ponytail: mirrors verifyMcpAccessToken in apps/api/src/lib/mcp-oauth.ts, which
 * the gateway image does not ship — upgrade path: a shared package.
 * A token that passes every check but `exp` comes back as an ExpiredToken.
 */
export async function verifyOrgAccessToken(
  token: string,
  key: VerifyKey,
  expected: { issuer: string; audience: string },
): Promise<OrgAccessClaims | ExpiredToken | null> {
  try {
    const { payload } = await jwtVerify(token, key as JWTVerifyGetKey, {
      issuer: expected.issuer,
      audience: expected.audience,
      algorithms: ['ES256'],
      typ: 'at+jwt',
    })
    return orgClaims(payload)
  } catch (error) {
    // A malformed or forged token always raises a specific JOSE error; a key fetch failure does not.
    if (keysUnavailable(error)) throw new KeysUnavailableError(error)
    // jose checks the signature, typ, iss and aud before exp, so this token is ours and for this resource.
    if (error instanceof errors.JWTExpired && error.claim === 'exp') {
      const claims = orgClaims(error.payload)
      return claims ? { expired: true, sub: claims.sub, org: claims.org } : null
    }
    return null
  }
}

function orgClaims(payload: JWTPayload): OrgAccessClaims | null {
  if (
    typeof payload.sub !== 'string' ||
    typeof payload.org !== 'string' ||
    typeof payload.azp !== 'string' ||
    typeof payload.gid !== 'string' ||
    typeof payload.scope !== 'string' ||
    !payload.scope.split(' ').includes('mcp') ||
    payload.did !== undefined ||
    payload.tgt !== undefined
  ) {
    return null
  }
  return payload as unknown as OrgAccessClaims
}

let jwks: JWTVerifyGetKey | null = null

/** The AS signing keys, fetched from the API and cached by jose (refetched on unknown `kid`). */
export function mcpJwks(apiUrl: string): JWTVerifyGetKey {
  jwks ??= createRemoteJWKSet(new URL(`${apiUrl}/oauth/mcp/jwks`), { timeoutDuration: 5000 })
  return jwks
}

/** Claims of a device loopback MCP token, plus the parts of its audience. */
export interface LoopbackClientClaims extends OrgAccessClaims {
  did: string
  tgt: string
  aud: string
  audDeviceId: string
  audServerId: string
}

/**
 * Verify a client token a device-side RS forwarded (`x-checkrail-client-token`; no device path sends it today).
 * Its audience is a loopback URL on the laptop (`http://127.0.0.1:{port}/mcp/{device}/{target}/{server}`),
 * so the audience shape is checked here and bound to the device and server by the caller.
 */
export async function verifyLoopbackClientToken(
  token: string,
  key: VerifyKey,
  expected: { issuer: string },
): Promise<LoopbackClientClaims | null> {
  try {
    const { payload } = await jwtVerify(token, key as JWTVerifyGetKey, {
      issuer: expected.issuer,
      algorithms: ['ES256'],
      typ: 'at+jwt',
    })
    const aud = typeof payload.aud === 'string' ? payload.aud : null
    if (
      !aud ||
      typeof payload.sub !== 'string' ||
      typeof payload.org !== 'string' ||
      typeof payload.azp !== 'string' ||
      typeof payload.gid !== 'string' ||
      typeof payload.scope !== 'string' ||
      typeof payload.did !== 'string' ||
      typeof payload.tgt !== 'string'
    ) {
      return null
    }
    const url = new URL(aud)
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    if (
      url.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      parts.length !== 4 ||
      parts[0] !== 'mcp' ||
      parts[2] !== payload.tgt
    ) {
      return null
    }
    return { ...(payload as unknown as OrgAccessClaims), did: payload.did, tgt: payload.tgt, aud, audDeviceId: parts[1]!, audServerId: parts[3]! }
  } catch {
    return null
  }
}
