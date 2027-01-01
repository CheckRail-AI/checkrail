import { policyStore } from "@checkrail-ai/database/governance";
import { memberTeamIds as loadMemberTeamIds } from "@checkrail-ai/mcp-governance/policy-store";
import { prisma } from "../db.js";
import { hostedRedirectUris, isNativeRedirect, publicMcpClients, validateRedirectUri } from "./mcp-oauth.js";

/**
 * Agent Client allowlist (ADR-0019 §4). An entry names a client one of three
 * ways, all exact: a built-in Client Target id, a hosted client's fixed callback
 * (the code can only be delivered there, so it is a reliable identity), or a
 * client id an admin approved. No host or path-prefix patterns: any connector
 * under the same host would match. Admin-registered clients are approved by
 * being registered, so they always pass in their own org.
 */
export interface AllowlistEntryLike {
  id?: string;
  kind: "client_target" | "redirect_uri" | "client_id";
  value: string;
  status: "allowed" | "pending" | "blocked";
  /** Approved for these Teams only; empty or absent = the whole org. */
  teamIds?: string[];
}

/** Why a client is refused, so authorize can show the right page. */
export type AllowlistVerdict =
  | { allowed: true }
  | { allowed: false; reason: "blocked" | "not_in_team"; entryId?: string }
  | { allowed: false; reason: "unknown" };

export interface AgentClientIdentity {
  clientId: string;
  /** Set for admin-registered clients. */
  clientOrganizationId: string | null;
  /** The device loopback resource's Client Target, or a built-in client's id. */
  clientTarget: string | null;
  /** Hosted (https) callbacks this client is identified by; native ones identify nothing. */
  redirectUris: string[];
}

interface VerdictInput {
  organizationId: string;
  enabled: boolean;
  entries: AllowlistEntryLike[];
  identity: AgentClientIdentity;
  /** The Member's Teams, for Team-scoped entries; none means only org-wide entries count. */
  memberTeamIds?: readonly string[];
}

/**
 * A matching `blocked` entry refuses, even with the allowlist off. Otherwise a
 * matching `allowed` entry admits the Member when it is org-wide or names one
 * of their Teams.
 */
export function agentClientVerdict(input: VerdictInput): AllowlistVerdict {
  const { identity } = input;
  const matching = input.entries.filter(
    (entry) =>
      (entry.kind === "client_id" && entry.value === identity.clientId) ||
      (entry.kind === "client_target" && entry.value === identity.clientTarget) ||
      (entry.kind === "redirect_uri" && identity.redirectUris.includes(entry.value)),
  );
  const blocked = matching.find((entry) => entry.status === "blocked");
  if (blocked) return { allowed: false, reason: "blocked", entryId: blocked.id };
  if (!input.enabled || identity.clientOrganizationId === input.organizationId) return { allowed: true };
  const allowed = matching.filter((entry) => entry.status === "allowed");
  const teams = input.memberTeamIds ?? [];
  if (allowed.some((entry) => !entry.teamIds?.length || entry.teamIds.some((t) => teams.includes(t)))) {
    return { allowed: true };
  }
  return allowed[0] ? { allowed: false, reason: "not_in_team", entryId: allowed[0].id } : { allowed: false, reason: "unknown" };
}

export function agentClientAllowed(input: VerdictInput): boolean {
  return agentClientVerdict(input).allowed;
}

export function identityFor(
  client: { clientId: string; organizationId: string | null; redirectUris: unknown; clientName?: string | null },
  context: { clientTarget: string | null; redirectUri: string | null },
): AgentClientIdentity {
  const registered = Array.isArray(client.redirectUris)
    ? client.redirectUris.filter((v): v is string => typeof v === "string")
    : [];
  // A grant without a recorded callback (made before callbacks were recorded) is judged by the client's registration.
  const candidates = context.redirectUri ? [context.redirectUri] : registered;
  return {
    clientId: client.clientId,
    clientOrganizationId: client.organizationId,
    clientTarget:
      context.clientTarget ??
      (client.clientId in publicMcpClients ? client.clientId : null) ??
      nativeClientTarget(candidates, client.clientName ?? null),
    redirectUris: candidates.filter((uri) => !isNativeRedirect(uri)),
  };
}

