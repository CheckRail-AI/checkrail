import {
  createHash,
  createPublicKey,
  randomBytes,
  KeyObject,
  timingSafeEqual,
} from "node:crypto";
import {
  exportJWK,
  importPKCS8,
  jwtVerify,
  SignJWT,
  type JWTPayload,
} from "jose";
import { CLIENT_TARGET_IDS, type ClientTarget } from "@checkrail-ai/manifest-schema";
import { verifyPkceS256 } from "./pkce.js";

export const MCP_SCOPE = "mcp";
/** CheckRail MCP Server scopes (ADR-0014). The member's role still caps every tool. */
export const CHECKRAIL_READ_SCOPE = "checkrail:read";
export const CHECKRAIL_AUTHOR_SCOPE = "checkrail:author";
export const CONTROL_PLANE_SCOPES = [CHECKRAIL_READ_SCOPE, CHECKRAIL_AUTHOR_SCOPE] as const;
/** Path of the CheckRail MCP Server on the API origin. */
export const CONTROL_PLANE_MCP_PATH = "/v1/mcp";
/** Org endpoint (ADR-0019): `{GATEWAY_URL}/org/{orgSlug}/mcp`, optionally `/{serverId}`. */
export function orgEndpointPath(orgSlug: string, serverId?: string | null): string {
  return `/org/${encodeURIComponent(orgSlug)}/mcp${serverId ? `/${serverId}` : ""}`;
}
/** Its server id: InvocationEvents and the seeded CheckRail Admins bundle entry. */
export const CHECKRAIL_MCP_SERVER_ID = "checkrail";
export const cursorRedirectUris = [
  "cursor://anysphere.cursor-mcp/oauth/callback",
  "http://localhost:8787/callback",
  "http://127.0.0.1:8787/callback",
] as const;

/**
 * Hosted Agent Clients' exact callbacks. Allowed for the control-plane resource
 * (/v1/mcp) and the gateway Org endpoint — never for device loopback resources.
 * ponytail: exact-match allowlist for open DCR. Clients without a fixed callback
 * (Copilot Studio) are admin-registered per org instead (ADR-0019 §4); operators
 * can still add exact callbacks per deployment via MCP_OAUTH_HOSTED_REDIRECT_URIS.
 */
export const hostedRedirectUris = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
  // Gemini Enterprise custom MCP data store (no DCR: an admin pre-registers the client).
  "https://vertexaisearch.cloud.google.com/oauth-redirect",
  // Microsoft 365 Copilot agents (OAuth 2.1 MCP plugins).
  "https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect",
  // Google Antigravity (App, CLI, IDE).
  "https://antigravity.google/oauth-callback",
] as const;

export interface PublicMcpClient {
  clientId: ClientTarget;
  clientName: string;
  redirectUris: readonly string[];
}

export const publicMcpClients: Record<ClientTarget, PublicMcpClient> = {
  cursor: {
    clientId: "cursor",
    clientName: "Cursor",
    redirectUris: cursorRedirectUris,
  },
  "claude-code": {
    clientId: "claude-code",
    clientName: "Claude Code",
    redirectUris: [
      "http://localhost:41842/callback",
      "http://127.0.0.1:41842/callback",
    ],
  },
  "gemini-cli": {
    clientId: "gemini-cli",
    clientName: "Gemini CLI",
    redirectUris: [
      "http://localhost/oauth2callback",
      "http://127.0.0.1/oauth2callback",
    ],
  },
  // Google Antigravity uses https://antigravity.google/oauth-callback for remote MCP
  // (allowed on /v1/mcp and the Org endpoint, never device loopback); loopback paths stay
  // for local loopback grants.
  antigravity: {
    clientId: "antigravity",
    clientName: "Antigravity",
    redirectUris: [
      "https://antigravity.google/oauth-callback",
      "http://localhost/oauth2callback",
      "http://127.0.0.1/oauth2callback",
    ],
  },
  vscode: {
    clientId: "vscode",
    clientName: "Visual Studio Code",
    redirectUris: [
      "http://127.0.0.1:33418/",
      "http://127.0.0.1/",
    ],
  },
  "copilot-cli": {
    clientId: "copilot-cli",
    clientName: "GitHub Copilot CLI",
    redirectUris: [
      "http://localhost/callback",
      "http://127.0.0.1/callback",
    ],
  },
  codex: {
    clientId: "codex",
    clientName: "Codex CLI",
    redirectUris: [
      "http://localhost/callback",
      "http://127.0.0.1/callback",
    ],
  },
  // ponytail: OpenCode's default callback as remembered from its source (port 19876), unverified:
  // the docs only say `oauth.redirect_uri` and `callback_port` are configurable. It registers by
  // DCR, where any loopback callback is accepted; this entry only names it.
  opencode: {
    clientId: "opencode",
    clientName: "OpenCode",
    redirectUris: [
      "http://127.0.0.1:19876/mcp/oauth/callback",
      "http://localhost:19876/mcp/oauth/callback",
    ],
  },
};

