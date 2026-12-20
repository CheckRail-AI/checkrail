import { SignJWT } from 'jose'

/** Must match apps/connector-host/src/index.ts. */
export const GATEWAY_TOKEN_HEADER = 'x-checkrail-gateway-token'
export const GATEWAY_TOKEN_TYP = 'checkrail-connector-host+jwt'

/**
 * Hosted connectors (ADR-0027): connector-host serves only this gateway, so an upstream on its
 * origin gets a gateway token. Connections live for one request, so a 5-minute token outlives them.
 */
export async function connectorHostHeaders(
  url: URL,
  config: { origin?: string; secret?: string },
): Promise<Record<string, string>> {
  if (!config.origin || !config.secret || url.origin !== config.origin) return {}
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256', typ: GATEWAY_TOKEN_TYP })
    .setIssuer('checkrail-gateway')
    .setAudience(config.origin)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(config.secret))
  return { [GATEWAY_TOKEN_HEADER]: token }
}
