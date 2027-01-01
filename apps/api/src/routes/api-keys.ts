import { or, orm } from "@checkrail-ai/database";
import { generateMemberApiKey } from "@checkrail-ai/mcp-governance/api-key";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { env } from "../env.js";
import { audit } from "../lib/audit.js";
import { orgEndpointPath } from "../lib/mcp-oauth.js";
import { requireMember, requireProductRole } from "../middleware/session.js";

/**
 * Member API keys for the Org endpoint (ADR-0025): for AI tools that
 * cannot do MCP OAuth. Off until an admin turns them on; Members manage their
 * own, admins see and revoke all. The key value is returned once, on create,
 * and never appears in a later response, a log line or audit metadata.
 */
export const apiKeys = new Hono();

for (const path of ["/v1/me/api-keys", "/v1/me/api-keys/*"]) apiKeys.use(path, requireMember());
for (const path of ["/v1/api-keys", "/v1/api-keys/*"]) apiKeys.use(path, requireMember(), requireProductRole("admin"));

/** ponytail: a per-Member cap so a script cannot mint keys without bound; raise it if a Member has a real need. */
const MAX_LIVE_KEYS_PER_MEMBER = 25;
const DAY_MS = 24 * 60 * 60 * 1000;

function trustedOrigin(c: Context): boolean {
  return c.req.header("origin") === env.adminOrigin;
}

function forbiddenOrigin(c: Context) {
  return c.json({ error: "forbidden", detail: "trusted Origin header required" }, 403);
}

async function keySettings(organizationId: string) {
  const s = await orm.OrganizationSettings.where({ organizationId }).select("memberApiKeysEnabled", "memberApiKeyMaxDays").first();
  return { enabled: s?.memberApiKeysEnabled ?? false, maxDays: s ? s.memberApiKeyMaxDays : 90 };
}

const liveKeys = (now = new Date()) =>
  orm.MemberApiKey.where({ revokedAt: null }).where((k) => or(k.expiresAt.isNull(), k.expiresAt.gt(now)));
/** Every field of `publicKey`, and nothing that is secret. */
const PUBLIC_FIELDS = ["id", "name", "prefix", "expiresAt", "lastUsedAt", "createdAt"] as const;

const publicKey = (k: { id: string; name: string; prefix: string; expiresAt: Date | null; lastUsedAt: Date | null; createdAt: Date }) => ({
  id: k.id,
  name: k.name,
  prefix: k.prefix,
  expiresAt: k.expiresAt,
  lastUsedAt: k.lastUsedAt,
  createdAt: k.createdAt,
});

async function orgEndpoint(organizationId: string): Promise<string | null> {
  if (!env.gatewayUrl) return null;
  const org = await orm.Organization.where({ id: organizationId }).select("slug").first();
  return org?.slug ? `${env.gatewayUrl}${orgEndpointPath(org.slug)}` : null;
}

// --- Member: my API keys -----------------------------------------------------

apiKeys.get("/v1/me/api-keys", async (c) => {
  const member = c.get("member");
  const [settings, keys, endpoint] = await Promise.all([
    keySettings(member.organizationId),
    liveKeys()
      .where({ memberId: member.memberId, organizationId: member.organizationId })
      .select(...PUBLIC_FIELDS)
      .orderBy((k) => k.createdAt.desc())
      .all(),
    orgEndpoint(member.organizationId),
  ]);
  return c.json({ ...settings, orgEndpoint: endpoint, keys: keys.map(publicKey) });
});

const createBody = z.object({
  name: z.string().trim().min(1).max(100),
  /** null = never expires; only when the org sets no cap. */
  expiresInDays: z.number().int().min(1).max(3650).nullable(),
});

