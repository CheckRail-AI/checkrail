import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";

process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5433/test";
process.env.BETTER_AUTH_SECRET ??= "test-secret";
process.env.DEVICE_JWT_SECRET ??= "test-device-secret";

const {
  buildAuthorizationServerMetadata,
  consumeAuthorizationCode,
  cursorRedirectUris,
  hashOAuthSecret,
  hostedRedirectUris,
  importMcpSigningKey,
  isNativeRedirect,
  issueMcpAccessToken,
  parseLoopbackResource,
  parseRequestedScopes,
  publicMcpClients,
  resolveMcpResource,
  rotateRefreshToken,
  validateClientRegistration,
  validateRedirectUri,
  verifyMcpAccessToken,
  authorizationResponseUrl,
  parseClientCredentials,
  authenticateClient,
  publicJwk,
} = await import("../src/lib/mcp-oauth.js");

const issuer = "https://api.example.com/oauth/mcp";

describe("MCP OAuth metadata and registration", () => {
  it("publishes RFC 8414 endpoints under one issuer", () => {
    assert.deepEqual(buildAuthorizationServerMetadata(issuer), {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      revocation_endpoint: `${issuer}/revoke`,
      registration_endpoint: `${issuer}/register`,
      jwks_uri: `${issuer}/jwks`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp", "checkrail:read", "checkrail:author"],
      authorization_response_iss_parameter_supported: true,
    });
  });

  it("accepts DCR that omits application_type when callbacks are native", () => {
    assert.equal(
      validateClientRegistration({ redirect_uris: ["http://127.0.0.1:49152/callback"] }).ok,
      true,
    );
  });

  it("registers known hosted connectors (claude.ai, ChatGPT) and deployment extras, never arbitrary https", () => {
    for (const uri of [
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
    ]) {
      const result = validateClientRegistration({ redirect_uris: [uri] });
      assert.equal(result.ok, true, uri);
      assert.equal(result.ok && result.value.applicationType, "web");
      assert.equal(result.ok && result.value.tokenEndpointAuthMethod, "none");
    }
    assert.equal(validateClientRegistration({ redirect_uris: ["https://evil.example/cb"] }).ok, false);
    assert.equal(
      validateClientRegistration({ redirect_uris: ["https://agent.example/cb"] }, ["https://agent.example/cb"]).ok,
      true,
    );
  });

  it("registers the Gemini app's per-connector callbacks as a confidential client, nothing else on googleusercontent", () => {
    const base = "user_bound_custom-mcp-100000000000000000000-local-gateway_example_test";
    const uris = [
      `https://oauth-redirect.googleusercontent.com/r/${base}`,
      `https://oauth-redirect-sandbox.googleusercontent.com/a/${base}`,
    ];
    const result = validateClientRegistration({ redirect_uris: uris, token_endpoint_auth_method: "client_secret_post" });
    assert.ok(result.ok && result.value.redirectUris.length === 2);
    assert.equal(result.ok && result.value.tokenEndpointAuthMethod, "client_secret_post");
    for (const bad of [
      "https://oauth-redirect.googleusercontent.com/r/",
      "https://evil.googleusercontent.com/r/" + base,
      "https://oauth-redirect.googleusercontent.com/r/" + base + "/x",
    ]) {
      assert.equal(validateClientRegistration({ redirect_uris: [bad] }).ok, false, bad);
    }
  });

  it("registers Antigravity, Gemini Enterprise, and Microsoft 365 Copilot callbacks, which device loopback authorize refuses", () => {
    for (const uri of [
      "https://antigravity.google/oauth-callback",
      "https://vertexaisearch.cloud.google.com/oauth-redirect",
      "https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect",
    ]) {
      assert.ok((hostedRedirectUris as readonly string[]).includes(uri), uri);
      const result = validateClientRegistration({ redirect_uris: [uri] });
      assert.equal(result.ok && result.value.applicationType, "web", uri);
      assert.equal(result.ok && result.value.tokenEndpointAuthMethod, "none", uri);
      // Authorize accepts non-native callbacks only for /v1/mcp and the gateway Org endpoint.
      assert.equal(isNativeRedirect(uri), false, uri);
    }
    assert.equal(
      validateRedirectUri("https://antigravity.google/oauth-callback", publicMcpClients.antigravity.redirectUris),
      true,
    );
    assert.equal(
      validateRedirectUri("https://antigravity.google/oauth-callback/extra", publicMcpClients.antigravity.redirectUris),
      false,
    );
  });

  it("accepts native loopback DCR and Cursor's exact custom callback", () => {
    assert.equal(
      validateClientRegistration({
        application_type: "native",
        token_endpoint_auth_method: "none",
        redirect_uris: ["http://127.0.0.1:49152/callback"],
      }).ok,
      true,
    );
    assert.equal(
      validateClientRegistration({
        application_type: "native",
        token_endpoint_auth_method: "none",
        redirect_uris: [cursorRedirectUris[0]],
      }).ok,
      true,
    );
  });

  it("registers only the native callbacks from a mixed list (Cursor's real DCR request)", () => {
    const result = validateClientRegistration({
      client_name: "Cursor",
      token_endpoint_auth_method: "none",
      redirect_uris: [
        "cursor://anysphere.cursor-mcp/oauth/callback",
        "https://www.cursor.com/agents/mcp/oauth/callback",
        "http://localhost:8787/callback",
      ],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.ok && result.value.redirectUris, [
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "http://localhost:8787/callback",
    ]);
  });

  it("registers a hosted-only client confidential when it asks for a secret (M365 Copilot DCR)", () => {
    for (const method of ["client_secret_basic", "client_secret_post"]) {
      const result = validateClientRegistration({
        redirect_uris: ["https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect"],
        token_endpoint_auth_method: method,
      });
      assert.equal(result.ok && result.value.tokenEndpointAuthMethod, method);
    }
    const unknownMethod = validateClientRegistration({
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      token_endpoint_auth_method: "private_key_jwt",
    });
    assert.equal(unknownMethod.ok && unknownMethod.value.tokenEndpointAuthMethod, "none");
  });

  it("rejects custom schemes and unknown application types; registers native clients public", () => {
    for (const registration of [
      { redirect_uris: ["evil://callback"] },
      { redirect_uris: ["cursor://anysphere.cursor-mcp/other"] },
      { application_type: "service", redirect_uris: ["http://127.0.0.1/callback"] },
    ]) {
      assert.equal(validateClientRegistration(registration).ok, false, JSON.stringify(registration));
    }
    const secretAsked = validateClientRegistration({
      token_endpoint_auth_method: "client_secret_post",
      redirect_uris: ["http://127.0.0.1/callback"],
    });
    assert.equal(secretAsked.ok && secretAsked.value.tokenEndpointAuthMethod, "none");
    assert.equal(secretAsked.ok && secretAsked.value.applicationType, "native");
  });

  it("matches loopback redirects exactly except for the ephemeral port", () => {
    const registered = ["http://127.0.0.1:33418/callback?source=mcp"];
    assert.equal(
      validateRedirectUri("http://127.0.0.1:59123/callback?source=mcp", registered),
      true,
    );
    assert.equal(validateRedirectUri("http://localhost:59123/callback?source=mcp", registered), false);
    assert.equal(validateRedirectUri("http://127.0.0.1:59123/other?source=mcp", registered), false);
    assert.equal(validateRedirectUri("http://127.0.0.1:59123/callback", registered), false);
  });
});

describe("MCP OAuth code and refresh replay protection", () => {
  it("hashes and atomically consumes a PKCE code once", async () => {
    const verifier = "a".repeat(64);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    let used = false;
    const row = {
      id: "code-1",
      codeHash: hashOAuthSecret("authorization-code"),
      codeChallenge: challenge,
      redirectUri: "http://127.0.0.1:49200/callback",
      clientId: "claude-code",
      resource: "http://127.0.0.1:37621/mcp/device-1/claude-code/github",
      expiresAt: new Date(Date.now() + 60_000),
    };
    const store = {
      findCode: async (hash: string) => (hash === row.codeHash ? row : null),
      markCodeUsed: async () => {
        if (used) return false;
        used = true;
        return true;
      },
    };
    const request = {
      code: "authorization-code",
      verifier,
      redirectUri: row.redirectUri,
      clientId: row.clientId,
      resource: row.resource,
    };

    assert.equal(await consumeAuthorizationCode(store, { ...request, resource: "http://127.0.0.1:1/mcp/x/codex/y" }), null);
    assert.equal((await consumeAuthorizationCode(store, request))?.id, row.id);
    assert.equal(await consumeAuthorizationCode(store, request), null);
  });

  it("an omitted token-request resource means the one bound at authorize", async () => {
    const verifier = "b".repeat(64);
    const row = {
      id: "code-2",
      codeHash: hashOAuthSecret("code-2"),
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
      redirectUri: "https://vertexaisearch.cloud.google.com/oauth-redirect",
      clientId: "mcpc_gemini",
      resource: "https://gw.example.com/org/acme/mcp",
      expiresAt: new Date(Date.now() + 60_000),
    };
    const store = { findCode: async () => row, markCodeUsed: async () => true };
    const request = { code: "code-2", verifier, redirectUri: row.redirectUri, clientId: row.clientId, resource: null };
    assert.equal((await consumeAuthorizationCode(store, request))?.resource, row.resource);
    assert.equal(await consumeAuthorizationCode(store, { ...request, clientId: "mcpc_other" }), null);
  });

  it("rotates refresh tokens and revokes the family on reuse", async () => {
    const raw = "refresh-token";
    const row = {
      id: "refresh-1",
      familyId: "family-1",
      tokenHash: hashOAuthSecret(raw),
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null as Date | null,
      revokedAt: null as Date | null,
    };
    let familyRevoked = false;
    const store = {
      findRefreshToken: async (hash: string) => (hash === row.tokenHash ? row : null),
      markRefreshTokenUsed: async () => {
        if (row.usedAt) return false;
        row.usedAt = new Date();
        return true;
      },
      createRefreshToken: async (next: {
        tokenHash: string;
        familyId: string;
        parentId: string;
        expiresAt: Date;
      }) => ({ id: "refresh-2", ...next }),
      revokeRefreshFamily: async () => {
        familyRevoked = true;
      },
    };

    const rotated = await rotateRefreshToken(store, raw);
    assert.ok(rotated);
    assert.notEqual(rotated.refreshToken, raw);
    assert.equal(rotated.row.parentId, row.id);
    assert.equal(await rotateRefreshToken(store, raw), null);
    assert.equal(familyRevoked, true);
  });
});

describe("MCP access-token binding", () => {
  it("binds issuer, audience, device, target, client, scope, and grant", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const resource = "http://127.0.0.1:37621/mcp/device-1/cursor/github";
    const token = await issueMcpAccessToken(
      {
        issuer,
        privateKey,
        kid: "test-key",
        ttlSeconds: 900,
      },
      {
        subject: "member-1",
        organizationId: "org-1",
        deviceId: "device-1",
        clientTarget: "cursor",
        clientId: "cursor",
        grantId: "grant-1",
        resource,
        scope: "mcp",
      },
    );
    const verified = await verifyMcpAccessToken(token, privateKey, {
      issuer,
      audience: resource,
    });

    assert.equal(verified.did, "device-1");
    assert.equal(verified.tgt, "cursor");
    assert.equal(verified.azp, "cursor");
    assert.equal(verified.gid, "grant-1");
    assert.equal(verified.scope, "mcp");
    await assert.rejects(
      verifyMcpAccessToken(token, privateKey, {
        issuer,
        audience: "http://127.0.0.1:37621/mcp/device-2/cursor/github",
      }),
    );
  });

  it("parses only stable loopback resources with device and target binding", () => {
    assert.deepEqual(
      parseLoopbackResource("http://127.0.0.1:37621/mcp/device-1/codex/github"),
      {
        deviceId: "device-1",
        clientTarget: "codex",
        serverId: "github",
        resource: "http://127.0.0.1:37621/mcp/device-1/codex/github",
      },
    );
    assert.equal(parseLoopbackResource("https://127.0.0.1:37621/mcp/device-1/codex/github"), null);
    assert.equal(parseLoopbackResource("http://10.0.0.4:37621/mcp/device-1/codex/github"), null);
    assert.equal(parseLoopbackResource("http://127.0.0.1/mcp/device-1/unknown/github"), null);
  });

  it("resolves the gateway Org endpoint, aggregated and per server, only on the configured gateway origin", () => {
    const api = "https://api.example.com";
    const gw = "https://gw.example.com";
    assert.deepEqual(resolveMcpResource("https://gw.example.com/org/acme/mcp", api, gw), {
      kind: "gateway",
      resource: "https://gw.example.com/org/acme/mcp",
      orgSlug: "acme",
      serverId: null,
    });
    assert.deepEqual(resolveMcpResource("https://gw.example.com/org/acme/mcp/github/", api, gw), {
      kind: "gateway",
      resource: "https://gw.example.com/org/acme/mcp/github",
      orgSlug: "acme",
      serverId: "github",
    });
    // No gateway configured: nothing on any other origin is grantable.
    assert.equal(resolveMcpResource("https://gw.example.com/org/acme/mcp", api), null);
    for (const rejected of [
      "https://evil.example.com/org/acme/mcp",
      "http://gw.example.com/org/acme/mcp",
      "https://gw.example.com/org/acme",
      "https://gw.example.com/org/acme/mcp/github/extra",
      "https://gw.example.com/org/acme/mcp/Git_Hub",
      "https://gw.example.com/org/acme/mcp/a__b",
      "https://gw.example.com/org/a%2Fb/mcp",
      "https://gw.example.com/org/acme/mcp?x=1",
      "https://user@gw.example.com/org/acme/mcp",
      "https://gw.example.com/orgs/acme/mcp",
      "https://gw.example.com/v1/mcp",
    ]) {
      assert.equal(resolveMcpResource(rejected, api, gw), null, rejected);
    }
  });

  it("resolves exactly two resource shapes without a gateway: device loopback and this API's /v1/mcp", () => {
    const api = "https://api.example.com";
    assert.deepEqual(resolveMcpResource("https://api.example.com/v1/mcp", api), {
      kind: "control_plane",
      resource: "https://api.example.com/v1/mcp",
    });
    assert.equal(resolveMcpResource("https://api.example.com/v1/mcp/", api)?.kind, "control_plane");
    assert.equal(
      resolveMcpResource("http://127.0.0.1:37621/mcp/device-1/codex/github", api)?.kind,
      "device_loopback",
    );
    for (const rejected of [
      "https://evil.example.com/v1/mcp",
      "http://api.example.com/v1/mcp",
      "https://api.example.com:8443/v1/mcp",
      "https://api.example.com/v1/mcp/extra",
      "https://api.example.com/v1/mcp?x=1",
      "https://api.example.com/v1/mcp#frag",
      "https://user@api.example.com/v1/mcp",
      "https://api.example.com/",
      "https://api.example.com/v1/mcps",
      "not a url",
    ]) {
      assert.equal(resolveMcpResource(rejected, api), null, rejected);
    }
  });

  it("scopes are per resource kind; omitted scope means the kind's default", () => {
    assert.deepEqual(parseRequestedScopes("device_loopback", undefined), ["mcp"]);
    assert.equal(parseRequestedScopes("device_loopback", "checkrail:read"), null);
    assert.deepEqual(parseRequestedScopes("control_plane", undefined), [
      "checkrail:read",
      "checkrail:author",
    ]);
    assert.deepEqual(parseRequestedScopes("control_plane", "checkrail:read"), ["checkrail:read"]);
    assert.deepEqual(parseRequestedScopes("gateway", undefined), ["mcp"]);
    assert.equal(parseRequestedScopes("gateway", "checkrail:read"), null);
    assert.equal(parseRequestedScopes("control_plane", "mcp"), null);
    assert.equal(parseRequestedScopes("control_plane", "checkrail:read checkrail:admin"), null);
  });

  it("control-plane tokens carry no device claims and never verify as device-bound", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const resource = "https://api.example.com/v1/mcp";
    const token = await issueMcpAccessToken(
      { issuer, privateKey, kid: "test-key", ttlSeconds: 900 },
      {
        subject: "member-1",
        organizationId: "org-1",
        deviceId: null,
        clientTarget: null,
        clientId: "mcp_abc",
        grantId: "grant-1",
        resource,
        scope: "checkrail:read",
      },
    );
    const verified = await verifyMcpAccessToken(token, privateKey, {
      issuer,
      audience: resource,
      deviceBound: false,
    });
    assert.equal(verified.did, undefined);
    assert.equal(verified.tgt, undefined);
    assert.equal(verified.scope, "checkrail:read");
    await assert.rejects(verifyMcpAccessToken(token, privateKey, { issuer, audience: resource }));

    const deviceToken = await issueMcpAccessToken(
      { issuer, privateKey, kid: "test-key", ttlSeconds: 900 },
      {
        subject: "member-1",
        organizationId: "org-1",
        deviceId: "device-1",
        clientTarget: "cursor",
        clientId: "cursor",
        grantId: "grant-2",
        resource,
        scope: "mcp",
      },
    );
    await assert.rejects(
      verifyMcpAccessToken(deviceToken, privateKey, { issuer, audience: resource, deviceBound: false }),
    );
  });

  it("verifies with the production key shape (PKCS#8 imported as a private CryptoKey)", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const cryptoKey = await importMcpSigningKey(
      privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    );
    const resource = "https://api.example.com/v1/mcp";
    const token = await issueMcpAccessToken(
      { issuer, privateKey: cryptoKey, kid: "k", ttlSeconds: 60 },
      {
        subject: "member-1",
        organizationId: "org-1",
        deviceId: null,
        clientTarget: null,
        clientId: "mcp_abc",
        grantId: "grant-1",
        resource,
        scope: "checkrail:read",
      },
    );
    const verified = await verifyMcpAccessToken(token, cryptoKey, {
      issuer,
      audience: resource,
      deviceBound: false,
    });
    assert.equal(verified.gid, "grant-1");
  });
});

