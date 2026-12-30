import {
  clientSecretAad,
  discoverEndpoints,
  discoverTokenEndpoint,
  exchangeCode,
  isLoopbackAllowed,
  open,
  pickClientAuthMethod,
  registerClient,
  resourceFor,
  safeFetch,
  tokenAad,
  UpstreamOAuthError,
} from "@checkrail-ai/credential-broker";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { audit } from "../lib/audit.js";
import { auth } from "../auth.js";
import {
  brokerEnabled,
  clientMetadataDocument,
  clientMetadataUrl,
  linkCallbackUrl,
  linkPageUrl,
  linkableOauthServers,
  startLink,
  orgKey,
  orgOauthServers,
  revokeLinkedAccounts,
  sealForOrg,
  upstreamClient,
} from "../lib/linked-accounts.js";
import { hashOAuthSecret } from "../lib/mcp-oauth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { requireMember, requireProductRole } from "../middleware/session.js";

/**
 * Credential broker, API half (ADR-0020): admins set up the org's OAuth
 * app per `auth: oauth` server; each Member links their own account once. Token
 * and secret values are sealed with the org data key and never appear in a
 * response, a log line or audit metadata.
 */
export const linkedAccounts = new Hono();

for (const path of ["/v1/me/linked-accounts", "/v1/me/linked-accounts/*", "/v1/linked-accounts/:serverId/authorize"]) {
  linkedAccounts.use(path, requireMember());
}
for (const path of ["/v1/upstream-oauth-apps", "/v1/upstream-oauth-apps/*", "/v1/linked-accounts/admin/*"]) {
  linkedAccounts.use(path, requireMember(), requireProductRole("admin"));
}

function trustedOrigin(c: Context): boolean {
  return c.req.header("origin") === env.adminOrigin;
}

function disabled(c: Context) {
  return c.json({ error: "broker_disabled", detail: "CHECKRAIL_CREDENTIAL_KEK is not set on this deployment" }, 503);
}

function backToLinkPage(c: Context, serverId: string, outcome: Record<string, string>) {
  const url = new URL(linkPageUrl(serverId));
  for (const [k, v] of Object.entries(outcome)) url.searchParams.set(k, v);
  return c.redirect(url.toString(), 302);
}

/** Back to the consent screen the link started from; the opaque id is bound to the session there. */
function backToConsent(c: Context, pendingAuthorizationId: string, serverId: string, outcome: Record<string, string>) {
  const url = new URL(`${env.mcpOauthIssuer}/authorize/resume`);
  url.searchParams.set("pending", pendingAuthorizationId);
  url.searchParams.set("server", serverId);
  url.searchParams.set("link", outcome.linked ? "linked" : (outcome.error ?? "link_failed"));
  return c.redirect(url.toString(), 302);
}

// --- Member: my linked accounts ----------------------------------------------

linkedAccounts.get("/v1/me/linked-accounts", async (c) => {
  const member = c.get("member");
  const servers = await linkableOauthServers(member.organizationId, member.memberId);
  const apps = await prisma.upstreamOAuthApp.findMany({
    where: { organizationId: member.organizationId, mcpServerId: { in: servers.map((s) => s.id) } },
    include: { linkedAccounts: { where: { memberId: member.memberId } } },
  });
  const appByServer = new Map(apps.map((app) => [app.mcpServerId, app]));
  return c.json({
    enabled: brokerEnabled(),
    servers: servers.map((server) => {
      const app = appByServer.get(server.id);
      const account = app?.linkedAccounts[0];
      return {
        serverId: server.id,
        displayName: server.displayName ?? server.id,
        configured: Boolean(app),
        linked: Boolean(account),
        scopes: server.auth?.type === "oauth" ? (server.auth.scopes ?? []) : [],
        grantedScopes: account?.grantedScopes ?? null,
        lastUsedAt: account?.lastUsedAt ?? null,
        linkedAt: account?.createdAt ?? null,
      };
    }),
  });
});

