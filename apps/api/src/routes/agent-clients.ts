import { Hono } from "hono";
import { z } from "zod";
import { CLIENT_TARGET_IDS } from "@checkrail-ai/manifest-schema";
import { prisma } from "../db.js";
import { env } from "../env.js";
import {
  defaultAllowlistEntries,
  enableAllowlistWithDefaults,
  loadAllowlist,
  revokeDisallowedGrants,
} from "../lib/agent-clients.js";
import { audit } from "../lib/audit.js";
import { requireMember, requireProductRole } from "../middleware/session.js";

/** Agent Client allowlist (ADR-0019 §4): admin role, admin UI only, every change audited. */
export const agentClients = new Hono();

for (const path of ["/v1/agent-client-allowlist", "/v1/agent-client-allowlist/*"]) {
  agentClients.use(path, requireMember(), requireProductRole("admin"));
}

function trustedOrigin(origin: string | undefined): boolean {
  return origin === env.adminOrigin;
}

const exactHttps = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      // Exact callbacks only: no wildcard, no fragment, no credentials. Prefix rules are not accepted.
      return url.protocol === "https:" && !url.username && !url.password && !url.hash && !value.includes("*");
    } catch {
      return false;
    }
  }, "redirect_uri entries are exact https URLs (no patterns)");

const entryBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("client_target"), value: z.enum(CLIENT_TARGET_IDS as unknown as [string, ...string[]]), label: z.string().max(200).optional() }),
  z.object({ kind: z.literal("redirect_uri"), value: exactHttps, label: z.string().max(200).optional() }),
  z.object({ kind: z.literal("client_id"), value: z.string().min(1).max(200), label: z.string().max(200).optional() }),
]);

agentClients.get("/v1/agent-client-allowlist", async (c) => {
  const member = c.get("member");
  const { enabled, entries } = await loadAllowlist(member.organizationId);
  // Name client-id entries after the registered client, so pending ones are recognisable.
  const clientIds = entries.filter((e) => e.kind === "client_id").map((e) => e.value);
  const clients = clientIds.length
    ? await prisma.mcpOAuthClient.findMany({
        where: {
          clientId: { in: clientIds },
          OR: [{ organizationId: null }, { organizationId: member.organizationId }],
        },
        select: { clientId: true, clientName: true, redirectUris: true },
      })
    : [];
  const byId = new Map(clients.map((client) => [client.clientId, client]));
  return c.json({
    enabled,
    entries: entries.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      value: entry.value,
      status: entry.status,
      teamIds: entry.teamIds,
      label: entry.label ?? (entry.kind === "client_id" ? (byId.get(entry.value)?.clientName ?? null) : null),
      redirectUris: entry.kind === "client_id" ? (byId.get(entry.value)?.redirectUris ?? []) : undefined,
      createdAt: entry.createdAt,
    })),
    defaults: defaultAllowlistEntries(),
  });
});

agentClients.patch("/v1/agent-client-allowlist", async (c) => {
  if (!trustedOrigin(c.req.header("origin"))) {
    return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  }
  const parsed = z.object({ enabled: z.boolean() }).safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
  const member = c.get("member");
  if (parsed.data.enabled) {
    await enableAllowlistWithDefaults(member.organizationId);
  } else {
    // Orgs created before settings rows were seeded have none: upsert, as enabling does.
    await prisma.organizationSettings.upsert({
      where: { organizationId: member.organizationId },
      update: { agentClientAllowlistEnabled: false },
      create: { organizationId: member.organizationId, agentClientAllowlistEnabled: false },
    });
  }
  const revokedGrants = parsed.data.enabled ? await revokeDisallowedGrants(member.organizationId) : 0;
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: parsed.data.enabled ? "agent_client_allowlist.enable" : "agent_client_allowlist.disable",
    targetType: "organization",
    targetId: member.organizationId,
    metadata: { revokedGrants },
  });
  return c.json({ enabled: parsed.data.enabled, revokedGrants });
});

agentClients.post("/v1/agent-client-allowlist/entries", async (c) => {
  if (!trustedOrigin(c.req.header("origin"))) {
    return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  }
  const parsed = entryBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "invalid_request", detail: parsed.error.issues[0]?.message }, 400);
  }
  const member = c.get("member");
  const { kind, value, label } = parsed.data;
  const entry = await prisma.agentClientAllowlistEntry.upsert({
    where: { organizationId_kind_value: { organizationId: member.organizationId, kind, value } },
    update: { status: "allowed", ...(label ? { label } : {}) },
    create: { organizationId: member.organizationId, kind, value, label: label ?? null },
  });
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: "agent_client_allowlist.add",
    targetType: "agent_client_allowlist_entry",
    targetId: entry.id,
    metadata: { kind, value },
  });
  return c.json({ entry }, 201);
});