export function buildAuthorizationServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    revocation_endpoint: `${issuer}/revoke`,
    registration_endpoint: `${issuer}/register`,
    jwks_uri: `${issuer}/jwks`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    // `none` (DCR + PKCE) stays listed: claude.ai needs it before it will use CIMD/DCR.
    token_endpoint_auth_methods_supported: [...TOKEN_ENDPOINT_AUTH_METHODS],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: [MCP_SCOPE, ...CONTROL_PLANE_SCOPES],
    // RFC 9207: every authorization response carries `iss`. Without this ChatGPT
    // falls back to a per-connection callback that DCR refuses.
    authorization_response_iss_parameter_supported: true,
  };
}

export const TOKEN_ENDPOINT_AUTH_METHODS = ["none", "client_secret_basic", "client_secret_post"] as const;
export type TokenEndpointAuthMethod = (typeof TOKEN_ENDPOINT_AUTH_METHODS)[number];

/** RFC 9728 metadata for the CheckRail MCP Server. */
export function buildProtectedResourceMetadata(resource: string, issuer: string) {
  return {
    resource,
    authorization_servers: [issuer],
    scopes_supported: [...CONTROL_PLANE_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "CheckRail",
  };
}

/**
 * RFC 9207 authorization response: `code` or `error`, plus `state` and `iss`.
 * Every redirect back to a client goes through here, success and error alike.
 */
export function authorizationResponseUrl(
  redirectUri: string,
  issuer: string,
  params: { code: string } | { error: string },
  state?: string,
): string {
  const redirect = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) redirect.searchParams.set(key, value);
  if (state) redirect.searchParams.set("state", state);
  redirect.searchParams.set("iss", issuer);
  return redirect.toString();
}

function isLoopback(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    (url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]")
  );
}

function parseRedirectUri(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

export function validateRedirectUri(
  requested: string,
  registeredUris: readonly string[],
): boolean {
  const requestedUrl = parseRedirectUri(requested);
  if (!requestedUrl) return false;

  return registeredUris.some((registered) => {
    if (requested === registered) return true;
    const registeredUrl = parseRedirectUri(registered);
    if (!registeredUrl || !isLoopback(requestedUrl) || !isLoopback(registeredUrl)) {
      return false;
    }
    return (
      requestedUrl.protocol === registeredUrl.protocol &&
      requestedUrl.hostname === registeredUrl.hostname &&
      requestedUrl.pathname === registeredUrl.pathname &&
      requestedUrl.search === registeredUrl.search
    );
  });
}

export type ClientRegistrationResult =
  | {
      ok: true;
      value: {
        applicationType: "native" | "web";
        tokenEndpointAuthMethod: TokenEndpointAuthMethod;
        redirectUris: string[];
        clientName: string | null;
      };
    }
  | { ok: false; error: string; detail: string };

/** Loopback callbacks and Cursor's exact scheme — the only redirects device loopback grants accept. */
export function isNativeRedirect(value: string): boolean {
  const url = parseRedirectUri(value);
  return url !== null && (isLoopback(url) || cursorRedirectUris.includes(value as never));
}

const IPV4_LOOPBACK_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/**
 * True for any loopback callback (http or https on localhost, *.localhost,
 * 127.0.0.0/8, or [::1]) or custom-scheme native callback. Never auto-approve
 * these without explicit user consent, because another local process can listen
 * on an ephemeral loopback port.
 */
export function isLoopbackOrNativeRedirect(value: string): boolean {
  const url = parseRedirectUri(value);
  if (!url) return true;
  if (url.protocol !== "https:") return true;
  const host = url.hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    IPV4_LOOPBACK_RE.test(host) ||
    host === "[::1]" ||
    host === "::1"
  );
}