linkedAccounts.get("/v1/linked-accounts/:serverId/authorize", rateLimit({ windowMs: 60_000, max: 20 }), async (c) => {
  if (!brokerEnabled()) return disabled(c);
  const member = c.get("member");
  const serverId = c.req.param("serverId");
  const started = await startLink(member, serverId, null);
  if ("error" in started) return backToLinkPage(c, serverId, { error: started.error });
  return c.redirect(started.url, 302);
});

linkedAccounts.get("/v1/linked-accounts/callback", rateLimit({ windowMs: 60_000, max: 20 }), async (c) => {
  if (!brokerEnabled()) return disabled(c);
  const state = c.req.query("state");
  if (!state) return c.json({ error: "invalid_request" }, 400);
  const row = await prisma.upstreamLinkState.findUnique({ where: { stateHash: hashOAuthSecret(state) } });
  const app = row ? await prisma.upstreamOAuthApp.findUnique({ where: { id: row.appId } }) : null;
  // `state` is single-use, short-lived and bound to the Member who started the link:
  // member A's state cannot complete a link for member B. The Member comes from the
  // link state and must be the signed-in user, so a link started from an MCP consent
  // screen completes whatever org the session has active.
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  const owner = row
    ? await prisma.member.findFirst({ where: { id: row.memberId, organizationId: row.organizationId, active: true } })
    : null;
  if (!row || !app || row.usedAt || row.expiresAt <= new Date() || !session || !owner || owner.userId !== session.user.id) {
    return c.json({ error: "invalid_state", detail: "this link request is unknown, expired, used, or belongs to someone else" }, 400);
  }
  const member = { organizationId: row.organizationId, memberId: row.memberId, userId: session.user.id };
  const done = (serverId: string, outcome: Record<string, string>) =>
    row.pendingAuthorizationId ? backToConsent(c, row.pendingAuthorizationId, serverId, outcome) : backToLinkPage(c, serverId, outcome);
  const claimed = await prisma.upstreamLinkState.updateMany({
    where: { id: row.id, usedAt: null },
    data: { usedAt: new Date() },
  });
  if (claimed.count !== 1) return c.json({ error: "invalid_state" }, 400);

  const providerError = c.req.query("error");
  const code = c.req.query("code");
  if (providerError || !code) return done(app.mcpServerId, { error: "provider_denied" });

  const server = (await linkableOauthServers(member.organizationId, member.memberId)).find((s) => s.id === app.mcpServerId);
  if (!server) return done(app.mcpServerId, { error: "not_assigned" });
  try {
    const key = await orgKey(member.organizationId);
    const verifier = open(key, row.codeVerifierCiphertext, `link-state:${member.memberId}:${app.id}`).toString("utf8");
    const tokens = await exchangeCode(
      await upstreamClient(app),
      { code, codeVerifier: verifier, redirectUri: linkCallbackUrl(), resource: await resourceFor(server.url!, safeFetch) },
      safeFetch,
    );
    const ids = { organizationId: member.organizationId, memberId: member.memberId, appId: app.id };
    const data = {
      accessTokenCiphertext: await sealForOrg(member.organizationId, tokens.accessToken, tokenAad(ids, "access")),
      refreshTokenCiphertext: tokens.refreshToken
        ? await sealForOrg(member.organizationId, tokens.refreshToken, tokenAad(ids, "refresh"))
        : null,
      accessTokenExpiresAt: tokens.expiresAt,
      grantedScopes: tokens.scope,
      revokedAt: null,
    };
    // Re-linking replaces the old tokens: revoke those at the provider first.
    await revokeLinkedAccounts({ organizationId: member.organizationId, memberId: member.memberId, appId: app.id }, "relinked", {
      memberId: member.memberId,
      userId: member.userId,
    });
    const account = await prisma.linkedAccount.create({ data: { ...ids, ...data } });
    await audit({
      organizationId: member.organizationId,
      actorMemberId: member.memberId,
      actorUserId: member.userId,
      action: "linked_account.link",
      targetType: "linked_account",
      targetId: account.id,
      metadata: { mcpServerId: app.mcpServerId, grantedScopes: tokens.scope, hasRefreshToken: Boolean(tokens.refreshToken) },
    });
    return done(app.mcpServerId, { linked: "1" });
  } catch (error) {
    console.warn(
      `[broker] link failed for server ${app.mcpServerId}:`,
      error instanceof UpstreamOAuthError ? error.code : error instanceof Error ? error.message : error,
    );
    return done(app.mcpServerId, { error: "link_failed" });
  }
});

