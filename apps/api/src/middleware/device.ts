import type { MiddlewareHandler } from 'hono'
import { prisma } from '../db.js'
import { verifyDeviceAccessToken } from '../lib/tokens.js'

export interface DeviceContext {
  organizationId: string
  memberId: string
  /** null until /v1/devices/register has been called on this token chain */
  deviceId: string | null
  tokenId: string
}

declare module 'hono' {
  interface ContextVariableMap {
    device: DeviceContext
  }
}

/**
 * Device JWT auth. Verifies signature + expiry, then checks the refresh
 * chain is not revoked and the member is still active — this is the
 * enforcement point for offboarding (member.active = false).
 */
export function requireDevice(opts: { registered?: boolean } = {}): MiddlewareHandler {
  return async (c, next) => {
    const header = c.req.header('authorization')
    if (!header?.startsWith('Bearer ')) return c.json({ error: 'unauthenticated' }, 401)
    const claims = verifyDeviceAccessToken(header.slice('Bearer '.length))
    if (!claims) return c.json({ error: 'invalid_token' }, 401)

    const [tokenRow, member] = await Promise.all([
      prisma.deviceToken.findUnique({ where: { id: claims.tid } }),
      prisma.member.findUnique({ where: { id: claims.sub } }),
    ])
    if (!tokenRow || tokenRow.revokedAt) return c.json({ error: 'token_revoked' }, 401)
    if (!member || !member.active) return c.json({ error: 'access_revoked' }, 401)
    if (
      tokenRow.memberId !== claims.sub ||
      tokenRow.organizationId !== claims.org ||
      member.organizationId !== claims.org
    ) {
      return c.json({ error: 'invalid_token' }, 401)
    }

    const deviceId = tokenRow.deviceId ?? claims.did
    if (opts.registered !== false && !deviceId) {
      return c.json({ error: 'device_not_registered' }, 409)
    }
    if (deviceId) {
      const device = await prisma.device.findUnique({ where: { id: deviceId } })
      if (
        !device ||
        device.revokedAt ||
        device.organizationId !== claims.org ||
        device.memberId !== claims.sub
      ) {
        return c.json({ error: 'access_revoked' }, 401)
      }
    }

    c.set('device', {
      organizationId: claims.org,
      memberId: claims.sub,
      deviceId,
      tokenId: claims.tid,
    })
    await next()
  }
}
