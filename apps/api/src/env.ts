import 'dotenv/config'
import { parseKek } from '@checkrail-ai/credential-broker'
import { assertProductionSecrets, isLocalhostOrigin } from './lib/self-hosted-secrets.js'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required env var ${name}`)
  return value
}

function optional(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value || undefined
}

/** Default container ports of admin, api, gateway and connector-host. */
const CONTAINER_PORTS = new Set(['3000', '3001', '3002', '3003'])

/**
 * Coolify Domains use `https://host:containerPort` while public TLS is on :443, so
 * a container port is stripped (`URL` already drops an explicit `:443`). Any other
 * https port is kept: a self-hosted `https://host:8443` must round-trip, or the
 * desktop rejects SkillPack download URLs that do not match its API origin.
 * ponytail: a real public https port in 3000-3003 is mistaken for a container port;
 * the upgrade path is an explicit opt-in to stripping (e.g. a Coolify flag).
 */
function publicOrigin(raw: string): string {
  const url = new URL(raw.trim())
  if (url.protocol === 'https:' && CONTAINER_PORTS.has(url.port)) url.port = ''
  return url.origin
}

/** Optional HTTPS origin validator (e.g. POSTHOG_HOST). */
function httpsOrigin(raw: string, name: string): string {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new Error(`${name} must be a valid https:// URL (got ${JSON.stringify(raw)})`)
  }
  if (url.protocol !== 'https:') {
    throw new Error(`${name} must use https:// (got ${JSON.stringify(raw)})`)
  }
  return url.origin
}

/** Resolves optional server-side analytics env; always off on self-hosted installs (ADR-0026). */
export function resolveProductAnalyticsEnv(
  raw: Record<string, string | undefined>,
  mode: 'cloud' | 'self_hosted',
) {
  if (mode !== 'cloud') {
    return {
      posthogKey: undefined,
      posthogHost: 'https://eu.i.posthog.com',
      ga4MeasurementId: undefined,
      ga4ApiSecret: undefined,
    }
  }
  const read = (k: string) => raw[k]?.trim() || undefined
  const posthogKey = read('POSTHOG_KEY')
  return {
    posthogKey,
    posthogHost: posthogKey
      ? httpsOrigin(read('POSTHOG_HOST') ?? 'https://eu.i.posthog.com', 'POSTHOG_HOST')
      : 'https://eu.i.posthog.com',
    ga4MeasurementId: read('GA4_MEASUREMENT_ID'),
    ga4ApiSecret: read('GA4_API_SECRET'),
  }
}

const deploymentModeRaw = optional('DEPLOYMENT_MODE') ?? 'cloud'
if (deploymentModeRaw !== 'cloud' && deploymentModeRaw !== 'self_hosted') {
  throw new Error(`DEPLOYMENT_MODE must be "cloud" or "self_hosted" (got ${JSON.stringify(deploymentModeRaw)})`)
}
const deploymentMode: 'cloud' | 'self_hosted' = deploymentModeRaw
const isSelfHosted = deploymentMode === 'self_hosted'
const isProduction = process.env.NODE_ENV === 'production'

const betterAuthSecret = required('BETTER_AUTH_SECRET')
const deviceJwtSecret = required('DEVICE_JWT_SECRET')
const blobSigningSecret = optional('BLOB_SIGNING_SECRET')
const connectorHostSecret = optional('CONNECTOR_HOST_SECRET')
const platformBootstrapSecret = optional('PLATFORM_BOOTSTRAP_SECRET')
const betterAuthUrlRaw = optional('BETTER_AUTH_URL')
const betterAuthUrl = publicOrigin(betterAuthUrlRaw ?? 'http://localhost:3001')
const adminOriginRaw = optional('ADMIN_ORIGIN')
const adminOrigin = publicOrigin(adminOriginRaw ?? 'http://localhost:3000')
const mcpOauthIssuer =
  optional('MCP_OAUTH_ISSUER') ?? `${betterAuthUrl}/oauth/mcp`
const mcpOauthPrivateKey = optional('MCP_OAUTH_PRIVATE_KEY')
const mcpOauthKid = optional('MCP_OAUTH_KID') ?? (isProduction ? required('MCP_OAUTH_KID') : 'dev-mcp-key')
// Public origin of the gateway (ADR-0019 Org endpoint). Unset = the AS grants no
// gateway resources. Dev defaults to the local gateway.
const gatewayUrlRaw = optional('GATEWAY_URL') ?? (isProduction ? undefined : 'http://localhost:3002')
const gatewayUrl = gatewayUrlRaw ? publicOrigin(gatewayUrlRaw) : undefined
if (isProduction && gatewayUrl && !gatewayUrl.startsWith('https://')) {
  throw new Error(`GATEWAY_URL must use HTTPS in production (got ${JSON.stringify(gatewayUrl)})`)
}
// Self-hosted needs no license (ADR-0026): it serves the one org named here.
if (isSelfHosted && optional('CHECKRAIL_LICENSE') && !optional('CHECKRAIL_ORG_SLUG')) {
  throw new Error(
    'CHECKRAIL_LICENSE is no longer read: set CHECKRAIL_ORG_SLUG to the slug the license carried, then remove CHECKRAIL_LICENSE and LICENSE_VERIFY_KEY (docs/self-hosting.md)',
  )
}
const selfHostedOrgSlug = isSelfHosted ? required('CHECKRAIL_ORG_SLUG') : undefined
if (selfHostedOrgSlug && !/^[a-z0-9-]{2,64}$/.test(selfHostedOrgSlug)) {
  throw new Error(
    `CHECKRAIL_ORG_SLUG must be 2-64 lowercase letters, digits or hyphens (got ${JSON.stringify(selfHostedOrgSlug)})`,
  )
}