linkedAccounts.delete("/v1/me/linked-accounts/:serverId", async (c) => {
  if (!trustedOrigin(c)) return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  const member = c.get("member");
  const app = await prisma.upstreamOAuthApp.findUnique({
    where: { organizationId_mcpServerId: { organizationId: member.organizationId, mcpServerId: c.req.param("serverId") } },
  });
  if (!app) return c.json({ error: "not_found" }, 404);
  const revoked = await revokeLinkedAccounts(
    { organizationId: member.organizationId, memberId: member.memberId, appId: app.id },
    "member_unlink",
    { memberId: member.memberId, userId: member.userId },
  );
  return c.json({ ok: true, revoked });
});

// --- Admin: OAuth apps and the member × server grid ---------------------------

linkedAccounts.get("/v1/upstream-oauth-apps", async (c) => {
  const member = c.get("member");
  const [servers, apps, accounts] = await Promise.all([
    orgOauthServers(member.organizationId),
    prisma.upstreamOAuthApp.findMany({ where: { organizationId: member.organizationId } }),
    prisma.linkedAccount.findMany({
      where: { organizationId: member.organizationId },
      include: { app: { select: { mcpServerId: true } } },
      orderBy: { createdAt: "desc" },
    }),
  ]);
  const members = await prisma.member.findMany({
    where: { id: { in: [...new Set(accounts.map((a) => a.memberId))] } },
    select: { id: true, user: { select: { email: true, name: true } } },
  });
  const memberById = new Map(members.map((m) => [m.id, m]));
  const appByServer = new Map(apps.map((app) => [app.mcpServerId, app]));
  return c.json({
    enabled: brokerEnabled(),
    callbackUrl: linkCallbackUrl(),
    servers: servers.map((server) => {
      const app = appByServer.get(server.id);
      return {
        serverId: server.id,
        displayName: server.displayName ?? server.id,
        url: server.url,
        authType: server.auth?.type ?? "oauth",
        scopes: server.auth?.type === "oauth" || server.auth?.type === "client_credentials" ? (server.auth.scopes ?? []) : [],
        // Status only, never a value (as with `secret_configured` in ADR-0003).
        app: app
          ? {
              clientId: app.clientId,
              secretConfigured: Boolean(app.clientSecretCiphertext),
              source: app.source,
              issuer: app.issuer,
              authorizationEndpoint: app.authorizationEndpoint,
              tokenEndpoint: app.tokenEndpoint,
              revocationEndpoint: app.revocationEndpoint,
            }
          : null,
      };
    }),
    linkedAccounts: accounts.map((account) => ({
      id: account.id,
      serverId: account.app.mcpServerId,
      memberId: account.memberId,
      memberEmail: memberById.get(account.memberId)?.user.email ?? null,
      memberName: memberById.get(account.memberId)?.user.name ?? null,
      grantedScopes: account.grantedScopes,
      expiresAt: account.accessTokenExpiresAt,
      refreshable: Boolean(account.refreshTokenCiphertext),
      lastUsedAt: account.lastUsedAt,
      linkedAt: account.createdAt,
    })),
  });
});

const httpsUrl = z.string().url().max(2048).refine((v) => v.startsWith("https://") || isLoopbackAllowed(), "endpoints must be https");
const appBody = z.object({
  clientId: z.string().trim().min(1).max(500),
  // Omitted on update = keep the stored secret. Public apps (PKCE only) have none.
  clientSecret: z.string().min(1).max(2000).optional(),
  authorizationEndpoint: httpsUrl.optional(),
  tokenEndpoint: httpsUrl.optional(),
  revocationEndpoint: httpsUrl.optional(),
});

