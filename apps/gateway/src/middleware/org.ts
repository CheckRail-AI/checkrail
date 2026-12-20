import { authenticateMemberApiKey, isMemberApiKey, type MemberApiKeyPrincipal } from '@checkrail-ai/mcp-governance/api-key'
import { prisma } from '../db.js'
import { env } from '../env.js'
import {
  mcpJwks,
  verifyLoopbackClientToken,
  verifyOrgAccessToken,
  type LoopbackClientClaims,
  type OrgAccessClaims,
} from '../lib/mcp-token.js'
import { deviceTokenSignedByUs, expiredDeviceAccessToken, verifyDeviceAccessToken, type DeviceAccessClaims, type ExpiredToken } from '../lib/tokens.js'
import { defaultDeviceSessionDeps, verifyLiveDeviceSession, type LiveDeviceSessionDeps } from './device.js'

/** Who is calling the Org endpoint. Hosted Agent Clients have no Device. */
export interface OrgPrincipal {
  organizationId: string
  memberId: string
  deviceId: string | null
  oauthClientId: string | null
  grantId: string | null
  /** What the grant recorded about the client, for agent_client policy subjects (ADR-0021). */
  clientTarget?: string | null
  redirectUri?: string | null
  /** Set when a Member API key authenticated the call (ADR-0025): no OAuth client, no grant, no Device. */
  apiKeyId?: string
}

export interface OrgAuthDeps extends LiveDeviceSessionDeps {
  loadApiKey(token: string, organizationId: string): Promise<MemberApiKeyPrincipal | null>
  verifyAccessToken(token: string, audience: string): Promise<OrgAccessClaims | ExpiredToken | null>
  verifyDeviceToken(token: string): DeviceAccessClaims | ExpiredToken | null
  loadOrgId(slug: string): Promise<string | null>
  loadGrant(id: string): Promise<{
    kind: string
    organizationId: string
    memberId: string
    oauthClientId: string
    resource: string
    revokedAt: Date | null
    expiresAt: Date
    member: { active: boolean }
    clientTarget?: string | null
    redirectUri?: string | null
  } | null>
}

/** The bearer token of an `Authorization` header, if any. */
export function bearerFrom(authorization: string | undefined): string | null {
  return authorization?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null
}

function jwtAlg(token: string): string | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const alg = (JSON.parse(Buffer.from(parts[0]!, 'base64url').toString()) as { alg?: unknown }).alg
    return typeof alg === 'string' ? alg : null
  } catch {
    return null
  }
}

/**
 * Whether a token could authenticate, judged locally (no I/O): a Member API key, an ES256
 * JWT (verified later against the AS keys), or a device JWT with our HMAC. Used only to
 * decide which requests skip auth while the address's failed-auth bucket is full.
 */
export function plausibleOrgToken(token: string | null): boolean {
  if (!token) return false
  if (isMemberApiKey(token)) return true
  const alg = jwtAlg(token)
  if (alg === 'ES256') return true
  return alg === 'HS256' && deviceTokenSignedByUs(token)
}

/**
 * Authenticate one Org endpoint request (ADR-0019 §1): an MCP access token for
 * exactly this resource, a Member API key (ADR-0025), or the device JWT. Either way the org in the token
 * must be the org in the path, and the grant (or device token/device) and the Member
 * are re-checked on every request, so revoking or deactivating stops the very
 * next call — not the token's expiry.
 *
 * JWT signatures (ES256 against cached JWKS, HS256 via local HMAC) are verified
 * before querying Postgres so invalid tokens never hit the database.
 *
 * A token we signed for this org that has only expired answers `{ expired: true }`:
 * still a 401, but not a failed sign-in (the client refreshes it).
 */
