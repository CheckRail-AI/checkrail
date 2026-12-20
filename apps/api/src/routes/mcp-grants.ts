import { Hono, type Context } from "hono";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { audit } from "../lib/audit.js";
import { requireDevice } from "../middleware/device.js";
import {
  requireMember,
  requireProductRole,
} from "../middleware/session.js";

export const mcpGrants = new Hono();

mcpGrants.use(
  "/v1/mcp-client-grants",
  requireMember(),
  requireProductRole("admin"),
);
mcpGrants.use(
  "/v1/mcp-client-grants/*",
  requireMember(),
  requireProductRole("admin"),
);
mcpGrants.use("/v1/me/mcp-grants/*", requireMember());

mcpGrants.get("/v1/mcp-client-grants", async (c) => {
  const member = c.get("member");
  const grants = await prisma.mcpClientGrant.findMany({
    where: { organizationId: member.organizationId },
    include: {
      oauthClient: {
        select: {
          clientId: true,
          clientName: true,
          dynamicallyRegistered: true,
        },
      },
      device: { select: { hostname: true, revokedAt: true } },
      member: {
        select: {
          active: true,
          user: { select: { email: true, name: true } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });
  // Last call per grant (AI tools: "last call 2 min ago"); metadata only.
  const lastCalls = await prisma.invocationEvent.groupBy({
    by: ["grantId"],
    where: { organizationId: member.organizationId, grantId: { in: grants.map((g) => g.id) } },
    _max: { startedAt: true },
  });
  const lastCallOf = new Map(lastCalls.map((r) => [r.grantId, r._max.startedAt]));
  return c.json({
    grants: grants.map((grant) => ({
      id: grant.id,
      clientId: grant.oauthClientId,
      clientName: grant.oauthClient.clientName,
      dynamicallyRegistered: grant.oauthClient.dynamicallyRegistered,
      kind: grant.kind,
      clientTarget: grant.clientTarget,
      redirectUri: grant.redirectUri,
      lastCallAt: lastCallOf.get(grant.id) ?? null,
      resource: grant.resource,
      scope: grant.scope,
      deviceId: grant.deviceId,
      /** Null for Agent Client grants on the CheckRail MCP Server. */
      deviceName: grant.device?.hostname ?? null,
      memberId: grant.memberId,
      memberName: grant.member.user.name,
      memberEmail: grant.member.user.email,
      expiresAt: grant.expiresAt,
      revokedAt: grant.revokedAt,
      active:
        !grant.revokedAt &&
        grant.expiresAt > new Date() &&
        !grant.device?.revokedAt &&
        grant.member.active,
      createdAt: grant.createdAt,
      updatedAt: grant.updatedAt,
    })),
  });
});

/** Admins revoke any grant; a Member revokes their own AI tool connection (My access → Disconnect). */
async function revoke(c: Context, ownOnly: boolean) {
  const origin = c.req.header("origin");
  if (origin !== env.adminOrigin) {
    return c.json(
      { error: "forbidden", detail: "trusted Origin header required" },
      403,
    );
  }
  const member = c.get("member");
  const grant = await prisma.mcpClientGrant.findFirst({
    where: {
      id: c.req.param("id"),
      organizationId: member.organizationId,
      ...(ownOnly ? { memberId: member.memberId } : {}),
    },
  });
  if (!grant) return c.json({ error: "not_found" }, 404);

  const revokedAt = new Date();
  await prisma.$transaction([
    prisma.mcpClientGrant.update({
      where: { id: grant.id },
      data: { revokedAt },
    }),
    prisma.mcpRefreshToken.updateMany({
      where: { grantId: grant.id, revokedAt: null },
      data: { revokedAt },
    }),
  ]);
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: "mcp_client_grant.revoke",
    targetType: "mcp_client_grant",
    targetId: grant.id,
    metadata: {
      clientId: grant.oauthClientId,
      clientTarget: grant.clientTarget,
      deviceId: grant.deviceId,
    },
  });
  return c.json({ ok: true, revokedAt });
}

mcpGrants.post("/v1/mcp-client-grants/:id/revoke", (c) => revoke(c, false));
mcpGrants.post("/v1/me/mcp-grants/:id/revoke", (c) => revoke(c, true));

mcpGrants.get(
  "/v1/devices/me/mcp-grants",
  requireDevice(),
  async (c) => {
    const device = c.get("device");
    const [grants, settings] = await Promise.all([
      prisma.mcpClientGrant.findMany({
        where: {
          deviceId: device.deviceId!,
          organizationId: device.organizationId,
        },
        orderBy: { createdAt: "asc" },
      }),
      prisma.organizationSettings.findUnique({
        where: { organizationId: device.organizationId },
        select: { mcpOfflineGraceHours: true },
      }),
    ]);
    const now = new Date();
    return c.json({
      checkedAt: now,
      offlineGraceHours: Math.min(
        24,
        Math.max(0, settings?.mcpOfflineGraceHours ?? 24),
      ),
      grants: grants.map((grant) => ({
        id: grant.id,
        clientId: grant.oauthClientId,
        clientTarget: grant.clientTarget,
        resource: grant.resource,
        scope: grant.scope,
        expiresAt: grant.expiresAt,
        revokedAt: grant.revokedAt,
        active: !grant.revokedAt && grant.expiresAt > now,
      })),
    });
  },
);