async function orgServer(organizationId: string, serverId: string) {
  return (await orgOauthServers(organizationId)).find((s) => s.id === serverId) ?? null;
}

linkedAccounts.put("/v1/upstream-oauth-apps/:serverId", async (c) => {
  if (!brokerEnabled()) return disabled(c);
  if (!trustedOrigin(c)) return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  const member = c.get("member");
  const server = await orgServer(member.organizationId, c.req.param("serverId"));
  if (!server) return c.json({ error: "not_found", detail: "no connector or published bundle has an OAuth server with this id" }, 404);
  const parsed = appBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid_request", detail: parsed.error.issues[0]?.message }, 400);
  const body = parsed.data;
  const isClientCredentials = server.auth?.type === "client_credentials";
  const ids = { organizationId: member.organizationId, mcpServerId: server.id };

  const existing = isClientCredentials
    ? await prisma.upstreamOAuthApp.findUnique({
        where: { organizationId_mcpServerId: ids },
        select: { clientSecretCiphertext: true, issuer: true, tokenEndpoint: true, revocationEndpoint: true, tokenEndpointAuthMethod: true },
      })
    : null;
  if (isClientCredentials) {
    if (!body.clientSecret && !existing?.clientSecretCiphertext) {
      return c.json({ error: "invalid_request", detail: "clientSecret is required for client_credentials connectors" }, 400);
    }
  }

  let endpoints = {
    issuer: body.authorizationEndpoint
      ? new URL(body.authorizationEndpoint).origin
      : body.tokenEndpoint
        ? new URL(body.tokenEndpoint).origin
        : "",
    authorizationEndpoint: body.authorizationEndpoint ?? "",
    tokenEndpoint: body.tokenEndpoint,
    revocationEndpoint: body.revocationEndpoint ?? null,
    // RFC 8414 default for endpoints typed by hand; discovery below reads what the provider advertises.
    authMethod: "client_secret_basic" as string,
  };
  if (isClientCredentials) {
    // Rotating the secret without retyping the token endpoint keeps the stored one (it may have been set by hand).
    if (!endpoints.tokenEndpoint && existing?.tokenEndpoint) {
      endpoints = {
        issuer: existing.issuer,
        authorizationEndpoint: "",
        tokenEndpoint: existing.tokenEndpoint,
        revocationEndpoint: existing.revocationEndpoint,
        authMethod: existing.tokenEndpointAuthMethod,
      };
    }
    if (!endpoints.tokenEndpoint) {
      try {
        const found = await discoverTokenEndpoint(server.url!, safeFetch);
        endpoints = {
          issuer: found.issuer,
          authorizationEndpoint: body.authorizationEndpoint ?? "",
          tokenEndpoint: found.tokenEndpoint,
          revocationEndpoint: body.revocationEndpoint ?? found.revocationEndpoint,
          authMethod: pickClientAuthMethod(found.tokenEndpointAuthMethods) ?? "client_secret_basic",
        };
      } catch (error) {
        return c.json(
          { error: "discovery_failed", detail: `${error instanceof Error ? error.message : error}; enter the token endpoint` },
          422,
        );
      }
    }
  } else if (!endpoints.authorizationEndpoint || !endpoints.tokenEndpoint) {
    try {
      const found = await discoverEndpoints(server.url!, safeFetch);
      endpoints = {
        ...found,
        revocationEndpoint: body.revocationEndpoint ?? found.revocationEndpoint,
        authMethod: pickClientAuthMethod(found.tokenEndpointAuthMethods) ?? "client_secret_basic",
      };
    } catch (error) {
      return c.json(
        { error: "discovery_failed", detail: `${error instanceof Error ? error.message : error}; enter the authorization and token endpoints` },
        422,
      );
    }
  }
  const data = {
    issuer: endpoints.issuer,
    authorizationEndpoint: endpoints.authorizationEndpoint,
    tokenEndpoint: endpoints.tokenEndpoint!,
    revocationEndpoint: endpoints.revocationEndpoint,
    tokenEndpointAuthMethod: endpoints.authMethod,
    clientId: body.clientId,
    source: "admin",
    scopes: server.auth?.type === "oauth" || server.auth?.type === "client_credentials" ? (server.auth.scopes ?? []) : [],
    // Clear any cached org token when client credentials are updated so a rotated secret takes effect immediately.
    accessTokenCiphertext: null,
    accessTokenExpiresAt: null,
    ...(body.clientSecret ? { clientSecretCiphertext: await sealForOrg(member.organizationId, body.clientSecret, clientSecretAad(ids)) } : {}),
  };
  const app = await prisma.upstreamOAuthApp.upsert({
    where: { organizationId_mcpServerId: ids },
    update: data,
    create: { ...ids, ...data },
  });
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: "upstream_oauth_app.save",
    targetType: "upstream_oauth_app",
    targetId: app.id,
    metadata: { mcpServerId: server.id, clientId: app.clientId, secretChanged: Boolean(body.clientSecret), source: "admin" },
  });
  return c.json({ ok: true, serverId: server.id, secretConfigured: Boolean(app.clientSecretCiphertext) });
});

