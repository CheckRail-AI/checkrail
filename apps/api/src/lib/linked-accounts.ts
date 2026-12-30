import { createHash, randomBytes } from "node:crypto";
import {
  authorizationUrl,
  clientSecretAad,
  open,
  orgDataKey,
  resourceFor,
  revokeToken,
  safeFetch,
  seal,
  tokenAad,
  type DataKeyStore,
  type UpstreamClient,
} from "@checkrail-ai/credential-broker";
import { isConnectorRef, readStoredManifest, type McpServer } from "@checkrail-ai/manifest-schema";
import { prisma, prismaBase } from "../db.js";
import type { Prisma } from "../generated/client.js";
import { env } from "../env.js";
import { loadProductRoles } from "../middleware/session.js";
import { loadMemberServers } from "../sync/member-sync.js";
import { connectorAsManifestServer } from "./connectors.js";
import { audit } from "./audit.js";
import { hashOAuthSecret } from "./mcp-oauth.js";
import { INVITATION_SESSION_PREFIX, ISSUED_SESSION_PREFIX } from "./onboarding.js";

/** Credential broker, API half (ADR-0020): link on the API, read and refresh on the gateway. */

export const dataKeyStore: DataKeyStore = {
  load: async (organizationId) =>
    (await prisma.orgDataKey.findUnique({ where: { organizationId } }))?.wrappedKey ?? null,
  createIfAbsent: async (organizationId, wrapped) => {
    await prisma.orgDataKey.createMany({
      data: [{ organizationId, wrappedKey: new Uint8Array(wrapped) }],
      skipDuplicates: true,
    });
  },
};

export function brokerEnabled(): boolean {
  return env.credentialKek !== undefined;
}

export async function orgKey(organizationId: string): Promise<Buffer> {
  if (!env.credentialKek) throw new Error("CHECKRAIL_CREDENTIAL_KEK is not set");
  return orgDataKey(env.credentialKek, organizationId, dataKeyStore);
}

/** Where providers send members back after they approve. Admins register this at the provider. */
export function linkCallbackUrl(): string {
  return `${env.betterAuthUrl}/v1/linked-accounts/callback`;
}

/**
 * CheckRail's `client_id` at providers that take Client ID Metadata Documents
 * (CIMD): an HTTPS URL that serves {@link clientMetadataDocument}. One per
 * deployment, so self-hosted installs identify as themselves.
 */
export function clientMetadataUrl(): string {
  return `${env.betterAuthUrl}/v1/linked-accounts/client-metadata.json`;
}