/**
 * Whether GET /oauth/mcp/authorize may skip the consent screen and auto-issue a code.
 * Only permitted for non-loopback HTTPS callbacks that match the previously consented
 * redirect_uri verbatim and request no new scopes.
 */
export function canSkipConsent(
  request: { redirectUri: string; scope: string },
  grant: { scope: string; redirectUri: string | null } | null,
): boolean {
  if (!grant || !grant.redirectUri) return false;
  if (isLoopbackOrNativeRedirect(request.redirectUri)) return false;
  if (grant.redirectUri !== request.redirectUri) return false;
  const granted = new Set(grant.scope.split(" "));
  return request.scope.split(" ").every((s) => granted.has(s));
}

/**
 * The Gemini app's per-user, per-connector callback (`user_bound_custom-mcp-{googleUserId}-{connector}`).
 * Registerable, but never allowlisted by value: the client lands pending for an admin (ADR-0019 §4).
 * ponytail: shape-matched on Google's three redirect hosts; tighten if Google publishes a fixed callback.
 */
const GEMINI_APP_REDIRECT =
  /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ra]\/user_bound_custom-mcp-[\w-]+$/;

export function isHostedRedirect(value: string, extraHosted: readonly string[] = []): boolean {
  return (
    (hostedRedirectUris as readonly string[]).includes(value) ||
    extraHosted.includes(value) ||
    GEMINI_APP_REDIRECT.test(value)
  );
}

/**
 * Clients are registered public (`none` + PKCE S256) unless every callback is a
 * hosted (https) one and the client asks for `client_secret_basic`/`_post`:
 * Microsoft 365 Copilot's DCR reportedly needs a secret back. A secret on
 * an open DCR client proves nothing about who registered it — PKCE still binds
 * every code, and the redirect allowlist below is what confines who can register.
 * Native clients cannot keep a secret, so they are always public (RFC 8252 §8.5).
 */
export function validateClientRegistration(
  input: Record<string, unknown>,
  extraHosted: readonly string[] = [],
): ClientRegistrationResult {
  if (
    input.application_type !== undefined &&
    input.application_type !== "native" &&
    input.application_type !== "web"
  ) {
    return {
      ok: false,
      error: "invalid_client_metadata",
      detail: "application_type must be native or web",
    };
  }
  if (
    !Array.isArray(input.redirect_uris) ||
    input.redirect_uris.length === 0 ||
    input.redirect_uris.length > 10 ||
    input.redirect_uris.some((value) => typeof value !== "string")
  ) {
    return {
      ok: false,
      error: "invalid_redirect_uri",
      detail: "redirect_uris must contain 1-10 URI strings",
    };
  }

  // Clients register several callbacks at once (Cursor also sends its cloud-agent
  // https callback). Register only the native ones (RFC 7591 lets the server trim
  // metadata); authorize later accepts registered URIs only, so dropped ones are unusable.
  const requested = [...new Set(input.redirect_uris as string[])];
  const redirectUris = requested.filter(
    (value) => isNativeRedirect(value) || isHostedRedirect(value, extraHosted),
  );
  if (redirectUris.length === 0) {
    return {
      ok: false,
      error: "invalid_redirect_uri",
      detail: `only loopback callbacks, Cursor's callback, and known hosted connectors are supported (got ${requested.join(", ").slice(0, 300)})`,
    };
  }

  const hostedOnly = !redirectUris.some(isNativeRedirect);
  const requestedAuth = input.token_endpoint_auth_method;
  return {
    ok: true,
    value: {
      applicationType: hostedOnly ? "web" : "native",
      tokenEndpointAuthMethod:
        hostedOnly && (requestedAuth === "client_secret_basic" || requestedAuth === "client_secret_post")
          ? requestedAuth
          : "none",
      redirectUris,
      clientName:
        typeof input.client_name === "string"
          ? input.client_name.slice(0, 200)
          : null,
    },
  };
}

export interface ParsedControlPlaneResource {
  kind: "control_plane";
  resource: string;
}