// Public: providers fetch this to learn who CheckRail is (CIMD). It names the callback only; nothing secret.
linkedAccounts.get("/v1/linked-accounts/client-metadata.json", (c) => {
  c.header("cache-control", "public, max-age=3600");
  return c.json(clientMetadataDocument());
});

linkedAccounts.post("/v1/upstream-oauth-apps/:serverId/register", async (c) => {
  if (!brokerEnabled()) return disabled(c);
  if (!trustedOrigin(c)) return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  const member = c.get("member");
  const server = await orgServer(member.organizationId, c.req.param("serverId"));
  if (!server) return c.json({ error: "not_found" }, 404);
  if (server.auth?.type === "client_credentials") {
    return c.json({ error: "invalid_state", detail: "client_credentials connectors use an app you enter; dynamic registration makes a sign-in app" }, 409);
  }
  try {
    const endpoints = await discoverEndpoints(server.url!, safeFetch);
    // MCP spec 2026-07-28 order: CIMD when the AS takes it, else DCR. CIMD needs our document on a public https URL.
    // ponytail: a hostname check, not DNS; an https API on a private LAN name passes and fails at the provider's fetch instead.
    const metadataUrl = new URL(clientMetadataUrl());
    const publicHttps =
      metadataUrl.protocol === "https:" && !/^(localhost|127(\.\d+){3}|\[::1\])$|\.localhost$/.test(metadataUrl.hostname);
    const cimd =
      endpoints.clientIdMetadataDocumentSupported && endpoints.tokenEndpointAuthMethods.includes("none") && publicHttps;
    let registered: { clientId: string; clientSecret: string | null; authMethod: string };
    if (cimd) {
      registered = { clientId: clientMetadataUrl(), clientSecret: null, authMethod: "none" };
    } else {
      if (!endpoints.registrationEndpoint) {
        const detail = !endpoints.clientIdMetadataDocumentSupported
          ? "this provider offers no dynamic client registration"
          : !endpoints.tokenEndpointAuthMethods.includes("none")
            ? `this provider only takes client ID metadata documents, with ${endpoints.tokenEndpointAuthMethods.join(", ")} client authentication`
            : "this provider only takes client ID metadata documents, which need this API on a public https URL";
        return c.json({ error: "dcr_unsupported", detail: `${detail}; enter an OAuth app instead` }, 422);
      }
      const authMethod = pickClientAuthMethod(endpoints.tokenEndpointAuthMethods);
      if (!authMethod) {
        return c.json(
          { error: "dcr_unsupported", detail: `this provider accepts only ${endpoints.tokenEndpointAuthMethods.join(", ")} client authentication; enter an OAuth app instead` },
          422,
        );
      }
      registered = await registerClient(
        endpoints.registrationEndpoint,
        { redirectUri: linkCallbackUrl(), clientName: "CheckRail", authMethod },
        safeFetch,
      );
    }
    const source = cimd ? "cimd" : "dcr";
    const ids = { organizationId: member.organizationId, mcpServerId: server.id };
    const data = {
      issuer: endpoints.issuer,
      authorizationEndpoint: endpoints.authorizationEndpoint,
      tokenEndpoint: endpoints.tokenEndpoint,
      revocationEndpoint: endpoints.revocationEndpoint,
      clientId: registered.clientId,
      clientSecretCiphertext: registered.clientSecret
        ? await sealForOrg(member.organizationId, registered.clientSecret, clientSecretAad(ids))
        : null,
      tokenEndpointAuthMethod: registered.authMethod,
      source,
      scopes: server.auth?.type === "oauth" ? (server.auth.scopes ?? []) : [],
    };
    const app = await prisma.upstreamOAuthApp.upsert({ where: { organizationId_mcpServerId: ids }, update: data, create: { ...ids, ...data } });
    await audit({
      organizationId: member.organizationId,
      actorMemberId: member.memberId,
      actorUserId: member.userId,
      action: "upstream_oauth_app.save",
      targetType: "upstream_oauth_app",
      targetId: app.id,
      metadata: { mcpServerId: server.id, clientId: app.clientId, source },
    });
    return c.json({ ok: true, serverId: server.id, source });
  } catch (error) {
    return c.json({ error: "registration_failed", detail: error instanceof Error ? error.message : String(error) }, 422);
  }
});