apiKeys.post("/v1/me/api-keys", async (c) => {
  if (!trustedOrigin(c)) return forbiddenOrigin(c);
  const parsed = createBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid_request", detail: parsed.error.issues[0]?.message }, 400);
  const member = c.get("member");
  const { enabled, maxDays } = await keySettings(member.organizationId);
  if (!enabled) return c.json({ error: "api_keys_disabled", detail: "Your organization does not allow API keys" }, 403);
  const { expiresInDays } = parsed.data;
  if (maxDays !== null && (expiresInDays === null || expiresInDays > maxDays)) {
    return c.json({ error: "expiry_too_long", detail: `Keys expire within ${maxDays} days in this organization` }, 400);
  }
  const { count } = await liveKeys()
    .where({ memberId: member.memberId })
    .aggregate((a) => ({ count: a.count() }));
  if (count >= MAX_LIVE_KEYS_PER_MEMBER) {
    return c.json({ error: "too_many_keys", detail: `Revoke a key first: at most ${MAX_LIVE_KEYS_PER_MEMBER} at a time` }, 409);
  }

  const { key, prefix, keyHash } = generateMemberApiKey();
  const row = await orm.MemberApiKey.select(...PUBLIC_FIELDS).create({
    organizationId: member.organizationId,
    memberId: member.memberId,
    name: parsed.data.name,
    prefix,
    keyHash,
    expiresAt: expiresInDays === null ? null : new Date(Date.now() + expiresInDays * DAY_MS),
  });
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: "member_api_key.create",
    targetType: "member_api_key",
    targetId: row.id,
    metadata: { name: row.name, prefix, expiresAt: row.expiresAt?.toISOString() ?? null },
  });
  return c.json({ key, apiKey: publicKey(row), orgEndpoint: await orgEndpoint(member.organizationId) }, 201);
});

apiKeys.delete("/v1/me/api-keys/:id", async (c) => {
  if (!trustedOrigin(c)) return forbiddenOrigin(c);
  const member = c.get("member");
  return revoke(c, member, { id: c.req.param("id"), memberId: member.memberId });
});

// --- Admin: every key in the org ---------------------------------------------

apiKeys.get("/v1/api-keys", async (c) => {
  const member = c.get("member");
  const [settings, keys] = await Promise.all([
    keySettings(member.organizationId),
    liveKeys()
      .where({ organizationId: member.organizationId })
      .select(...PUBLIC_FIELDS, "memberId")
      .include("member", (m) => m.select("id").include("user", (u) => u.select("name", "email")))
      .orderBy((k) => k.createdAt.desc())
      .all(),
  ]);
  return c.json({
    ...settings,
    keys: keys.map((k) => ({ ...publicKey(k), memberId: k.memberId, memberName: k.member?.user?.name, memberEmail: k.member?.user?.email })),
  });
});

const settingsBody = z
  .object({ enabled: z.boolean().optional(), maxDays: z.number().int().min(1).max(3650).nullable().optional() })
  .refine((b) => b.enabled !== undefined || b.maxDays !== undefined, "enabled or maxDays is required");

apiKeys.patch("/v1/api-keys/settings", async (c) => {
  if (!trustedOrigin(c)) return forbiddenOrigin(c);
  const parsed = settingsBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid_request", detail: parsed.error.issues[0]?.message }, 400);
  const member = c.get("member");
  const data = {
    ...(parsed.data.enabled !== undefined ? { memberApiKeysEnabled: parsed.data.enabled } : {}),
    ...(parsed.data.maxDays !== undefined ? { memberApiKeyMaxDays: parsed.data.maxDays } : {}),
  };
  await orm.OrganizationSettings.select("organizationId").upsert({
    create: { organizationId: member.organizationId, ...data },
    update: data,
    conflictOn: ["organizationId"],
  });
  // Turning keys off revokes them, so turning keys back on never revives an old one.
  // A lower cap applies to new keys only; existing keys keep their expiry.
  const revokedKeys =
    parsed.data.enabled === false
      ? await orm.MemberApiKey.where({ organizationId: member.organizationId, revokedAt: null }).updateAndCount({
          revokedAt: new Date(),
          revokedByMemberId: member.memberId,
        })
      : 0;
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: "member_api_key.settings",
    targetType: "organization",
    targetId: member.organizationId,
    metadata: { ...parsed.data, revokedKeys },
  });
  return c.json({ ...(await keySettings(member.organizationId)), revokedKeys });
});

apiKeys.delete("/v1/api-keys/:id", async (c) => {
  if (!trustedOrigin(c)) return forbiddenOrigin(c);
  return revoke(c, c.get("member"), { id: c.req.param("id") });
});

async function revoke(
  c: Context,
  member: { organizationId: string; memberId: string; userId: string },
  where: { id: string; memberId?: string },
) {
  const count = await orm.MemberApiKey.where({ ...where, organizationId: member.organizationId, revokedAt: null }).updateAndCount({
    revokedAt: new Date(),
    revokedByMemberId: member.memberId,
  });
  if (count === 0) return c.json({ error: "not_found" }, 404);
  await audit({
    organizationId: member.organizationId,
    actorMemberId: member.memberId,
    actorUserId: member.userId,
    action: "member_api_key.revoke",
    targetType: "member_api_key",
    targetId: where.id,
  });
  return c.json({ revoked: true });
}