export async function authenticateOrgRequest(
  authorization: string | undefined,
  target: { orgSlug: string; resource: string },
  deps: OrgAuthDeps,
): Promise<OrgPrincipal | { expired: true } | null> {
  const token = bearerFrom(authorization)
  if (!token) return null

  if (isMemberApiKey(token)) {
    const organizationId = await deps.loadOrgId(target.orgSlug)
    if (!organizationId) return null
    const key = await deps.loadApiKey(token, organizationId)
    if (!key) return null
    return { organizationId, memberId: key.memberId, deviceId: null, oauthClientId: null, grantId: null, apiKeyId: key.apiKeyId }
  }

  const alg = jwtAlg(token)
  if (alg === 'ES256') {
    const claims = await deps.verifyAccessToken(token, target.resource)
    if (!claims) return null
    const organizationId = await deps.loadOrgId(target.orgSlug)
    if (!organizationId || claims.org !== organizationId) return null
    if ('expired' in claims) return { expired: true }
    const grant = await deps.loadGrant(claims.gid)
    if (
      !grant ||
      grant.kind !== 'gateway' ||
      grant.revokedAt ||
      grant.expiresAt <= new Date() ||
      grant.organizationId !== organizationId ||
      grant.memberId !== claims.sub ||
      grant.oauthClientId !== claims.azp ||
      grant.resource !== target.resource ||
      !grant.member.active
    ) {
      return null
    }
    return {
      organizationId,
      memberId: grant.memberId,
      deviceId: null,
      oauthClientId: grant.oauthClientId,
      grantId: claims.gid,
      clientTarget: grant.clientTarget ?? null,
      redirectUri: grant.redirectUri ?? null,
    }
  }

  if (alg === 'HS256') {
    const device = deps.verifyDeviceToken(token)
    if (!device) return null
    const organizationId = await deps.loadOrgId(target.orgSlug)
    if (!organizationId || device.org !== organizationId) return null
    if ('expired' in device) return { expired: true }
    const session = await verifyLiveDeviceSession(device, deps)
    if (!session.ok) return null
    return { organizationId, memberId: device.sub, deviceId: session.deviceId, oauthClientId: null, grantId: null }
  }

  return null
}

export const orgAuthDeps: OrgAuthDeps = {
  loadApiKey: (token, organizationId) => authenticateMemberApiKey(prisma, token, organizationId),
  verifyAccessToken: (token, audience) =>
    verifyOrgAccessToken(token, mcpJwks(env.apiUrl), { issuer: env.mcpOauthIssuer!, audience }),
  verifyDeviceToken: (token) => verifyDeviceAccessToken(token) ?? expiredDeviceAccessToken(token),
  loadOrgId: async (slug) =>
    (await prisma.organization.findUnique({ where: { slug }, select: { id: true } }))?.id ?? null,
  loadGrant: (id) =>
    prisma.mcpClientGrant.findUnique({
      where: { id },
      select: {
        kind: true,
        organizationId: true,
        memberId: true,
        oauthClientId: true,
        resource: true,
        revokedAt: true,
        expiresAt: true,
        clientTarget: true,
        redirectUri: true,
        member: { select: { active: true } },
      },
    }),
  loadDeviceToken: defaultDeviceSessionDeps.loadDeviceToken,
  loadMember: defaultDeviceSessionDeps.loadMember,
  loadDevice: defaultDeviceSessionDeps.loadDevice,
}

export interface DeviceAttribution {
  oauthClientId: string
  grantId: string
  clientTarget: string
}

export interface DeviceAttributionDeps {
  verify(token: string): Promise<LoopbackClientClaims | null>
  loadGrant(id: string): Promise<{
    kind: string
    organizationId: string
    memberId: string
    deviceId: string | null
    oauthClientId: string
    resource: string
    revokedAt: Date | null
    expiresAt: Date
  } | null>
}

/**
 * Verified client attribution for device traffic: the loopback RS forwards
 * the client's own token next to the device JWT. It must be signed by the AS,
 * bound to this device, Member, org and server, and back a live device grant.
 * Anything else is ignored — the call still runs, it is just not attributed.
 */
export async function attributeDeviceCall(
  token: string | undefined,
  device: { organizationId: string; memberId: string; deviceId: string },
  mcpServerId: string,
  deps: DeviceAttributionDeps,
): Promise<DeviceAttribution | null> {
  if (!token) return null
  const claims = await deps.verify(token)
  if (
    !claims ||
    claims.org !== device.organizationId ||
    claims.sub !== device.memberId ||
    claims.did !== device.deviceId ||
    claims.audDeviceId !== device.deviceId ||
    claims.audServerId !== mcpServerId
  ) {
    return null
  }
  const grant = await deps.loadGrant(claims.gid)
  if (
    !grant ||
    grant.kind !== 'device_loopback' ||
    grant.revokedAt ||
    grant.expiresAt <= new Date() ||
    grant.deviceId !== device.deviceId ||
    grant.memberId !== device.memberId ||
    grant.organizationId !== device.organizationId ||
    grant.oauthClientId !== claims.azp ||
    grant.resource !== claims.aud
  ) {
    return null
  }
  return { oauthClientId: grant.oauthClientId, grantId: claims.gid, clientTarget: claims.tgt }
}

export const deviceAttributionDeps: DeviceAttributionDeps = {
  verify: (token) => verifyLoopbackClientToken(token, mcpJwks(env.apiUrl), { issuer: env.mcpOauthIssuer! }),
  loadGrant: (id) =>
    prisma.mcpClientGrant.findUnique({
      where: { id },
      select: {
        kind: true,
        organizationId: true,
        memberId: true,
        deviceId: true,
        oauthClientId: true,
        resource: true,
        revokedAt: true,
        expiresAt: true,
      },
    }),
}
