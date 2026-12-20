import 'dotenv/config'
import { parseKek } from '@checkrail-ai/credential-broker'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required env var ${name}`)
  return value
}

const isProduction = process.env.NODE_ENV === 'production'
const optional = (name: string) => process.env[name]?.trim() || undefined
/** Default container ports of admin, api, gateway and connector-host. */
const CONTAINER_PORTS = new Set(['3000', '3001', '3002', '3003'])
/**
 * Must match the API's publicOrigin (apps/api/src/env.ts): it mints audiences and pins
 * connector-host from the same URLs. Coolify's `https://host:containerPort` means :443, so a
 * container port is stripped (`URL` drops an explicit `:443`); any other https port is kept.
 */
function origin(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const url = new URL(raw.trim())
  if (url.protocol === 'https:' && CONTAINER_PORTS.has(url.port)) url.port = ''
  return url.origin
}

const PLACEHOLDER_PATTERNS = [
  'change-me',
  'replace-with',
  'dev-only',
  'dev-connector-host-secret',
  'smoke-build-only',
  'changeme',
  'placeholder',
  'dev-secret',
  'test-secret',
  'your-secret',
  'example-secret',
] as const

function isPlaceholderSecret(value: string): boolean {
  const lower = value.toLowerCase()
  return PLACEHOLDER_PATTERNS.some((pattern) => lower.includes(pattern))
}

function assertStrongGatewaySecret(name: string, value: string, modeLabel: string): void {
  if (isPlaceholderSecret(value)) {
    throw new Error(`${name} must be a unique secret — do not use .env.example placeholders in ${modeLabel}`)
  }
  if (value.length < 32) {
    throw new Error(`${name} must be at least 32 characters for ${modeLabel}`)
  }
}

function isLocalhostOrigin(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase()
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '127.0.0.1' ||
      host === '[::1]' ||
      host === '::1'
    )
  } catch {
    return true
  }
}

/** Validate gateway secrets and origins in production (cloud & self_hosted) and self_hosted installs. */
export function assertGatewayProductionEnv(raw: Record<string, string | undefined>): void {
  const prod = raw.NODE_ENV === 'production'
  const selfHosted = raw.DEPLOYMENT_MODE === 'self_hosted'
  if (!prod && !selfHosted) return

  const modeLabel = prod ? 'production' : 'self_hosted'
  const deviceJwtSecret = raw.DEVICE_JWT_SECRET?.trim()
  if (!deviceJwtSecret) throw new Error('Missing required env var DEVICE_JWT_SECRET')
  assertStrongGatewaySecret('DEVICE_JWT_SECRET', deviceJwtSecret, modeLabel)

  const connectorHostSecret = raw.CONNECTOR_HOST_SECRET?.trim()
  if (connectorHostSecret) {
    assertStrongGatewaySecret('CONNECTOR_HOST_SECRET', connectorHostSecret, modeLabel)
    if (connectorHostSecret === deviceJwtSecret) {
      throw new Error(`CONNECTOR_HOST_SECRET must be distinct from DEVICE_JWT_SECRET in ${modeLabel}`)
    }
  }

  if (prod) {
    const adminOriginRaw = raw.ADMIN_ORIGIN?.trim()
    if (!adminOriginRaw || isLocalhostOrigin(adminOriginRaw)) {
      throw new Error(
        `ADMIN_ORIGIN must be set to a non-localhost origin in production (got ${JSON.stringify(adminOriginRaw)})`,
      )
    }
  }
}

assertGatewayProductionEnv(process.env)

/** Reverse proxies that append to X-Forwarded-For (default 1). Invalid values fail loudly, as in the API. */
export function trustedProxyHops(raw = process.env.TRUSTED_PROXY_HOPS): number {
  const trimmed = raw?.trim()
  if (!trimmed) return 1
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 5) {
    throw new Error(`TRUSTED_PROXY_HOPS must be an integer from 0 to 5 (got ${JSON.stringify(raw)})`)
  }
  return parsed
}

export const env = {
  databaseUrl: required('DATABASE_URL'),
  deviceJwtSecret: required('DEVICE_JWT_SECRET'),
  apiUrl: process.env.API_URL ?? 'http://localhost:3001',
  port: Number(process.env.PORT ?? 3002),
  /** Read once at boot so a bad value stops the gateway instead of keying rate limits on the wrong address. */
  trustedProxyHops: trustedProxyHops(),
  /**
   * Org endpoint (ADR-0019): this gateway's public origin (the token audience) and
   * the MCP OAuth issuer it trusts. Both must be set, or /org/* answers 404.
   * Dev defaults match the API's. JWKS are fetched from API_URL.
   */
  gatewayUrl: origin(optional('GATEWAY_URL') ?? (isProduction ? undefined : 'http://localhost:3002')),
  mcpOauthIssuer: (optional('MCP_OAUTH_ISSUER') ?? (isProduction ? undefined : 'http://localhost:3001/oauth/mcp'))?.replace(/\/+$/, ''),
  /** Credential broker KEK (ADR-0020), same value as the API's; unset = `oauth` upstreams are not linked. */
  credentialKek: parseKek(process.env.CHECKRAIL_CREDENTIAL_KEK),
  /**
   * Hosted connectors (ADR-0027): connector-host's public origin and the secret it shares with
   * this gateway. Upstreams on that origin get a short-lived gateway token; unset = none do.
   */
  connectorHostUrl: origin(optional('CONNECTOR_HOST_URL')),
  connectorHostSecret: optional('CONNECTOR_HOST_SECRET'),
  /** Admin UI origin, for the "link your account" page in tool errors. */
  adminUrl: origin(optional('ADMIN_ORIGIN') ?? (isProduction ? undefined : 'http://localhost:3000')),
}