if (isProduction) {
  if (!betterAuthUrlRaw || isLocalhostOrigin(betterAuthUrl)) {
    throw new Error(
      `BETTER_AUTH_URL must be set to a non-localhost origin in production (got ${JSON.stringify(betterAuthUrl)})`,
    )
  }
  if (!adminOriginRaw || isLocalhostOrigin(adminOrigin)) {
    throw new Error(
      `ADMIN_ORIGIN must be set to a non-localhost origin in production (got ${JSON.stringify(adminOrigin)})`,
    )
  }
  if (!mcpOauthIssuer.startsWith('https://')) {
    throw new Error(
      `MCP_OAUTH_ISSUER must use HTTPS in production (got ${JSON.stringify(mcpOauthIssuer)}; check BETTER_AUTH_URL / SERVICE_URL_API)`,
    )
  }
  if (!mcpOauthPrivateKey) {
    throw new Error('Missing required env var MCP_OAUTH_PRIVATE_KEY')
  }
}

const smtpHost = optional('SMTP_HOST')
const smtpPort = Number(optional('SMTP_PORT') ?? 587)
if (smtpHost && !(Number.isInteger(smtpPort) && smtpPort >= 1 && smtpPort <= 65535)) {
  throw new Error(`SMTP_PORT must be a port number (got ${JSON.stringify(process.env.SMTP_PORT)})`)
}
const smtp = smtpHost
  ? {
      host: smtpHost,
      port: smtpPort,
      // true = implicit TLS (port 465); false = STARTTLS when the server offers it.
      secure: process.env.SMTP_SECURE === 'true',
      user: optional('SMTP_USER'),
      password: optional('SMTP_PASSWORD'),
      from: required('SMTP_FROM'),
    }
  : undefined
if (!smtp) console.warn('[mail] SMTP_HOST not set: no email is sent; share invite and reset links from the admin console')

// Dev-only escape hatch so the seed and smoke scripts can sign users up without invitations.
const openSignup = process.env.CHECKRAIL_OPEN_SIGNUP === '1'
// Reverse proxies in front of the API that append to X-Forwarded-For (1 = Coolify's Traefik;
// 2 = Cloudflare in front of it; 0 = none). Rate limits key on the client address it yields.
// Blank means unset (1), as in the gateway.
const trustedProxyHops = Number(process.env.TRUSTED_PROXY_HOPS?.trim() || 1)
if (!Number.isInteger(trustedProxyHops) || trustedProxyHops < 0 || trustedProxyHops > 5) {
  throw new Error(`TRUSTED_PROXY_HOPS must be an integer from 0 to 5 (got ${JSON.stringify(process.env.TRUSTED_PROXY_HOPS)})`)
}
// Cloud self-serve sign-up: anyone may create an account, verify their email and start
// an org. Off until the operator turns it on; it needs SMTP to send the verification email.
const selfServeSignup = process.env.CHECKRAIL_SELF_SERVE_SIGNUP === '1' && deploymentMode === 'cloud'
if (selfServeSignup && !smtp) throw new Error('CHECKRAIL_SELF_SERVE_SIGNUP=1 needs SMTP_HOST: sign-up sends a verification email')
if (openSignup && isProduction) {
  throw new Error('CHECKRAIL_OPEN_SIGNUP=1 is forbidden when NODE_ENV=production')
}

// Platform-wide "Continue with Google": one OAuth client for every org, both or neither.
const googleClientId = optional('GOOGLE_CLIENT_ID')
const googleClientSecret = optional('GOOGLE_CLIENT_SECRET')
if (!googleClientId !== !googleClientSecret) throw new Error('Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither')
const google = googleClientId && googleClientSecret ? { clientId: googleClientId, clientSecret: googleClientSecret } : undefined

// Platform operator IdP group sync: bind strictly to a configured vendor org (and optional pinned issuer).
const platformOperatorSsoProviderId = optional('PLATFORM_OPERATOR_SSO_PROVIDER_ID')
const platformOperatorSsoOrgId = optional('PLATFORM_OPERATOR_SSO_ORG_ID')
const platformOperatorSsoIssuerRaw = optional('PLATFORM_OPERATOR_SSO_ISSUER')
const platformOperatorSsoIssuer = platformOperatorSsoIssuerRaw
  ? (() => {
      let url: URL
      try {
        url = new URL(platformOperatorSsoIssuerRaw)
      } catch {
        throw new Error(`PLATFORM_OPERATOR_SSO_ISSUER must be a valid https:// URL (got ${JSON.stringify(platformOperatorSsoIssuerRaw)})`)
      }
      if (url.protocol !== 'https:') {
        throw new Error(`PLATFORM_OPERATOR_SSO_ISSUER must use https:// (got ${JSON.stringify(platformOperatorSsoIssuerRaw)})`)
      }
      return platformOperatorSsoIssuerRaw
    })()
  : undefined