export interface ParsedGatewayResource {
  kind: "gateway";
  resource: string;
  orgSlug: string;
  /** Null for the aggregated endpoint; set for `/org/{slug}/mcp/{serverId}`. */
  serverId: string | null;
}

export type ParsedMcpResource =
  | ({ kind: "device_loopback" } & ParsedLoopbackResource)
  | ParsedControlPlaneResource
  | ParsedGatewayResource;

const ORG_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** Same pattern as manifest `mcpServers[].id` — no `_`, so `{serverId}__{tool}` never collides. */
const SERVER_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Exactly three resource shapes are grantable: a device loopback MCP URL
 * (ADR-0011), this API's own CheckRail MCP Server (ADR-0014), and the gateway's
 * Org endpoint (ADR-0019) when the gateway origin is configured. Everything
 * else is rejected — do not loosen this into a wildcard.
 */
export function resolveMcpResource(
  value: string,
  apiOrigin: string,
  gatewayOrigin?: string,
): ParsedMcpResource | null {
  const loopback = parseLoopbackResource(value);
  if (loopback) return { kind: "device_loopback", ...loopback };
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return null;
    const path = url.pathname.replace(/\/$/, "");
    if (url.origin === new URL(apiOrigin).origin && path === CONTROL_PLANE_MCP_PATH) {
      return { kind: "control_plane", resource: `${url.origin}${CONTROL_PLANE_MCP_PATH}` };
    }
    if (!gatewayOrigin || url.origin !== new URL(gatewayOrigin).origin) return null;
    const parts = path.split("/").slice(1);
    if (parts[0] !== "org" || parts[2] !== "mcp" || parts.length < 3 || parts.length > 4) return null;
    const orgSlug = decodeURIComponent(parts[1]!);
    const serverId = parts[3] ?? null;
    if (!ORG_SLUG_RE.test(orgSlug) || (serverId !== null && !SERVER_ID_RE.test(serverId))) return null;
    return {
      kind: "gateway",
      resource: `${url.origin}${orgEndpointPath(orgSlug, serverId)}`,
      orgSlug,
      serverId,
    };
  } catch {
    return null;
  }
}

/**
 * Scopes a request may ask for, per resource kind. Omitted scope means the
 * default for that kind. Returns null for anything outside the allowed set.
 */
export function parseRequestedScopes(
  kind: ParsedMcpResource["kind"],
  raw: string | undefined,
): string[] | null {
  const requested = [...new Set((raw ?? "").split(/\s+/).filter(Boolean))];
  if (kind === "device_loopback" || kind === "gateway") {
    if (requested.length === 0) return [MCP_SCOPE];
    return requested.length === 1 && requested[0] === MCP_SCOPE ? [MCP_SCOPE] : null;
  }
  if (requested.length === 0) return [...CONTROL_PLANE_SCOPES];
  return requested.every((s) => (CONTROL_PLANE_SCOPES as readonly string[]).includes(s))
    ? CONTROL_PLANE_SCOPES.filter((s) => requested.includes(s))
    : null;
}

export interface ParsedLoopbackResource {
  deviceId: string;
  clientTarget: ClientTarget;
  serverId: string;
  resource: string;
}