/**
 * A laptop client that registers by DCR (Cursor or Claude Code on /v1/mcp) is
 * known only by its native callback: map it to the built-in Client Target that
 * uses that callback. ponytail: a local app can pick the same loopback path, so
 * this is as strong as the device loopback's Client Target and no stronger;
 * native clients have no verifiable identity (RFC 8252 §8.6). Several built-ins share
 * `/callback` on any port, so the DCR client_name ("Claude Code (github)") breaks the tie.
 */
function nativeClientTarget(redirectUris: string[], clientName: string | null): string | null {
  const clients = Object.values(publicMcpClients);
  const named = (client: (typeof clients)[number]) => clientName?.toLowerCase().includes(client.clientName.toLowerCase()) ?? false;
  for (const uri of redirectUris.filter(isNativeRedirect)) {
    // An exact callback first; loopback ports vary, and several built-ins share `/callback`.
    const loose = clients.filter((client) => validateRedirectUri(uri, client.redirectUris));
    const match =
      clients.find((client) => client.redirectUris.includes(uri)) ?? loose.find(named) ?? loose[0];
    if (match) return match.clientId;
  }
  return null;
}

const HOSTED_LABELS: Record<string, string> = {
  "https://claude.ai/api/mcp/auth_callback": "Claude (claude.ai)",
  "https://claude.com/api/mcp/auth_callback": "Claude (claude.com)",
  "https://chatgpt.com/connector_platform_oauth_redirect": "ChatGPT",
  "https://vertexaisearch.cloud.google.com/oauth-redirect": "Gemini Enterprise",
  "https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect": "Microsoft 365 Copilot",
  "https://antigravity.google/oauth-callback": "Antigravity",
};

/** New orgs start with the built-in Client Targets and the known hosted clients allowed. */
export function defaultAllowlistEntries(): { kind: AllowlistEntryLike["kind"]; value: string; label: string }[] {
  return [
    ...Object.values(publicMcpClients).map((client) => ({
      kind: "client_target" as const,
      value: client.clientId,
      label: client.clientName,
    })),
    ...hostedRedirectUris.map((uri) => ({
      kind: "redirect_uri" as const,
      value: uri,
      label: HOSTED_LABELS[uri] ?? new URL(uri).host,
    })),
  ];
}

type Db = Pick<typeof prisma, "organizationSettings" | "agentClientAllowlistEntry">;

/** Seeds the defaults only the first time: re-enabling keeps the entries an admin removed removed. */
export async function enableAllowlistWithDefaults(organizationId: string, db: Db = prisma): Promise<void> {
  await db.organizationSettings.upsert({
    where: { organizationId },
    update: { agentClientAllowlistEnabled: true },
    create: { organizationId, agentClientAllowlistEnabled: true },
  });
  if ((await db.agentClientAllowlistEntry.count({ where: { organizationId } })) > 0) return;
  await db.agentClientAllowlistEntry.createMany({
    data: defaultAllowlistEntries().map((entry) => ({ ...entry, organizationId })),
    skipDuplicates: true,
  });
}

export async function loadAllowlist(organizationId: string) {
  const [settings, entries] = await Promise.all([
    prisma.organizationSettings.findUnique({
      where: { organizationId },
      select: { agentClientAllowlistEnabled: true },
    }),
    prisma.agentClientAllowlistEntry.findMany({ where: { organizationId }, orderBy: { createdAt: "asc" } }),
  ]);
  return { enabled: settings?.agentClientAllowlistEnabled ?? false, entries };
}