const lockdownBody = z.object({ confirmed: z.array(z.string().trim().min(1).max(200)).max(20) }).strict();

/** Lock-down steps at the provider an admin confirmed by hand: CheckRail cannot check them itself. */
linkedAccounts.put("/v1/upstream-oauth-apps/:serverId/lockdown", async (c) => {
  if (!trustedOrigin(c)) return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  const parsed = lockdownBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid_request", detail: parsed.error.issues[0]?.message }, 400);
  const member = c.get("member");
  const app = await prisma.upstreamOAuthApp.findUnique({
    where: { organizationId_mcpServerId: { organizationId: member.organizationId, mcpServerId: c.req.param("serverId") } },
  });
  if (!app) return c.json({ error: "not_found" }, 404);
  const confirmed = [...new Set(parsed.data.confirmed)];
  await prisma.upstreamOAuthApp.update({ where: { id: app.id }, data: { lockdownConfirmed: confirmed } });
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: "upstream_oauth_app.lockdown",
    targetType: "upstream_oauth_app",
    targetId: app.id,
    metadata: { mcpServerId: app.mcpServerId, confirmed },
  });
  return c.json({ ok: true, confirmed });
});

linkedAccounts.delete("/v1/upstream-oauth-apps/:serverId", async (c) => {
  if (!trustedOrigin(c)) return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  const member = c.get("member");
  const app = await prisma.upstreamOAuthApp.findUnique({
    where: { organizationId_mcpServerId: { organizationId: member.organizationId, mcpServerId: c.req.param("serverId") } },
  });
  if (!app) return c.json({ error: "not_found" }, 404);
  const revoked = await revokeLinkedAccounts({ organizationId: member.organizationId, appId: app.id }, "app_removed", {
    memberId: member.memberId,
    userId: member.userId,
  });
  await prisma.upstreamOAuthApp.delete({ where: { id: app.id } });
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: "upstream_oauth_app.delete",
    targetType: "upstream_oauth_app",
    targetId: app.id,
    metadata: { mcpServerId: app.mcpServerId, revokedLinkedAccounts: revoked },
  });
  return c.json({ ok: true, revoked });
});

linkedAccounts.delete("/v1/linked-accounts/admin/:id", async (c) => {
  if (!trustedOrigin(c)) return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  const member = c.get("member");
  const revoked = await revokeLinkedAccounts({ organizationId: member.organizationId, id: c.req.param("id") }, "admin_revoke", {
    memberId: member.memberId,
    userId: member.userId,
  });
  if (revoked === 0) return c.json({ error: "not_found" }, 404);
  return c.json({ ok: true });
});