/** The CIMD document: a public client (PKCE, no secret) whose only redirect is the link callback. */
export function clientMetadataDocument() {
  return {
    client_id: clientMetadataUrl(),
    client_name: "CheckRail",
    redirect_uris: [linkCallbackUrl()],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

/**
 * The just-in-time link page a "not linked" tool error points to: one
 * connector, one button. No token in the URL (ADR-0020 §4).
 */
export function linkPageUrl(serverId: string): string {
  return `${env.adminOrigin}/link/${encodeURIComponent(serverId)}`;
}

const LINK_STATE_TTL_MS = 10 * 60 * 1000;

/**
 * Begin a Member's link to one `auth: oauth` server: a single-use state with PKCE,
 * bound to the Member, and the provider's authorize URL. `pendingAuthorizationId`
 * makes the callback return to the MCP consent screen it started from.
 */
export async function startLink(
  member: { organizationId: string; memberId: string },
  serverId: string,
  pendingAuthorizationId: string | null,
): Promise<{ url: string } | { error: "not_assigned" | "not_configured" }> {
  // A Member links only servers their own assignments give them, and only for themselves.
  const server = (await linkableOauthServers(member.organizationId, member.memberId)).find((s) => s.id === serverId);
  if (!server) return { error: "not_assigned" };
  const app = await prisma.upstreamOAuthApp.findUnique({
    where: { organizationId_mcpServerId: { organizationId: member.organizationId, mcpServerId: serverId } },
  });
  if (!app) return { error: "not_configured" };
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  await prisma.upstreamLinkState.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.upstreamLinkState.create({
    data: {
      stateHash: hashOAuthSecret(state),
      organizationId: member.organizationId,
      memberId: member.memberId,
      appId: app.id,
      codeVerifierCiphertext: await sealForOrg(member.organizationId, verifier, `link-state:${member.memberId}:${app.id}`),
      pendingAuthorizationId,
      expiresAt: new Date(Date.now() + LINK_STATE_TTL_MS),
    },
  });
  return {
    url: authorizationUrl(app, {
      clientId: app.clientId,
      redirectUri: linkCallbackUrl(),
      state,
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
      scopes: server.auth?.type === "oauth" ? (server.auth.scopes ?? app.scopes) : app.scopes,
      resource: await resourceFor(server.url!, safeFetch),
    }),
  };
}

export async function upstreamClient(app: {
  organizationId: string;
  mcpServerId: string;
  clientId: string;
  clientSecretCiphertext: Uint8Array | null;
  tokenEndpoint: string;
  revocationEndpoint: string | null;
  tokenEndpointAuthMethod: string;
}): Promise<UpstreamClient> {
  return {
    clientId: app.clientId,
    clientSecret: app.clientSecretCiphertext
      ? open(await orgKey(app.organizationId), app.clientSecretCiphertext, clientSecretAad(app)).toString("utf8")
      : null,
    tokenEndpoint: app.tokenEndpoint,
    revocationEndpoint: app.revocationEndpoint,
    authMethod: app.tokenEndpointAuthMethod,
  };
}

export async function sealForOrg(organizationId: string, value: string, aad: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(seal(await orgKey(organizationId), value, aad));
}

function oauthServers(servers: McpServer[] | undefined, allowClientCredentials = false): McpServer[] {
  const seen = new Set<string>();
  return (servers ?? []).filter((server) => {
    const ok = server.auth?.type === "oauth" || (allowClientCredentials && server.auth?.type === "client_credentials");
    if (!ok || !server.url || seen.has(server.id)) return false;
    seen.add(server.id);
    return true;
  });
}

/**
 * `auth: oauth` or `client_credentials` servers the admin sets sign-in up for:
 * every connector that is not disabled (sign-in setup comes before enabling,
 * ADR-0022), then inline servers in published bundle versions. A connector's
 * definition wins its slug.
 */
export async function orgOauthServers(organizationId: string): Promise<McpServer[]> {
  const [connectors, versions] = await Promise.all([
    prisma.mcpServer.findMany({ where: { organizationId, status: { not: "disabled" } }, orderBy: { slug: "asc" } }),
    prisma.bundleVersion.findMany({
      where: { organizationId, status: "published" },
      orderBy: { createdAt: "desc" },
      select: { id: true, manifest: true },
    }),
  ]);
  return oauthServers(
    [
      ...connectors.map(connectorAsManifestServer),
      ...versions.flatMap((v) =>
        (readStoredManifest(v.manifest, `bundleVersion ${v.id}`).spec.mcpServers ?? []).filter((s): s is McpServer => !isConnectorRef(s)),
      ),
    ],
    true,
  );
}

/** `auth: oauth` servers the Member can reach (Bundles and direct grants). */
export async function memberOauthServers(organizationId: string, memberId: string): Promise<McpServer[]> {
  return oauthServers((await loadMemberServers(organizationId, memberId)) ?? []);
}

/**
 * What a Member may link, and keep linked: the servers they can reach, plus,
 * for editors and security, `oauth` connectors still being set up (draft or in
 * review), so "Test with your account" can run as them. Once such a
 * connector is enabled, only a grant keeps the link.
 */
export async function linkableOauthServers(organizationId: string, memberId: string): Promise<McpServer[]> {
  const reachable = await memberOauthServers(organizationId, memberId);
  const member = await prisma.member.findFirst({ where: { id: memberId, organizationId }, select: { id: true, role: true } });
  const roles = member ? await loadProductRoles(member) : [];
  if (!roles.some((role) => role === "editor" || role === "security" || role === "admin")) return reachable;
  const testing = await prisma.mcpServer.findMany({
    where: { organizationId, status: { in: ["draft", "in_review"] }, authType: "oauth" },
    orderBy: { slug: "asc" },
  });
  return oauthServers([...reachable, ...testing.map(connectorAsManifestServer)]);
}

type Reason = "member_deactivated" | "admin_revoke" | "member_unlink" | "unassigned" | "app_removed" | "relinked" | "connector_moved";

/**
 * Whether revoking this token at the provider would also end links the Member keeps. Google revokes
 * every token of the user in the same Cloud project, not just the one sent, so it is told only when the
 * Member's last link in that project goes. A re-link always keeps one: the tokens just issued.
 * A client id starts with its project's number.
 * https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke
 * ponytail: re-linking with another Google account leaves the old grant at Google, without its token.
 */
export async function revocationEndsOthers(account: { id: string; memberId: string; organizationId: string; app: { clientId: string; revocationEndpoint: string | null } }, reason: Reason) {
  if (reason === "member_deactivated" || !account.app.revocationEndpoint) return false;
  if (new URL(account.app.revocationEndpoint).hostname !== "oauth2.googleapis.com") return false;
  if (reason === "relinked") return true;
  const project = `${account.app.clientId.split("-")[0]}-`;
  const others = await prisma.linkedAccount.count({
    where: {
      id: { not: account.id },
      memberId: account.memberId,
      organizationId: account.organizationId,
      app: { revocationEndpoint: account.app.revocationEndpoint, clientId: { startsWith: project } },
    },
  });
  return others > 0;
}

/**
 * Revoke at the provider (RFC 7009 when advertised, best effort) and delete
 * locally (always). Audited per account, never with a token value.
 */
export async function revokeLinkedAccounts(
  where: { organizationId: string; memberId?: string; appId?: string; id?: string },
  reason: Reason,
  actor: { memberId?: string | null; userId?: string | null; actorType?: "member" | "operator" | "system" },
): Promise<number> {
  const accounts = await prisma.linkedAccount.findMany({ where, include: { app: true } });
  for (const account of accounts) {
    let providerRevoked = false;
    try {
      const key = await orgKey(account.organizationId);
      const client = await upstreamClient(account.app);
      const [hint, blob] = account.refreshTokenCiphertext
        ? (["refresh_token", account.refreshTokenCiphertext] as const)
        : (["access_token", account.accessTokenCiphertext] as const);
      if (blob && !(await revocationEndsOthers(account, reason))) {
        const token = open(key, blob, tokenAad(account, hint === "refresh_token" ? "refresh" : "access")).toString("utf8");
        providerRevoked = await revokeToken(client, { token, hint }, safeFetch);
      }
    } catch (error) {
      console.warn(`[broker] provider revocation failed for linked account ${account.id}:`, error instanceof Error ? error.message : error);
    }
    await prisma.linkedAccount.deleteMany({ where: { id: account.id } });
    await audit({
      organizationId: account.organizationId,
      actorMemberId: actor.memberId ?? null,
      actorUserId: actor.userId ?? null,
      actorType: actor.actorType ?? "member",
      action: "linked_account.revoke",
      targetType: "linked_account",
      targetId: account.id,
      metadata: { memberId: account.memberId, mcpServerId: account.app.mcpServerId, reason, providerRevoked },
    });
  }
  return accounts.length;
}

/**
 * Offboarding: a deactivated Member loses Better Auth sessions (scoped to this org when
 * active in other orgs), member API keys, device refresh tokens, AI tool grants, and
 * (per ADR-0020 §5) every linked account, so reactivation cannot resurrect credentials
 * from before offboarding while preserving the member's role for clean reactivation.
 *
 * This is the database half: grants, API keys, device tokens, sessions and their sign-in scope
 * rows. It takes the caller's transaction so deactivation and revocation commit together; the
 * caller revokes linked accounts after commit (revokeLinkedAccounts), since that calls the provider.
 */
export async function revokeMemberSessions(
  tx: Prisma.TransactionClient,
  organizationId: string,
  memberId: string,
  actor: { memberId?: string | null },
): Promise<void> {
  const revokedAt = new Date();
  const member = await tx.member.findFirst({ where: { id: memberId, organizationId }, select: { id: true, userId: true } });
  const grants = await tx.mcpClientGrant.findMany({
    where: { memberId, organizationId, revokedAt: null },
    select: { id: true },
  });
  const ids = grants.map((grant) => grant.id);
  const otherActiveMemberships = member
    ? await tx.member.count({
        where: { userId: member.userId, active: true, organizationId: { not: organizationId } },
      })
    : 0;
  const sessionWhere = member
    ? otherActiveMemberships > 0
      ? {
          userId: member.userId,
          OR: [{ activeOrganizationId: organizationId }, { activeOrganizationId: null }],
        }
      : { userId: member.userId }
    : null;
  const sessionIds = sessionWhere
    ? (await tx.session.findMany({ where: sessionWhere, select: { id: true } })).map((s) => s.id)
    : [];
  const scopeIdentifiers = sessionIds.flatMap((id) => [`${ISSUED_SESSION_PREFIX}${id}`, `${INVITATION_SESSION_PREFIX}${id}`]);
  if (ids.length > 0) {
    await tx.mcpClientGrant.updateMany({ where: { id: { in: ids }, revokedAt: null }, data: { revokedAt } });
    await tx.mcpRefreshToken.updateMany({ where: { grantId: { in: ids }, revokedAt: null }, data: { revokedAt } });
  }
  await tx.memberApiKey.updateMany({
    where: { memberId, organizationId, revokedAt: null },
    data: { revokedAt, revokedByMemberId: actor.memberId ?? null },
  });
  await tx.deviceToken.updateMany({ where: { memberId, organizationId, revokedAt: null }, data: { revokedAt } });
  if (sessionWhere) await tx.session.deleteMany({ where: sessionWhere });
  if (scopeIdentifiers.length > 0) await tx.verification.deleteMany({ where: { identifier: { in: scopeIdentifiers } } });
}

/** Revoke linked accounts for servers that left all of a Member's assignments (ADR-0020 §5). */
export async function revokeUnassignedLinkedAccounts(organizationId: string): Promise<number> {
  const accounts = await prisma.linkedAccount.findMany({
    where: { organizationId },
    select: { id: true, memberId: true, app: { select: { mcpServerId: true } } },
  });
  let revoked = 0;
  const assigned = new Map<string, Set<string>>();
  for (const account of accounts) {
    if (!assigned.has(account.memberId)) {
      assigned.set(account.memberId, new Set((await linkableOauthServers(organizationId, account.memberId)).map((s) => s.id)));
    }
    if (!assigned.get(account.memberId)!.has(account.app.mcpServerId)) {
      revoked += await revokeLinkedAccounts({ organizationId, id: account.id }, "unassigned", { actorType: "system" });
    }
  }
  return revoked;
}
