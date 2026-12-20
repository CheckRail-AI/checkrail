import { Hono } from "hono";
import { z } from "zod";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { audit } from "../lib/audit.js";
import { hashOAuthSecret, orgEndpointPath, randomOAuthSecret } from "../lib/mcp-oauth.js";
import { requireMember, requireProductRole } from "../middleware/session.js";

/**
 * Admin-registered confidential MCP OAuth clients (ADR-0019 §1, §4): for hosted
 * Agent Clients with no DCR (Gemini Enterprise) or no fixed callback (Copilot
 * Studio). Each belongs to one org and can only be used by its Members. The
 * secret is shown once and stored as a sha256 hash.
 */
export const mcpOauthClients = new Hono();

for (const path of ["/v1/mcp-oauth-clients", "/v1/mcp-oauth-clients/*", "/v1/org-endpoint"]) {
  mcpOauthClients.use(path, requireMember(), requireProductRole("admin"));
}

const httpsCallback = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password && !url.hash;
    } catch {
      return false;
    }
  }, "callbacks must be exact https URLs without credentials or a fragment");

const createBody = z.object({
  clientName: z.string().trim().min(1).max(100),
  redirectUris: z.array(httpsCallback).min(1).max(10),
});

function trustedOrigin(origin: string | undefined): boolean {
  return origin === env.adminOrigin;
}

function view(client: {
  clientId: string;
  clientName: string | null;
  redirectUris: unknown;
  tokenEndpointAuthMethod: string;
  createdAt: Date;
}) {
  return {
    clientId: client.clientId,
    clientName: client.clientName,
    redirectUris: Array.isArray(client.redirectUris) ? client.redirectUris : [],
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
    createdAt: client.createdAt,
  };
}

/** The org's Org endpoint URL for the AI tools page; null when GATEWAY_URL is unset. */
mcpOauthClients.get("/v1/org-endpoint", async (c) => {
  const member = c.get("member");
  const org = await prisma.organization.findUnique({
    where: { id: member.organizationId },
    select: { slug: true },
  });
  return c.json({
    url: env.gatewayUrl && org ? `${env.gatewayUrl}${orgEndpointPath(org.slug)}` : null,
    // For tools without discovery (Gemini Enterprise asks for these by hand).
    authorizationEndpoint: `${env.mcpOauthIssuer}/authorize`,
    tokenEndpoint: `${env.mcpOauthIssuer}/token`,
  });
});

mcpOauthClients.get("/v1/mcp-oauth-clients", async (c) => {
  const member = c.get("member");
  const clients = await prisma.mcpOAuthClient.findMany({
    where: { organizationId: member.organizationId },
    orderBy: { createdAt: "desc" },
  });
  return c.json({ clients: clients.map(view) });
});

mcpOauthClients.post("/v1/mcp-oauth-clients", async (c) => {
  if (!trustedOrigin(c.req.header("origin"))) {
    return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  }
  const parsed = createBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "invalid_request", detail: parsed.error.issues[0]?.message }, 400);
  }
  const member = c.get("member");
  const clientSecret = randomOAuthSecret(32);
  const client = await prisma.mcpOAuthClient.create({
    data: {
      clientId: `mcpc_${randomOAuthSecret(18)}`,
      clientName: parsed.data.clientName,
      applicationType: "web",
      tokenEndpointAuthMethod: "client_secret_basic",
      clientSecretHash: hashOAuthSecret(clientSecret),
      redirectUris: [...new Set(parsed.data.redirectUris)],
      dynamicallyRegistered: false,
      organizationId: member.organizationId,
    },
  });
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: "mcp_oauth_client.create",
    targetType: "mcp_oauth_client",
    targetId: client.clientId,
    metadata: { clientName: client.clientName, redirectUris: client.redirectUris },
  });
  return c.json({ client: view(client), clientSecret }, 201);
});

async function ownedClient(organizationId: string, clientId: string) {
  return prisma.mcpOAuthClient.findFirst({ where: { clientId, organizationId } });
}

mcpOauthClients.post("/v1/mcp-oauth-clients/:clientId/secret", async (c) => {
  if (!trustedOrigin(c.req.header("origin"))) {
    return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  }
  const member = c.get("member");
  const client = await ownedClient(member.organizationId, c.req.param("clientId"));
  if (!client) return c.json({ error: "not_found" }, 404);
  const clientSecret = randomOAuthSecret(32);
  await prisma.mcpOAuthClient.update({
    where: { id: client.id },
    data: { clientSecretHash: hashOAuthSecret(clientSecret) },
  });
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: "mcp_oauth_client.rotate_secret",
    targetType: "mcp_oauth_client",
    targetId: client.clientId,
  });
  return c.json({ client: view(client), clientSecret });
});

mcpOauthClients.delete("/v1/mcp-oauth-clients/:clientId", async (c) => {
  if (!trustedOrigin(c.req.header("origin"))) {
    return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  }
  const member = c.get("member");
  const client = await ownedClient(member.organizationId, c.req.param("clientId"));
  if (!client) return c.json({ error: "not_found" }, 404);
  // Grants, codes and refresh tokens cascade: every connection made with it stops.
  await prisma.mcpOAuthClient.delete({ where: { id: client.id } });
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: "mcp_oauth_client.delete",
    targetType: "mcp_oauth_client",
    targetId: client.clientId,
    metadata: { clientName: client.clientName },
  });
  return c.json({ ok: true });
});