export function parseLoopbackResource(
  value: string,
): ParsedLoopbackResource | null {
  try {
    const url = new URL(value);
    if (
      !isLoopback(url) ||
      !url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (
      parts.length !== 4 ||
      parts[0] !== "mcp" ||
      parts.slice(1).some((part) => !part || part.includes("/"))
    ) {
      return null;
    }
    const [, deviceId, target, serverId] = parts;
    if (!CLIENT_TARGET_IDS.includes(target as ClientTarget)) return null;
    return {
      deviceId: deviceId!,
      clientTarget: target as ClientTarget,
      serverId: serverId!,
      resource: url.toString(),
    };
  } catch {
    return null;
  }
}

export function hashOAuthSecret(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function randomOAuthSecret(bytes = 48): string {
  return randomBytes(bytes).toString("base64url");
}

/** Constant-time check of a presented client secret against its stored sha256. */
export function clientSecretMatches(presented: string, storedHash: string): boolean {
  const a = Buffer.from(hashOAuthSecret(presented), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Token-endpoint client credentials (RFC 6749 §2.3.1): HTTP Basic with
 * form-urlencoded id and secret, or `client_id`/`client_secret` in the body.
 * Returns an error when both are used with different ids, or Basic is malformed.
 */
export function parseClientCredentials(
  authorization: string | undefined,
  body: Record<string, string | undefined>,
):
  | { clientId: string | undefined; clientSecret: string | undefined; method: TokenEndpointAuthMethod }
  | { error: "invalid_client" | "invalid_request" } {
  const basic = authorization?.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i)?.[1];
  if (authorization && !basic && /^Basic\b/i.test(authorization)) return { error: "invalid_client" };
  if (basic) {
    const decoded = Buffer.from(basic, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon < 1) return { error: "invalid_client" };
    let clientId: string;
    let clientSecret: string;
    try {
      const formDecode = (v: string) => decodeURIComponent(v.replace(/\+/g, " "));
      clientId = formDecode(decoded.slice(0, colon));
      clientSecret = formDecode(decoded.slice(colon + 1));
    } catch {
      return { error: "invalid_client" };
    }
    if (body.client_secret) return { error: "invalid_request" };
    if (body.client_id && body.client_id !== clientId) return { error: "invalid_request" };
    return { clientId, clientSecret, method: "client_secret_basic" };
  }
  return {
    clientId: body.client_id || undefined,
    clientSecret: body.client_secret || undefined,
    method: body.client_secret ? "client_secret_post" : "none",
  };
}

/**
 * Confidential clients must authenticate with a matching secret by either
 * method; public clients authenticate by PKCE alone and a presented secret is
 * ignored.
 */
export function authenticateClient(
  client: { tokenEndpointAuthMethod: string; clientSecretHash: string | null },
  presented: { clientSecret: string | undefined },
): boolean {
  if (client.tokenEndpointAuthMethod === "none" && !client.clientSecretHash) return true;
  return (
    client.clientSecretHash !== null &&
    presented.clientSecret !== undefined &&
    clientSecretMatches(presented.clientSecret, client.clientSecretHash)
  );
}

interface AuthorizationCodeRow {
  id: string;
  codeChallenge: string;
  redirectUri: string;
  clientId: string;
  resource: string;
  expiresAt: Date;
}

export interface AuthorizationCodeStore<T extends AuthorizationCodeRow> {
  findCode(hash: string): Promise<T | null>;
  markCodeUsed(id: string, now: Date): Promise<boolean>;
}

export async function consumeAuthorizationCode<T extends AuthorizationCodeRow>(
  store: AuthorizationCodeStore<T>,
  request: {
    code: string;
    verifier: string;
    redirectUri: string;
    clientId: string;
    /** Null = the resource bound at authorize (the token request omitted RFC 8707 `resource`). */
    resource: string | null;
  },
  now = new Date(),
): Promise<T | null> {
  const row = await store.findCode(hashOAuthSecret(request.code));
  if (
    !row ||
    row.expiresAt <= now ||
    row.redirectUri !== request.redirectUri ||
    row.clientId !== request.clientId ||
    (request.resource !== null && row.resource !== request.resource) ||
    !verifyPkceS256(request.verifier, row.codeChallenge)
  ) {
    return null;
  }
  return (await store.markCodeUsed(row.id, now)) ? row : null;
}

interface RefreshTokenRow {
  id: string;
  familyId: string;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
}

export interface RefreshTokenStore<T extends RefreshTokenRow, R> {
  findRefreshToken(hash: string): Promise<T | null>;
  markRefreshTokenUsed(id: string, now: Date): Promise<boolean>;
  createRefreshToken(input: {
    tokenHash: string;
    familyId: string;
    parentId: string;
    expiresAt: Date;
  }): Promise<R>;
  revokeRefreshFamily(familyId: string, now: Date): Promise<void>;
}

export async function rotateRefreshToken<T extends RefreshTokenRow, R>(
  store: RefreshTokenStore<T, R>,
  rawToken: string,
  now = new Date(),
): Promise<{ refreshToken: string; row: R; previous: T } | null> {
  const previous = await store.findRefreshToken(hashOAuthSecret(rawToken));
  if (!previous || previous.expiresAt <= now || previous.revokedAt) return null;
  if (previous.usedAt) {
    await store.revokeRefreshFamily(previous.familyId, now);
    return null;
  }
  if (!(await store.markRefreshTokenUsed(previous.id, now))) {
    await store.revokeRefreshFamily(previous.familyId, now);
    return null;
  }

  const refreshToken = randomOAuthSecret();
  const row = await store.createRefreshToken({
    tokenHash: hashOAuthSecret(refreshToken),
    familyId: previous.familyId,
    parentId: previous.id,
    expiresAt: previous.expiresAt,
  });
  return { refreshToken, row, previous };
}

export interface McpAccessClaims extends JWTPayload {
  org: string;
  /** Device-bound grants only; absent on control-plane and gateway (Agent Client) tokens. */
  did?: string;
  tgt?: ClientTarget;
  azp: string;
  gid: string;
  scope: string;
}

type SigningKey = KeyObject | CryptoKey;

export async function importMcpSigningKey(pem: string): Promise<CryptoKey> {
  return importPKCS8(pem.replace(/\\n/g, "\n"), "ES256");
}

export async function issueMcpAccessToken(
  config: {
    issuer: string;
    privateKey: SigningKey;
    kid: string;
    ttlSeconds: number;
  },
  claims: {
    subject: string;
    organizationId: string;
    deviceId: string | null;
    clientTarget: ClientTarget | null;
    clientId: string;
    grantId: string;
    resource: string;
    scope: string;
  },
): Promise<string> {
  if (config.ttlSeconds <= 0) {
    throw new Error("offline grace is zero; access token issuance is disabled");
  }
  return new SignJWT({
    org: claims.organizationId,
    ...(claims.deviceId ? { did: claims.deviceId } : {}),
    ...(claims.clientTarget ? { tgt: claims.clientTarget } : {}),
    azp: claims.clientId,
    gid: claims.grantId,
    scope: claims.scope,
  })
    .setProtectedHeader({ alg: "ES256", kid: config.kid, typ: "at+jwt" })
    .setIssuer(config.issuer)
    .setSubject(claims.subject)
    .setAudience(claims.resource)
    .setIssuedAt()
    .setJti(randomOAuthSecret(16))
    .setExpirationTime(`${config.ttlSeconds}s`)
    .sign(config.privateKey);
}

/**
 * Verifies issuer, audience and claim shape. Device-bound tokens must carry
 * did + tgt; pass `deviceBound: false` only for control-plane and gateway audiences.
 */
export async function verifyMcpAccessToken(
  token: string,
  key: SigningKey,
  expected: { issuer: string; audience: string; deviceBound?: boolean },
): Promise<McpAccessClaims> {
  // Production loads the signing key as a private CryptoKey; verify with its public half.
  const keyObject = key instanceof KeyObject ? key : KeyObject.from(key);
  const verifyKey = keyObject.type === "private" ? createPublicKey(keyObject) : keyObject;
  const { payload } = await jwtVerify(token, verifyKey, {
    issuer: expected.issuer,
    audience: expected.audience,
    algorithms: ["ES256"],
  });
  const deviceBound = expected.deviceBound ?? true;
  if (
    typeof payload.org !== "string" ||
    typeof payload.sub !== "string" ||
    (deviceBound &&
      (typeof payload.did !== "string" ||
        typeof payload.tgt !== "string" ||
        !CLIENT_TARGET_IDS.includes(payload.tgt as ClientTarget))) ||
    (!deviceBound && (payload.did !== undefined || payload.tgt !== undefined)) ||
    typeof payload.azp !== "string" ||
    typeof payload.gid !== "string" ||
    typeof payload.scope !== "string"
  ) {
    throw new Error("invalid MCP access-token claims");
  }
  return payload as McpAccessClaims;
}

export async function publicJwk(
  privateKey: SigningKey,
  kid: string,
): Promise<Record<string, unknown>> {
  // Production imports the PEM as a non-extractable private CryptoKey, which
  // exportJWK refuses; derive its public half through KeyObject instead.
  const keyObject = privateKey instanceof KeyObject ? privateKey : KeyObject.from(privateKey);
  const publicKey = keyObject.type === "private" ? createPublicKey(keyObject) : keyObject;
  return {
    ...(await exportJWK(publicKey)),
    kid,
    alg: "ES256",
    use: "sig",
  };
}