agentClients.post("/v1/agent-client-allowlist/entries/:id/approve", async (c) => {
  if (!trustedOrigin(c.req.header("origin"))) {
    return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  }
  const parsed = decisionBody.safeParse((await c.req.json().catch(() => ({}))) ?? {});
  if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
  const teamIds = parsed.data.teamIds ?? [];
  const result = await decideEntry(c.get("member"), c.req.param("id"), teamIds.length ? "approved_for_teams" : "approved", teamIds, null);
  if ("error" in result) return c.json({ error: result.error }, result.status);
  return c.json(result);
});

agentClients.delete("/v1/agent-client-allowlist/entries/:id", async (c) => {
  if (!trustedOrigin(c.req.header("origin"))) {
    return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  }
  const member = c.get("member");
  const entry = await prisma.agentClientAllowlistEntry.findFirst({
    where: { id: c.req.param("id"), organizationId: member.organizationId },
  });
  if (!entry) return c.json({ error: "not_found" }, 404);
  await prisma.agentClientAllowlistEntry.delete({ where: { id: entry.id } });
  // Removing a client also revokes its live grants, not just future refreshes.
  const revokedGrants = await revokeDisallowedGrants(member.organizationId);
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: "agent_client_allowlist.remove",
    targetType: "agent_client_allowlist_entry",
    targetId: entry.id,
    metadata: { kind: entry.kind, value: entry.value, revokedGrants },
  });
  return c.json({ ok: true, revokedGrants });
});

type Decision = "approved" | "approved_for_teams" | "blocked";
type MemberCtx = { organizationId: string; memberId: string; userId: string };

/**
 * AI tool requests: decide an entry, from a request or the entry itself. Approve is org-wide;
 * Approve for Teams adds Teams to an entry that is not already org-wide; Block
 * revokes live grants. Open requests the decision answers are closed with it.
 */
async function decideEntry(
  member: MemberCtx,
  entryId: string,
  decision: Decision,
  teamIds: string[],
  requestId: string | null,
): Promise<{ error: string; status: 400 | 404 } | { entry: unknown; revokedGrants: number; closed: number }> {
  const { organizationId } = member;
  const entry = await prisma.agentClientAllowlistEntry.findFirst({ where: { id: entryId, organizationId } });
  if (!entry) return { error: "not_found", status: 404 };
  if (decision === "approved_for_teams") {
    if (teamIds.length === 0) return { error: "teams_required", status: 400 };
    const found = await prisma.team.count({ where: { organizationId, id: { in: teamIds } } });
    if (found !== new Set(teamIds).size) return { error: "unknown_team", status: 400 };
  }
  const orgWide = entry.status === "allowed" && entry.teamIds.length === 0;
  const data =
    decision === "blocked"
      ? { status: "blocked" as const, teamIds: [] }
      : decision === "approved" || orgWide
        ? { status: "allowed" as const, teamIds: [] }
        : { status: "allowed" as const, teamIds: [...new Set([...(entry.status === "allowed" ? entry.teamIds : []), ...teamIds])] };
  const updated = await prisma.agentClientAllowlistEntry.update({ where: { id: entry.id }, data });
  const revokedGrants = decision === "blocked" ? await revokeDisallowedGrants(organizationId) : 0;

  // Close what this answers: everything on the entry, or (Teams) the Members now in scope.
  const open = await prisma.agentClientAccessRequest.findMany({ where: { entryId: entry.id, openKey: { not: null } } });
  let answered = open.map((r) => r.id);
  if (data.status === "allowed" && data.teamIds.length > 0) {
    const members = await prisma.member.findMany({ where: { organizationId, id: { in: open.map((r) => r.memberId) } }, select: { id: true, userId: true } });
    const inTeams = new Set(
      (await prisma.teamMember.findMany({ where: { teamId: { in: data.teamIds }, userId: { in: members.map((m) => m.userId) } }, select: { userId: true } })).map((t) => t.userId),
    );
    const userOf = new Map(members.map((m) => [m.id, m.userId]));
    answered = open.filter((r) => r.id === requestId || inTeams.has(userOf.get(r.memberId) ?? "")).map((r) => r.id);
  }
  const { count: closed } = await prisma.agentClientAccessRequest.updateMany({
    where: { id: { in: answered } },
    data: { openKey: null, decision, decidedAt: new Date(), decidedByMemberId: member.memberId },
  });
  await audit({
    organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: decision === "blocked" ? "agent_client_allowlist.block" : "agent_client_allowlist.approve",
    targetType: "agent_client_allowlist_entry",
    targetId: entry.id,
    metadata: { kind: entry.kind, value: entry.value, decision, teamIds: data.teamIds, requestId, closedRequests: closed, revokedGrants },
  });
  return { entry: updated, revokedGrants, closed };
}