if (platformOperatorSsoProviderId && !platformOperatorSsoOrgId) {
  throw new Error('PLATFORM_OPERATOR_SSO_ORG_ID is required when PLATFORM_OPERATOR_SSO_PROVIDER_ID is set')
}

if (isProduction || isSelfHosted) {
  assertProductionSecrets(
    {
      betterAuthSecret,
      deviceJwtSecret,
      ...(blobSigningSecret ? { blobSigningSecret } : {}),
      ...(connectorHostSecret ? { connectorHostSecret } : {}),
      ...(platformBootstrapSecret ? { platformBootstrapSecret } : {}),
    },
    isProduction ? 'production' : 'self_hosted',
  )
}

export const env = {
  databaseUrl: required('DATABASE_URL'),
  betterAuthSecret,
  betterAuthUrl,
  deviceJwtSecret,
  port: Number(process.env.PORT ?? 3001),
  adminOrigin,
  mcpOauthIssuer,
  mcpOauthPrivateKey,
  mcpOauthKid,
  gatewayUrl,
  /** Hosted connectors (ADR-0027): connector-host's public origin, offered as directory templates; unset = hidden. */
  connectorHostUrl: optional('CONNECTOR_HOST_URL') ? publicOrigin(optional('CONNECTOR_HOST_URL')!) : undefined,
  /**
   * Where the API itself calls the gateway (e.g. a private network address);
   * defaults to GATEWAY_URL. Tokens are still minted for the public origin.
   */
  gatewayInternalUrl: (optional('GATEWAY_INTERNAL_URL') ?? gatewayUrl)?.replace(/\/+$/, ''),
  /** Extra hosted Agent Client callbacks (exact https URLs, comma-separated) for /v1/mcp and the Org endpoint. */
  mcpHostedRedirectUris: (optional('MCP_OAUTH_HOSTED_REDIRECT_URIS') ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v.startsWith('https://')),
  deploymentMode,
  /** Self-hosted: the one org this install serves. */
  selfHostedOrgSlug,
  stripeSecretKey: optional('STRIPE_SECRET_KEY'),
  stripeWebhookSecret: optional('STRIPE_WEBHOOK_SECRET'),
  /** Monthly and yearly prices per plan (ADR-0028); unset = that plan/interval is not sold. */
  stripeStarterPriceId: optional('STRIPE_STARTER_PRICE_ID'),
  stripeStarterYearlyPriceId: optional('STRIPE_STARTER_YEARLY_PRICE_ID'),
  stripeTeamPriceId: optional('STRIPE_TEAM_PRICE_ID'),
  stripeTeamYearlyPriceId: optional('STRIPE_TEAM_YEARLY_PRICE_ID'),
  stripeBusinessPriceId: optional('STRIPE_BUSINESS_PRICE_ID'),
  stripeBusinessYearlyPriceId: optional('STRIPE_BUSINESS_YEARLY_PRICE_ID'),
  stripeEnterprisePriceId: optional('STRIPE_ENTERPRISE_PRICE_ID'),
  platformOperatorIdpGroup: optional('PLATFORM_OPERATOR_IDP_GROUP'),
  /** The CheckRail-owned SSO provider (its Provider ID): the only one whose group claim is honored. */
  platformOperatorSsoProviderId,
  /** Vendor organizationId that owns PLATFORM_OPERATOR_SSO_PROVIDER_ID. Required when provider ID is set. */
  platformOperatorSsoOrgId,
  /** Optional pinned HTTPS issuer URL for PLATFORM_OPERATOR_SSO_PROVIDER_ID. */
  platformOperatorSsoIssuer,
  /** One-time cloud bootstrap for first platform operator (remove after use). */
  platformBootstrapSecret,
  /** Credential broker KEK (ADR-0020): base64 of 32 bytes; unset = linking disabled. Same value on the gateway. */
  credentialKek: parseKek(process.env.CHECKRAIL_CREDENTIAL_KEK),
  /** Operator key for TypeSafe judgments (risk signals, triage, catalog rerank). Unset = off. */
  typesafeApiKey: optional('TYPESAFE_API_KEY'),
  /** Platform-wide SMTP; unset = email off, links shown in the admin console. */
  smtp,
  openSignup,
  selfServeSignup,
  /** Google sign-in for everyone (callback: BETTER_AUTH_URL/api/auth/callback/google); unset = off. */
  google,
  trustedProxyHops,
  /** Optional server-side funnel analytics (cloud only; always off when self-hosted — ADR-0026). */
  ...resolveProductAnalyticsEnv(process.env, deploymentMode),
}

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60
export const REFRESH_TOKEN_TTL_DAYS = 30
export const AUTH_CODE_TTL_SECONDS = 5 * 60