export async function agentClientVerdictFor(
  organizationId: string,
  identity: AgentClientIdentity,
  memberId: string,
): Promise<AllowlistVerdict> {
  const [{ enabled, entries }, memberTeamIds] = await Promise.all([
    loadAllowlist(organizationId),
    loadMemberTeamIds(policyStore, organizationId, memberId),
  ]);
  return agentClientVerdict({ organizationId, enabled, entries, identity, memberTeamIds });
}

export async function isAgentClientAllowed(
  organizationId: string,
  identity: AgentClientIdentity,
  memberId: string,
): Promise<boolean> {
  return (await agentClientVerdictFor(organizationId, identity, memberId)).allowed;
}

/** Queue an unknown client for an admin; never downgrades an entry that is already allowed or blocked. */
export async function recordPendingClient(organizationId: string, clientId: string, label: string) {
  return prisma.agentClientAllowlistEntry.upsert({
    where: { organizationId_kind_value: { organizationId, kind: "client_id", value: clientId } },
    update: {},
    create: { organizationId, kind: "client_id", value: clientId, status: "pending", label: label.slice(0, 200) },
  });
}

/** Team ids per Member, for checking many grants at once. */
async function teamIdsByMember(organizationId: string, memberIds: string[]): Promise<Map<string, string[]>> {
  const members = await prisma.member.findMany({ where: { organizationId, id: { in: memberIds } }, select: { id: true, userId: true } });
  const rows = await prisma.teamMember.findMany({
    where: { userId: { in: members.map((m) => m.userId) }, team: { organizationId } },
    select: { userId: true, teamId: true },
  });
  return new Map(members.map((m) => [m.id, rows.filter((r) => r.userId === m.userId).map((r) => r.teamId)]));
}

/**
 * Revoke every live grant in the org whose client the allowlist no longer
 * allows, with its refresh tokens. Returns how many were revoked.
 */
export async function revokeDisallowedGrants(organizationId: string): Promise<number> {
  const { enabled, entries } = await loadAllowlist(organizationId);
  // A blocked entry refuses even with the allowlist off.
  if (!enabled && !entries.some((e) => e.status === "blocked")) return 0;
  const grants = await prisma.mcpClientGrant.findMany({
    where: { organizationId, revokedAt: null, expiresAt: { gt: new Date() } },
    include: { oauthClient: { select: { clientId: true, organizationId: true, redirectUris: true, clientName: true } } },
  });
  const teams = await teamIdsByMember(organizationId, [...new Set(grants.map((g) => g.memberId))]);
  const disallowed = grants
    .filter(
      (grant) =>
        !agentClientAllowed({
          organizationId,
          enabled,
          entries,
          memberTeamIds: teams.get(grant.memberId) ?? [],
          identity: identityFor(grant.oauthClient, {
            clientTarget: grant.clientTarget,
            redirectUri: grant.redirectUri,
          }),
        }),
    )
    .map((grant) => grant.id);
  if (disallowed.length === 0) return 0;
  const revokedAt = new Date();
  await prisma.$transaction([
    prisma.mcpClientGrant.updateMany({ where: { id: { in: disallowed } }, data: { revokedAt } }),
    prisma.mcpRefreshToken.updateMany({ where: { grantId: { in: disallowed }, revokedAt: null }, data: { revokedAt } }),
  ]);
  return disallowed.length;
}

/** The admin's name for this client: an allowed entry's label, never the self-asserted client_name. */
export function agentClientLabel(entries: (AllowlistEntryLike & { label?: string | null })[], identity: AgentClientIdentity): string | null {
  const match = entries.find(
    (entry) =>
      entry.status === "allowed" &&
      entry.label &&
      ((entry.kind === "client_id" && entry.value === identity.clientId) ||
        (entry.kind === "client_target" && entry.value === identity.clientTarget) ||
        (entry.kind === "redirect_uri" && identity.redirectUris.includes(entry.value))),
  );
  return match?.label ?? null;
}
