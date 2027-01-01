import type { MiddlewareHandler } from 'hono'
import { db, orm, prepared, text } from '@checkrail-ai/database'
import { expiredDeviceAccessToken, verifyDeviceAccessToken, type DeviceAccessClaims } from '../lib/tokens.js'
import { cachedPlanRefusal } from '../lib/plan-access.js'

export interface DeviceContext {
  organizationId: string
  memberId: string
  deviceId: string
  tokenId: string
}

declare module 'hono' {
  interface ContextVariableMap {
    device: DeviceContext
    /** Set when the 401 is for a well-formed token of ours that has only expired. */
    deviceTokenExpired: boolean
  }
}

export interface LiveDeviceSessionDeps {
  loadDeviceToken(id: string): Promise<{
    revokedAt: Date | null
    expiresAt: Date
    deviceId: string | null
    memberId: string
    organizationId: string
  } | null>
  loadMember(id: string): Promise<{ active: boolean; organizationId: string } | null>
  loadDevice(id: string): Promise<{ revokedAt: Date | null; organizationId: string; memberId: string } | null>
  /** Whether this member's device still holds an unrevoked, unexpired token (the family a refresh rotates within). */
  hasLiveDeviceToken?(family: { organizationId: string; memberId: string; deviceId: string | null }, now: Date): Promise<boolean>
  now?: () => Date
}

export type LiveDeviceSessionResult =
  | { ok: true; deviceId: string }
  | { ok: false; status: 401 | 409; error: 'token_revoked' | 'access_revoked' | 'invalid_token' | 'device_not_registered' }

const deviceToken = prepared(
  db.prepare({ id: text }, (p) =>
    orm.DeviceToken.where((t) => t.id.eq(p.id)).select('revokedAt', 'expiresAt', 'deviceId', 'memberId', 'organizationId').prepared.first(),
  ),
)
const member = prepared(
  db.prepare({ id: text }, (p) => orm.Member.where((m) => m.id.eq(p.id)).select('active', 'organizationId').prepared.first()),
)
const device = prepared(
  db.prepare({ id: text }, (p) => orm.Device.where((d) => d.id.eq(p.id)).select('revokedAt', 'organizationId', 'memberId').prepared.first()),
)

export const defaultDeviceSessionDeps: LiveDeviceSessionDeps = {
  loadDeviceToken: (id) => deviceToken({ id }),
  loadMember: (id) => member({ id }),
  loadDevice: (id) => device({ id }),
  hasLiveDeviceToken: async (family, now) =>
    (await orm.DeviceToken.where({ ...family, revokedAt: null })
      .where((t) => t.expiresAt.gt(now))
      .select('id')
      .first()) !== null,
}

/**
 * Mirrors apps/api/src/middleware/device.ts: verifies token liveness/expiry,
 * member active status, token/member org+subject ownership, and registered
 * device existence/revocation/ownership.
 */
export async function verifyLiveDeviceSession(
  claims: Pick<DeviceAccessClaims, 'sub' | 'org' | 'tid' | 'did'>,
  deps: LiveDeviceSessionDeps = defaultDeviceSessionDeps,
  opts: { acceptRotated?: boolean } = {},
): Promise<LiveDeviceSessionResult> {
  const now = (deps.now ?? (() => new Date()))()
  const [tokenRow, member] = await Promise.all([
    deps.loadDeviceToken(claims.tid),
    deps.loadMember(claims.sub),
  ])
  if (!tokenRow) return { ok: false, status: 401, error: 'token_revoked' }
  if (tokenRow.revokedAt || tokenRow.expiresAt <= now) {
    // A tunnel outlives the token row it connected with: a refresh revokes that row and mints a
    // successor for the same device. Re-checks accept that while the family still has a live token;
    // revoking the family (logout, replay), the device or the Member still closes the tunnel.
    const family = { organizationId: tokenRow.organizationId, memberId: tokenRow.memberId, deviceId: tokenRow.deviceId }
    const rotated =
      opts.acceptRotated && tokenRow.deviceId !== null && deps.hasLiveDeviceToken && (await deps.hasLiveDeviceToken(family, now))
    if (!rotated) return { ok: false, status: 401, error: 'token_revoked' }
  }
  if (!member || !member.active) {
    return { ok: false, status: 401, error: 'access_revoked' }
  }
  if (
    tokenRow.memberId !== claims.sub ||
    tokenRow.organizationId !== claims.org ||
    member.organizationId !== claims.org
  ) {
    return { ok: false, status: 401, error: 'invalid_token' }
  }

  const deviceId = tokenRow.deviceId ?? claims.did
  if (!deviceId) {
    return { ok: false, status: 409, error: 'device_not_registered' }
  }
  const device = await deps.loadDevice(deviceId)
  if (
    !device ||
    device.revokedAt ||
    device.organizationId !== claims.org ||
    device.memberId !== claims.sub
  ) {
    return { ok: false, status: 401, error: 'access_revoked' }
  }

  return { ok: true, deviceId }
}

export function requireDevice(deps: LiveDeviceSessionDeps = defaultDeviceSessionDeps): MiddlewareHandler {
  return async (c, next) => {
    const header = c.req.header('authorization')
    if (!header?.startsWith('Bearer ')) return c.json({ error: 'unauthenticated' }, 401)
    const token = header.slice('Bearer '.length)
    const claims = verifyDeviceAccessToken(token)
    if (!claims) {
      if (expiredDeviceAccessToken(token)) c.set('deviceTokenExpired', true)
      return c.json({ error: 'invalid_token' }, 401)
    }

    const session = await verifyLiveDeviceSession(claims, deps)
    if (!session.ok) return c.json({ error: session.error }, session.status)

    const refusal = await cachedPlanRefusal(claims.org)
    if (refusal) return c.json({ error: refusal.error }, refusal.status)

    c.set('device', {
      organizationId: claims.org,
      memberId: claims.sub,
      deviceId: session.deviceId,
      tokenId: claims.tid,
    })
    await next()
  }
}

/** Extract bearer token without full validation — used for WebSocket upgrade. */
export function bearerToken(c: { req: { header: (name: string) => string | undefined } }): string | null {
  const header = c.req.header('authorization')
  if (!header?.startsWith('Bearer ')) return null
  return header.slice('Bearer '.length)
}