describe("RFC 9207 and token-endpoint client authentication", () => {
  it("every authorization response carries iss equal to the issuer, success and error alike", () => {
    const ok = new URL(authorizationResponseUrl("https://claude.ai/api/mcp/auth_callback", issuer, { code: "c1" }, "s1"));
    assert.equal(ok.searchParams.get("iss"), issuer);
    assert.equal(ok.searchParams.get("code"), "c1");
    assert.equal(ok.searchParams.get("state"), "s1");
    const denied = new URL(authorizationResponseUrl("http://127.0.0.1:5/cb?keep=1", issuer, { error: "access_denied" }));
    assert.equal(denied.searchParams.get("iss"), issuer);
    assert.equal(denied.searchParams.get("error"), "access_denied");
    assert.equal(denied.searchParams.get("keep"), "1");
    assert.equal(denied.searchParams.has("state"), false);
  });

  it("parses HTTP Basic (form-encoded) and body credentials, and refuses mixing them", () => {
    const basic = (id: string, secret: string) =>
      `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;
    assert.deepEqual(parseClientCredentials(basic("mcpc_1", "s:e/c+r"), {}), {
      clientId: "mcpc_1",
      clientSecret: "s:e/c+r",
      method: "client_secret_basic",
    });
    assert.deepEqual(parseClientCredentials(basic("mcpc_1", "x"), { client_id: "mcpc_1" }), {
      clientId: "mcpc_1",
      clientSecret: "x",
      method: "client_secret_basic",
    });
    assert.deepEqual(parseClientCredentials(basic("mcpc_1", "x"), { client_id: "other" }), { error: "invalid_request" });
    assert.deepEqual(parseClientCredentials(basic("mcpc_1", "x"), { client_secret: "y" }), { error: "invalid_request" });
    assert.deepEqual(parseClientCredentials("Basic !!!", {}), { error: "invalid_client" });
    assert.deepEqual(parseClientCredentials(`Basic ${Buffer.from("nocolon").toString("base64")}`, {}), {
      error: "invalid_client",
    });
    assert.deepEqual(parseClientCredentials(undefined, { client_id: "c", client_secret: "s" }), {
      clientId: "c",
      clientSecret: "s",
      method: "client_secret_post",
    });
    assert.deepEqual(parseClientCredentials("Bearer abc", { client_id: "c" }), {
      clientId: "c",
      clientSecret: undefined,
      method: "none",
    });
  });

  it("confidential clients need the matching secret; public clients authenticate by PKCE alone", () => {
    const confidential = { tokenEndpointAuthMethod: "client_secret_basic", clientSecretHash: hashOAuthSecret("right") };
    assert.equal(authenticateClient(confidential, { clientSecret: "right" }), true);
    assert.equal(authenticateClient(confidential, { clientSecret: "wrong" }), false);
    assert.equal(authenticateClient(confidential, { clientSecret: undefined }), false);
    const publicClient = { tokenEndpointAuthMethod: "none", clientSecretHash: null };
    assert.equal(authenticateClient(publicClient, { clientSecret: undefined }), true);
    assert.equal(authenticateClient(publicClient, { clientSecret: "ignored" }), true);
    // A confidential method with no stored hash never authenticates.
    assert.equal(authenticateClient({ tokenEndpointAuthMethod: "client_secret_post", clientSecretHash: null }, { clientSecret: "x" }), false);
  });
});

describe("MCP OAuth routes: discovery and loopback callback guard", () => {
  it("serves AS metadata on path-inserted, appended, and root well-known paths", async () => {
    const { mcpOauth } = await import("../src/routes/mcp-oauth.js");
    const bodies = [];
    for (const path of [
      "/.well-known/oauth-authorization-server/oauth/mcp",
      "/oauth/mcp/.well-known/oauth-authorization-server",
      "/.well-known/oauth-authorization-server",
    ]) {
      const res = await mcpOauth.request(path);
      assert.equal(res.status, 200, path);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.registration_endpoint, `${body.issuer}/register`);
      assert.equal("client_id_metadata_document_supported" in body, false);
      bodies.push(body);
    }
    assert.deepEqual(bodies[0], bodies[1]);
    assert.deepEqual(bodies[0], bodies[2]);
  });

  it("refuses Antigravity's hosted HTTPS callback for device loopback grants", async () => {
    const { mcpOauth } = await import("../src/routes/mcp-oauth.js");
    const params = new URLSearchParams({
      response_type: "code",
      client_id: "antigravity",
      redirect_uri: "https://antigravity.google/oauth-callback",
      resource: "http://127.0.0.1:37621/mcp/device-1/antigravity/github",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
    });
    const res = await mcpOauth.request(`/oauth/mcp/authorize?${params}`);
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string; error_description: string };
    assert.equal(body.error, "invalid_request");
    assert.match(body.error_description, /native/);
  });
});

describe("JWKS", () => {
  it("publishes the public half of the production key shape (non-extractable PKCS#8 CryptoKey)", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const key = await importMcpSigningKey(pem);
    const jwk = await publicJwk(key, "kid-1");
    assert.equal(jwk.kty, "EC");
    assert.equal(jwk.crv, "P-256");
    assert.equal(jwk.kid, "kid-1");
    assert.equal("d" in jwk, false, "private component must never be published");
  });
});