const decisionBody = z.object({ teamIds: z.array(z.string().min(1).max(100)).max(100).optional() }).strict();

/** Open requests first (the "Needs you" count), then the last 50 decided. */
agentClients.get("/v1/agent-client-allowlist/requests", async (c) => {
  const { organizationId } = c.get("member");
  const [open, decided] = await Promise.all([
    prisma.agentClientAccessRequest.findMany({ where: { organizationId, openKey: { not: null } }, include: { entry: true }, orderBy: { createdAt: "asc" } }),
    prisma.agentClientAccessRequest.findMany({ where: { organizationId, openKey: null }, include: { entry: true }, orderBy: { decidedAt: "desc" }, take: 50 }),
  ]);
  const rows = [...open, ...decided];
  const members = await prisma.member.findMany({
    where: { organizationId, id: { in: [...new Set(rows.map((r) => r.memberId))] } },
    select: { id: true, user: { select: { id: true, name: true, email: true } } },
  });
  const teams = await prisma.teamMember.findMany({
    where: { userId: { in: members.map((m) => m.user.id) }, team: { organizationId } },
    select: { userId: true, team: { select: { id: true, name: true } } },
  });
  const byId = new Map(members.map((m) => [m.id, m]));
  return c.json({
    openCount: open.length,
    requests: rows.map((r) => {
      const m = byId.get(r.memberId);
      return {
        id: r.id,
        status: r.openKey ? "open" : "decided",
        decision: r.decision,
        reason: r.reason,
        createdAt: r.createdAt,
        decidedAt: r.decidedAt,
        member: m
          ? { id: m.id, name: m.user.name, email: m.user.email, teams: teams.filter((t) => t.userId === m.user.id).map((t) => t.team) }
          : { id: r.memberId, name: null, email: null, teams: [] },
        entry: { id: r.entry.id, kind: r.entry.kind, value: r.entry.value, label: r.entry.label, status: r.entry.status, teamIds: r.entry.teamIds },
      };
    }),
  });
});

for (const [path, decision] of [
  ["/v1/agent-client-allowlist/requests/:id/approve", null],
  ["/v1/agent-client-allowlist/requests/:id/block", "blocked"],
] as const) {
  agentClients.post(path, async (c) => {
    if (!trustedOrigin(c.req.header("origin"))) {
      return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
    }
    const member = c.get("member");
    const parsed = decisionBody.safeParse((await c.req.json().catch(() => ({}))) ?? {});
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const request = await prisma.agentClientAccessRequest.findFirst({ where: { id: c.req.param("id"), organizationId: member.organizationId } });
    if (!request) return c.json({ error: "not_found" }, 404);
    if (!request.openKey) return c.json({ error: "already_decided" }, 409);
    const teamIds = parsed.data.teamIds ?? [];
    const result = await decideEntry(member, request.entryId, decision ?? (teamIds.length ? "approved_for_teams" : "approved"), teamIds, request.id);
    if ("error" in result) return c.json({ error: result.error }, result.status);
    return c.json(result);
  });
}

agentClients.post("/v1/agent-client-allowlist/entries/:id/block", async (c) => {
  if (!trustedOrigin(c.req.header("origin"))) {
    return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
  }
  const result = await decideEntry(c.get("member"), c.req.param("id"), "blocked", [], null);
  if ("error" in result) return c.json({ error: result.error }, result.status);
  return c.json(result);
});

/** A Member's own requests (My access → My requests). The reason is theirs to see. */
agentClients.get("/v1/me/agent-client-requests", requireMember(), async (c) => {
  const { organizationId, memberId } = c.get("member");
  const rows = await prisma.agentClientAccessRequest.findMany({
    where: { organizationId, memberId },
    include: { entry: { select: { label: true, value: true } } },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return c.json({
    requests: rows.map((r) => ({
      id: r.id,
      aiTool: r.entry.label ?? r.entry.value,
      reason: r.reason,
      status: r.openKey ? "open" : r.decision,
      createdAt: r.createdAt,
      decidedAt: r.decidedAt,
    })),
  });
});
