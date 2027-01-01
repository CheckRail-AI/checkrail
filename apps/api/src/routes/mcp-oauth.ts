import { Hono, type Context } from "hono";
import { auth } from "../auth.js";
import { prisma } from "../db.js";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTH_CODE_TTL_SECONDS,
  env,
  REFRESH_TOKEN_TTL_DAYS,
} from "../env.js";
import { policyStore } from "@checkrail-ai/database/governance";
import { offByDefault, policySummary } from "@checkrail-ai/mcp-governance";
import { loadToolPolicy } from "@checkrail-ai/mcp-governance/policy-store";
import {
  agentClientLabel,
  agentClientVerdictFor,
  identityFor,
  loadAllowlist,
  isAgentClientAllowed,
  recordPendingClient,
  revokeDisallowedGrants,
} from "../lib/agent-clients.js";
import { audit } from "../lib/audit.js";
import { assertSyncAllowed, CommercialError } from "../lib/commercial.js";
import { brokerEnabled, startLink } from "../lib/linked-accounts.js";
import { resolveSessionScope } from "../lib/onboarding.js";
import { initials, pageShell } from "../lib/page-shell.js";
import { signInErrorText, signInForm } from "../lib/sign-in-form.js";
import { loadMemberServers } from "../sync/member-sync.js";
import { checkrailAccessSummary } from "../mcp/server.js";
import {
  authenticateClient,
  authorizationResponseUrl,
  buildAuthorizationServerMetadata,
  canSkipConsent,
  consumeAuthorizationCode,
  hashOAuthSecret,
  isNativeRedirect,
  issueMcpAccessToken,
  orgEndpointPath,
  parseClientCredentials,
  parseRequestedScopes,
  publicMcpClients,
  randomOAuthSecret,
  resolveMcpResource,
  rotateRefreshToken,
  CHECKRAIL_AUTHOR_SCOPE,
  CHECKRAIL_MCP_SERVER_ID,
  CHECKRAIL_READ_SCOPE,
  validateClientRegistration,
  validateRedirectUri,
} from "../lib/mcp-oauth.js";
import { getMcpJwks, getMcpSigningKey } from "../lib/mcp-signing.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { hasRole, loadProductRoles, memberContextFromHeaders } from "../middleware/session.js";

export const mcpOauth = new Hono();

const GRANT_TTL_MS = REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;

interface AuthorizationRequest {
  kind: "device_loopback" | "control_plane" | "gateway";
  clientId: string;
  redirectUri: string;
  resource: string;
  deviceId: string | null;
  clientTarget: string | null;
  /** Org endpoint only: the org the resource (and so the token) is bound to. */
  orgSlug: string | null;
  serverId: string | null;
  /** Space-separated; for control_plane already capped to the member's role at consent. */
  scope: string;
  codeChallenge: string;
  state?: string;
}

function oauthError(
  c: Context,
  error: string,
  detail: string,
  status = 400,
) {
  return c.json({ error, error_description: detail }, status as 400);
}

function parseAuthorizationRequest(
  input: Record<string, string>,
): AuthorizationRequest | { error: string; detail: string } {
  if (input.response_type !== "code") {
    return { error: "unsupported_response_type", detail: "response_type must be code" };
  }
  if (
    !input.code_challenge ||
    input.code_challenge_method !== "S256"
  ) {
    return { error: "invalid_request", detail: "PKCE S256 is required" };
  }
  if (!input.client_id || !input.redirect_uri || !input.resource) {
    return {
      error: "invalid_request",
      detail: "client_id, redirect_uri, and resource are required",
    };
  }
  const parsedResource = resolveMcpResource(input.resource, env.betterAuthUrl, env.gatewayUrl);
  if (!parsedResource) {
    return {
      error: "invalid_target",
      detail: "resource must be a device loopback MCP URL, this server's /v1/mcp, or a gateway Org endpoint",
    };
  }
  const scopes = parseRequestedScopes(parsedResource.kind, input.scope);
  if (!scopes) {
    return { error: "invalid_scope", detail: "requested scope is not allowed for this resource" };
  }
  const device = parsedResource.kind === "device_loopback" ? parsedResource : null;
  const gateway = parsedResource.kind === "gateway" ? parsedResource : null;
  // Hosted (https) callbacks are for Agent Clients on /v1/mcp and the Org endpoint only; the Org
  // endpoint also takes laptop clients (Cursor, Claude Code) without a CheckRail Agent.
  if (device && !isNativeRedirect(input.redirect_uri)) {
    return {
      error: "invalid_request",
      detail: "device loopback resources accept only native (loopback or Cursor) callbacks",
    };
  }
  if (
    device &&
    input.client_id in publicMcpClients &&
    input.client_id !== device.clientTarget
  ) {
    return {
      error: "unauthorized_client",
      detail: "built-in client_id must match the resource Client Target",
    };
  }
  return {
    kind: parsedResource.kind,
    clientId: input.client_id,
    redirectUri: input.redirect_uri,
    resource: parsedResource.resource,
    deviceId: device?.deviceId ?? null,
    clientTarget: device?.clientTarget ?? null,
    orgSlug: gateway?.orgSlug ?? null,
    serverId: gateway?.serverId ?? null,
    scope: scopes.join(" "),
    codeChallenge: input.code_challenge,
    ...(input.state ? { state: input.state } : {}),
  };
}

async function loadClient(clientId: string) {
  const builtIn = publicMcpClients[clientId as keyof typeof publicMcpClients];
  if (builtIn) {
    return prisma.mcpOAuthClient.upsert({
      where: { clientId },
      update: {
        clientName: builtIn.clientName,
        redirectUris: [...builtIn.redirectUris],
      },
      create: {
        clientId,
        clientName: builtIn.clientName,
        applicationType: "native",
        tokenEndpointAuthMethod: "none",
        redirectUris: [...builtIn.redirectUris],
        dynamicallyRegistered: false,
      },
    });
  }
  return prisma.mcpOAuthClient.findUnique({ where: { clientId } });
}

/**
 * Admin-registered clients (Gemini Enterprise, Copilot Studio) may not send RFC
 * 8707 `resource`: default it to their org's aggregated Org endpoint. So may the
 * Gemini app's DCR client (confidential, no org): default it to the signed-in
 * Member's org when they have exactly one, or ask them to sign in first.
 * Public clients must still name the resource.
 * ponytail: a Member of several orgs still gets "resource required" for such a client.
 */
async function withDefaultResource(
  input: Record<string, string>,
  headers: Headers,
): Promise<Record<string, string> | "login"> {
  if (input.resource || !input.client_id || !env.gatewayUrl) return input;
  const client = await prisma.mcpOAuthClient.findUnique({
    where: { clientId: input.client_id },
    select: { organizationId: true, applicationType: true, tokenEndpointAuthMethod: true },
  });
  if (!client) return input;
  let slug: string | undefined;
  if (client.organizationId) {
    slug = (await prisma.organization.findUnique({ where: { id: client.organizationId }, select: { slug: true } }))?.slug;
  } else if (client.applicationType === "web" && client.tokenEndpointAuthMethod !== "none") {
    const session = await auth.api.getSession({ headers });
    if (!session) return "login";
    const scope = await resolveSessionScope(session.session.id);
    if (scope.scoped && "error" in scope) return input;
    const members = await prisma.member.findMany({
      where: {
        userId: session.user.id,
        active: true,
        ...(scope.scoped ? { organizationId: scope.organizationId } : {}),
      },
      select: { organization: { select: { slug: true } } },
      take: 2,
    });
    if (members.length === 1) slug = members[0]!.organization.slug;
  }
  return slug ? { ...input, resource: `${env.gatewayUrl}${orgEndpointPath(slug)}` } : input;
}

function clientRedirectUris(client: { redirectUris: unknown }): string[] {
  return Array.isArray(client.redirectUris)
    ? client.redirectUris.filter((value): value is string => typeof value === "string")
    : [];
}

function encodeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Email first, like device enrollment (see signInForm). A failed sign-in comes back with ?error=. */
function loginPage(returnTo: string, error?: string): string {
  // Same-origin path: Better Auth resolves it against BETTER_AUTH_URL, which c.req.url may not be behind a proxy.
  const url = new URL(returnTo, env.betterAuthUrl);
  returnTo = url.pathname + url.search;
  return pageShell({
    title: "Sign in",
    body: signInForm({
      heading: "Sign in to connect your AI tool",
      intro: "Use your company account. Your AI tool never gets your sign-in.",
      returnTo,
      errorReturn: returnTo,
      error: signInErrorText(error),
    }),
  });
}

const SCOPE_DESCRIPTIONS: Record<string, string> = {
  [CHECKRAIL_READ_SCOPE]:
    "Read your organization's bundles, SkillPacks, inventory, and assignments — never more than your own role allows.",
  [CHECKRAIL_AUTHOR_SCOPE]:
    "Create and edit draft bundle versions and SkillPack versions, and submit them for security review. It can never approve, publish, or assign anything.",
};

type ConsentTarget =
  | { deviceName: string }
  | { organizationName: string }
  | { orgEndpoint: string; serverId: string | null };

/** The authorize request as form fields, so a POST can re-run every check. */
function authorizeFields(request: AuthorizationRequest): Record<string, string> {
  return {
    response_type: "code",
    client_id: request.clientId,
    redirect_uri: request.redirectUri,
    resource: request.resource,
    scope: request.scope,
    code_challenge: request.codeChallenge,
    code_challenge_method: "S256",
    ...(request.state ? { state: request.state } : {}),
  };
}

/** Where to come back after signing in from a POST: the GET authorize with the same request. */
function authorizeUrl(request: AuthorizationRequest): string {
  return `/oauth/mcp/authorize?${new URLSearchParams(authorizeFields(request))}`;
}

function hiddenFields(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${encodeHtml(name)}" value="${encodeHtml(value)}">`)
    .join("");
}

/**
 * An AI tool the allowlist does not let this Member use. Pending or out of
 * Team: the Member may ask, with an optional reason. Blocked: nothing to ask.
 * The way back is the client's registered callback with access_denied.
 */
function notApprovedPage(
  request: AuthorizationRequest,
  label: string,
  state: "blocked" | "can_request" | "requested",
  org?: string | null,
): string {
  const back = authorizationResponseUrl(request.redirectUri, env.mcpOauthIssuer, { error: "access_denied" }, request.state);
  const host = (() => {
    try {
      return new URL(request.redirectUri).host || new URL(request.redirectUri).protocol;
    } catch {
      return "the AI tool";
    }
  })();
  const name = encodeHtml(label);
  const orgName = encodeHtml(org || "your organization");
  const body =
    state === "blocked"
      ? `<main class="narrow"><span class="badge b-deny">blocked</span><h1>${orgName} has blocked ${name}</h1><p class="muted">Ask your admin if you think this is a mistake.</p>`
      : state === "requested"
        ? `<main class="narrow ok"><span class="badge b-pend">requested</span><h1>Request sent</h1><p class="muted">Your admin will see your request for <b>${name}</b>. Once it is approved, connect again from the AI tool. You can follow it on My access.</p>`
        : `<main class="narrow"><span class="badge b-pend">not approved</span><div class="stack"><h1>${name} isn’t approved at ${orgName} yet</h1><p class="muted">${orgName} only lets approved AI tools work with its connectors. You can ask your admin for it — say why, and they’ll see it with your name.</p></div>
<form method="post" action="/oauth/mcp/access-requests" class="stack">${hiddenFields(authorizeFields(request))}
<label for="reason">Why do you need it? <span class="muted">(optional)</span></label>
<textarea id="reason" name="reason" maxlength="500"></textarea>
<div class="actions"><a class="btn btn-ghost" href="${encodeHtml(back)}">Cancel</a><button class="btn btn-primary" type="submit">Send request</button></div></form>`;
  return pageShell({
    title: "AI tool not approved",
    org,
    body: `${body}<p class="small"><a href="${encodeHtml(back)}">Return to ${encodeHtml(host)}</a></p></main>`,
  });
}

/** What the Org endpoint consent shows: who, which AI tool, and each connector it will reach. */
interface OrgConsentDetails {
  member: { email: string; name: string | null; teams: string[] };
  aiTool: string;
  connectors: {
    id: string;
    name: string;
    summary: string;
    signIn: "none" | "linked" | "not_linked" | "not_configured";
  }[];
  leftOut: string[];
  notice: { server: string; outcome: string } | null;
}

const ORG_TOOL_CAP = 100;

async function orgConsentDetails(
  request: AuthorizationRequest,
  context: { organizationId: string; memberId: string; client: { clientId: string; clientName: string | null; organizationId: string | null; redirectUris: unknown } },
  notice: OrgConsentDetails["notice"],
): Promise<OrgConsentDetails> {
  const { organizationId, memberId } = context;
  const member = await prisma.member.findUniqueOrThrow({ where: { id: memberId }, include: { user: { select: { email: true, name: true } } } });
  const identity = identityFor(context.client, { clientTarget: request.clientTarget, redirectUri: request.redirectUri });
  // ponytail: "remote" here is http/sse with a URL, as the Org endpoint serves; it does not
  // re-check every gateway availability rule (keychain headers, proxy: false).
  // The seeded CheckRail Admins entry gives way to the built-in row below (ADR-0023).
  const servers = ((await loadMemberServers(organizationId, memberId)) ?? []).filter(
    (s) => s.transport !== "stdio" && s.url && s.id !== CHECKRAIL_MCP_SERVER_ID && (!request.serverId || s.id === request.serverId),
  );
  const checkrail =
    !request.serverId || request.serverId === CHECKRAIL_MCP_SERVER_ID ? checkrailAccessSummary(await loadProductRoles(member)) : null;
  const ids = servers.map((s) => s.id);
  const [teams, { entries }, policy, catalog, apps] = await Promise.all([
    prisma.teamMember.findMany({ where: { userId: member.userId, team: { organizationId } }, select: { team: { select: { name: true } } } }),
    loadAllowlist(organizationId),
    loadToolPolicy(policyStore, {
      organizationId,
      memberId,
      caller: { clientId: context.client.clientId, clientTarget: identity.clientTarget, redirectUri: request.redirectUri },
    }),
    prisma.mcpToolCatalogEntry.findMany({
      where: { organizationId, mcpServerId: { in: ids }, retiredAt: null },
      select: { mcpServerId: true, toolName: true, readOnlyHint: true, destructiveHint: true },
    }),
    prisma.upstreamOAuthApp.findMany({
      where: { organizationId, mcpServerId: { in: ids } },
      include: { linkedAccounts: { where: { memberId, revokedAt: null }, select: { id: true } } },
    }),
  ]);
  const appBy = new Map(apps.map((a) => [a.mcpServerId, a]));
  let listed = 0;
  const leftOut: string[] = [];
  const connectors = servers.map((server) => {
    const tools = catalog
      .filter((t) => t.mcpServerId === server.id)
      .map((t) => ({ name: t.toolName, offByDefault: offByDefault(server.url, t.toolName), annotations: { readOnlyHint: t.readOnlyHint ?? undefined, destructiveHint: t.destructiveHint ?? undefined } }));
    // Tools past the Org endpoint's cap are dropped in server order; the catalog says how many each adds,
    // so a connector is named when some or all of its tools fall past the cap.
    if (tools.length > 0 ? listed + tools.length > ORG_TOOL_CAP : listed >= ORG_TOOL_CAP) leftOut.push(server.displayName ?? server.id);
    listed += tools.length;
    const app = appBy.get(server.id);
    return {
      id: server.id,
      name: server.displayName ?? server.id,
      summary: policySummary(policy.rules, server.id, policy.subject, tools.length ? tools : null),
      signIn:
        server.auth?.type !== "oauth"
          ? ("none" as const)
          : !app
            ? ("not_configured" as const)
            : app.linkedAccounts.length
              ? ("linked" as const)
              : ("not_linked" as const),
    };
  });
  if (checkrail) {
    connectors.push({
      id: CHECKRAIL_MCP_SERVER_ID,
      name: "CheckRail",
      summary: `${checkrail}. Approving and publishing stay in the browser.`,
      signIn: "none",
    });
  }
  return {
    member: { email: member.user.email, name: member.user.name, teams: teams.map((t) => t.team.name) },
    aiTool: agentClientLabel(entries, identity) ?? context.client.clientName ?? context.client.clientId,
    connectors,
    leftOut,
    notice,
  };
}

const SIGN_IN_TEXT: Record<OrgConsentDetails["connectors"][number]["signIn"], string> = {
  none: "",
  linked: "linked",
  not_linked: "Needs your account",
  not_configured: "Sign-in not set up by your admin yet",
};

function orgConsentBody(request: AuthorizationRequest, details: OrgConsentDetails, organizationName: string): string {
  const hidden = hiddenFields(authorizeFields(request));
  const ai = encodeHtml(details.aiTool);
  const org = encodeHtml(organizationName || "your organization");
  const notice = details.notice
    ? `<p class="${details.notice.outcome === "linked" ? "ok-text" : "warn"}">${
        details.notice.outcome === "linked"
          ? `Linked ${encodeHtml(details.notice.server)}.`
          : `Linking ${encodeHtml(details.notice.server)} did not finish (${encodeHtml(details.notice.outcome)}). You can try again, or link it later when your AI tool asks.`
      }</p>`
    : "";
  const rows = details.connectors
    .map((c) => {
      const action =
        c.signIn === "linked"
          ? `<span class="badge b-key">${encodeHtml(SIGN_IN_TEXT.linked)}</span>`
          : c.signIn === "not_linked" && brokerEnabled()
            ? `<form method="post" action="/oauth/mcp/link-now" class="inline">${hidden}<input type="hidden" name="server" value="${encodeHtml(c.id)}"><button type="submit" class="btn btn-sm btn-key">Link ${encodeHtml(c.name)}</button></form>`
            : SIGN_IN_TEXT[c.signIn]
              ? `<span class="small muted">${encodeHtml(SIGN_IN_TEXT[c.signIn])}</span>`
              : "";
      return `<div class="row"><span class="logo" aria-hidden="true">${encodeHtml(initials(c.name))}</span><div class="grow"><b>${encodeHtml(c.name)}</b><span class="small muted">${encodeHtml(c.summary)}</span></div>${action}</div>`;
    })
    .join("");
  const oauth = details.connectors.filter((c) => c.signIn !== "none");
  const linked = oauth.filter((c) => c.signIn === "linked").length;
  const who = details.member.name || details.member.email;
  return `${notice}<div class="who"><span class="avatar" aria-hidden="true">${encodeHtml(initials(who))}</span><span class="grow"><b>${encodeHtml(who)}</b><span class="small muted">${
    details.member.teams.length ? `${encodeHtml(details.member.teams.join(", "))} · ` : ""
  }signed in as ${encodeHtml(details.member.email)}</span></span></div>
<section class="stack" aria-labelledby="reach"><div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px"><h2 id="reach" class="kicker">${ai} will be able to reach</h2>${
    oauth.length ? `<span class="small muted">${linked} of ${oauth.length} linked</span>` : ""
  }</div>
${rows || '<p class="muted">No connectors are assigned to you yet.</p>'}
${details.leftOut.length ? `<p class="warn small">Over the ${ORG_TOOL_CAP}-tool limit, some or all tools are left out of: ${encodeHtml(details.leftOut.join(", "))}.</p>` : ""}
${oauth.length ? `<p class="small muted">Your accounts stay with CheckRail, encrypted. ${ai} never sees your ${encodeHtml(oauth.map((c) => c.name).join(", "))} sign-in. Linking now is optional — ${ai} will ask the first time it needs one.</p>` : ""}
</section>
<div class="note">${org}’s admins can see which tools ${ai} runs for you and when — not what you ask or what comes back. After you allow, you return to ${encodeHtml(new URL(request.redirectUri).host || new URL(request.redirectUri).protocol)}.</div>`;
}

function consentPage(
  request: AuthorizationRequest,
  clientName: string,
  target: ConsentTarget,
  details?: OrgConsentDetails,
): string {
  const hidden = hiddenFields(authorizeFields(request));
  const ai = encodeHtml(details?.aiTool ?? clientName);
  const back = encodeHtml(new URL(request.redirectUri).host || new URL(request.redirectUri).protocol);
  const org = "orgEndpoint" in target ? target.orgEndpoint : "organizationName" in target ? target.organizationName : null;
  const heading =
    details || "orgEndpoint" in target
      ? `${ai} wants to work as you at ${encodeHtml(org ?? "your organization")}`
      : "deviceName" in target
        ? `Allow ${ai} on ${encodeHtml(target.deviceName)}`
        : `${ai} wants to work with CheckRail as you`;
  const body = details
    ? orgConsentBody(request, details, org ?? "")
    : "orgEndpoint" in target
      ? `<p class="muted">It will use ${
          target.serverId ? `the <b>${encodeHtml(target.serverId)}</b> connector` : "the connectors your team has"
        }, with the rules your admins set.</p><div class="note">Your organization sees which tools this AI tool calls, never what it sends or receives. After you allow, you return to ${back}.</div>`
      : "deviceName" in target
        ? `<p class="muted">It will use the managed connectors on this laptop, through CheckRail Agent.</p><p class="small muted">Resource: <code>${encodeHtml(request.resource)}</code> · Scope: <code>${encodeHtml(request.scope)}</code></p>`
        : `<p class="muted">In <b>${encodeHtml(target.organizationName)}</b>, it may:</p><ul>${request.scope
            .split(" ")
            .map((scope) => `<li><code>${encodeHtml(scope)}</code> — ${encodeHtml(SCOPE_DESCRIPTIONS[scope] ?? scope)}</li>`)
            .join("")}</ul><div class="note">After you allow, you return to ${back}. An admin can revoke this at any time.</div>`;
  return pageShell({
    title: `Allow ${details?.aiTool ?? clientName}`,
    org,
    body: `<main><div class="stack"><h1>${heading}</h1>${details ? '<p class="muted">It will use the connectors your team has, with the rules your admins set.</p>' : ""}</div>
${body}
<form method="post" action="/oauth/mcp/authorize" class="actions">${hidden}
<button class="btn btn-ghost" name="decision" value="deny" type="submit">Cancel</button>
<button class="btn btn-primary" name="decision" value="approve" type="submit">Allow ${ai}</button>
</form></main>`,
  });
}

function trustedBrowserOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  return origin === new URL(env.mcpOauthIssuer).origin || origin === env.adminOrigin;
}

async function authorizationContext(
  request: AuthorizationRequest,
  headers: Headers,
) {
  const client = await loadClient(request.clientId);
  if (!client) return { error: "invalid_client", detail: "unknown client_id" } as const;
  if (!validateRedirectUri(request.redirectUri, clientRedirectUris(client))) {
    return { error: "invalid_request", detail: "redirect_uri is not registered" } as const;
  }

  const session = await auth.api.getSession({ headers });
  if (!session) return { login: true } as const;

  const sessionScope = await resolveSessionScope(session.session.id);
  if (sessionScope.scoped && "error" in sessionScope) {
    return { error: "access_denied", detail: "this sign-in link is scoped to a single invitation" } as const;
  }
  const scopedOrganizationId = sessionScope.scoped ? sessionScope.organizationId : null;

  const checkSyncAllowed = async (organizationId: string) => {
    try {
      await assertSyncAllowed(prisma, organizationId);
      return null;
    } catch (err) {
      if (err instanceof CommercialError) return { error: "access_denied", detail: err.message } as const;
      throw err;
    }
  };

  if (request.kind === "gateway") {
    // ADR-0019: only an active Member of the org named in the resource.
    const organization = await prisma.organization.findUnique({
      where: { slug: request.orgSlug! },
      select: { id: true, name: true },
    });
    if (scopedOrganizationId && (!organization || organization.id !== scopedOrganizationId)) {
      return { error: "access_denied", detail: "this sign-in link is scoped to a single organization" } as const;
    }
    const member = organization
      ? await prisma.member.findFirst({
          where: { organizationId: organization.id, userId: session.user.id, active: true },
        })
      : null;
    if (!organization || !member) {
      return {
        error: "access_denied",
        detail: "signed-in user is not an active member of this organization",
      } as const;
    }
    if (client.organizationId && client.organizationId !== organization.id) {
      return { error: "access_denied", detail: "client is registered to another organization" } as const;
    }
    const syncRefusal = await checkSyncAllowed(organization.id);
    if (syncRefusal) return syncRefusal;
    return {
      client,
      session,
      organizationId: organization.id,
      memberId: member.id,
      scope: request.scope,
      consentTarget: { orgEndpoint: organization.name, serverId: request.serverId },
    } as const;
  }
  // Admin-registered clients only ever act in their own org (gateway, checked above).
  if (client.organizationId && request.kind === "device_loopback") {
    return { error: "access_denied", detail: "client is registered for the Org endpoint only" } as const;
  }

  if (request.kind === "control_plane") {
    const ctx = await memberContextFromHeaders(headers);
    if ("error" in ctx) {
      return { error: "access_denied", detail: `signed-in user: ${ctx.error}` } as const;
    }
    if (client.organizationId && client.organizationId !== ctx.organizationId) {
      return { error: "access_denied", detail: "client is registered to another organization" } as const;
    }
    const syncRefusal = await checkSyncAllowed(ctx.organizationId);
    if (syncRefusal) return syncRefusal;
    // ADR-0014: an agent never holds more than its human — drop author below editor.
    const scope = request.scope
      .split(" ")
      .filter((s) => s !== CHECKRAIL_AUTHOR_SCOPE || hasRole(ctx.productRoles, "editor"))
      .join(" ");
    if (!scope) {
      return { error: "invalid_scope", detail: "your role does not allow any requested scope" } as const;
    }
    const organization = await prisma.organization.findUnique({
      where: { id: ctx.organizationId },
      select: { name: true },
    });
    return {
      client,
      session,
      organizationId: ctx.organizationId,
      memberId: ctx.memberId,
      scope,
      consentTarget: { organizationName: organization?.name ?? "your organization" },
    } as const;
  }

  const device = await prisma.device.findUnique({ where: { id: request.deviceId! } });
  if (!device || device.revokedAt) {
    return { error: "access_denied", detail: "device is unknown or revoked" } as const;
  }
  if (scopedOrganizationId && device.organizationId !== scopedOrganizationId) {
    return { error: "access_denied", detail: "this sign-in link is scoped to a single organization" } as const;
  }
  const member = await prisma.member.findFirst({
    where: {
      id: device.memberId,
      organizationId: device.organizationId,
      userId: session.user.id,
      active: true,
    },
  });
  if (!member) {
    return {
      error: "access_denied",
      detail: "signed-in user does not own this active Device",
    } as const;
  }
  const syncRefusal = await checkSyncAllowed(device.organizationId);
  if (syncRefusal) return syncRefusal;
  return {
    client,
    session,
    device,
    organizationId: device.organizationId,
    memberId: member.id,
    scope: request.scope,
    consentTarget: { deviceName: device.hostname },
  } as const;
}

async function createAuthorizationCode(
  request: AuthorizationRequest,
  grantId: string,
  organizationId: string,
  memberId: string,
): Promise<string> {
  const code = randomOAuthSecret(32);
  await prisma.mcpAuthorizationCode.create({
    data: {
      codeHash: hashOAuthSecret(code),
      grantId,
      organizationId,
      memberId,
      deviceId: request.deviceId,
      clientId: request.clientId,
      clientTarget: request.clientTarget,
      resource: request.resource,
      scope: request.scope,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      codeChallengeMethod: "S256",
      expiresAt: new Date(Date.now() + AUTH_CODE_TTL_SECONDS * 1000),
    },
  });
  return code;
}

type AllowlistOutcome =
  | { allowed: true }
  | { allowed: false; blocked: boolean; entry: { id: string; label: string | null; value: string } };

/**
 * ADR-0019 §4: is this client on the org's allowlist for this Member? An unknown
 * client is queued as pending for an admin. A refusal names the entry a request
 * would be about: the blocked one, the Team-scoped one, or the pending one.
 */
async function allowlistOutcome(
  request: AuthorizationRequest,
  context: { organizationId: string; memberId: string; client: { clientId: string; clientName: string | null; organizationId: string | null; redirectUris: unknown } },
): Promise<AllowlistOutcome> {
  const identity = identityFor(context.client, {
    clientTarget: request.clientTarget,
    redirectUri: request.redirectUri,
  });
  const verdict = await agentClientVerdictFor(context.organizationId, identity, context.memberId);
  if (verdict.allowed) return verdict;
  if (verdict.reason !== "unknown" && verdict.entryId) {
    const entry = await prisma.agentClientAllowlistEntry.findUniqueOrThrow({ where: { id: verdict.entryId } });
    return { allowed: false, blocked: verdict.reason === "blocked", entry };
  }
  const host = (() => {
    try {
      return new URL(request.redirectUri).host;
    } catch {
      return "";
    }
  })();
  const entry = await recordPendingClient(
    context.organizationId,
    context.client.clientId,
    [context.client.clientName ?? context.client.clientId, host].filter(Boolean).join(" · "),
  );
  return { allowed: false, blocked: entry.status === "blocked", entry };
}

/**
 * Refuse with the Not approved page, and record the refusal: Activity's "AI tool
 * not approved" outcome happens here, before any tool call exists.
 */
async function notApproved(
  c: Context,
  request: AuthorizationRequest,
  outcome: Exclude<AllowlistOutcome, { allowed: true }>,
  context: { organizationId: string; memberId: string },
) {
  await audit({
    organizationId: context.organizationId,
    actorMemberId: context.memberId,
    action: "agent_client.refused",
    targetType: "agent_client_allowlist_entry",
    targetId: outcome.entry.id,
    metadata: { blocked: outcome.blocked, oauthClientId: request.clientId },
  });
  const org = await prisma.organization.findUnique({ where: { id: context.organizationId }, select: { name: true } });
  return c.html(notApprovedPage(request, outcome.entry.label ?? outcome.entry.value, outcome.blocked ? "blocked" : "can_request", org?.name), 403);
}

function codeRedirect(
  redirectUri: string,
  code: string,
  state?: string,
): string {
  return authorizationResponseUrl(redirectUri, env.mcpOauthIssuer, { code }, state);
}

// RFC 8414 path-inserted form, appended form, plus the root form some MCP clients probe.
for (const path of [
  "/.well-known/oauth-authorization-server/oauth/mcp",
  "/oauth/mcp/.well-known/oauth-authorization-server",
  "/.well-known/oauth-authorization-server",
]) {
  mcpOauth.get(path, (c) => c.json(buildAuthorizationServerMetadata(env.mcpOauthIssuer)));
}
mcpOauth.get("/oauth/mcp/jwks", async (c) => {
  try {
    return c.json(await getMcpJwks());
  } catch (error) {
    return c.json(
      {
        error: "server_error",
        error_description: error instanceof Error ? error.message : String(error),
      },
      503,
    );
  }
});

mcpOauth.post(
  "/oauth/mcp/register",
  rateLimit({ windowMs: 60_000, max: 20 }),
  async (c) => {
    const contentLength = Number(c.req.header("content-length") ?? 0);
    if (contentLength > 32_768) {
      return c.json({ error: "invalid_client_metadata" }, 413);
    }
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body) return c.json({ error: "invalid_client_metadata" }, 400);
    const parsed = validateClientRegistration(body, env.mcpHostedRedirectUris);
    if (!parsed.ok) {
      return c.json(
        { error: parsed.error, error_description: parsed.detail },
        400,
      );
    }
    const clientId = `mcp_${randomOAuthSecret(24)}`;
    const clientSecret =
      parsed.value.tokenEndpointAuthMethod === "none" ? null : randomOAuthSecret(32);
    const client = await prisma.mcpOAuthClient.create({
      data: {
        clientId,
        clientName: parsed.value.clientName,
        applicationType: parsed.value.applicationType,
        tokenEndpointAuthMethod: parsed.value.tokenEndpointAuthMethod,
        clientSecretHash: clientSecret ? hashOAuthSecret(clientSecret) : null,
        redirectUris: parsed.value.redirectUris,
        dynamicallyRegistered: true,
      },
    });
    return c.json(
      {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
        // RFC 7591 §3.2.1: the secret is returned once, here, and stored hashed.
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        client_name: client.clientName,
        application_type: parsed.value.applicationType,
        token_endpoint_auth_method: parsed.value.tokenEndpointAuthMethod,
        redirect_uris: parsed.value.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      201,
    );
  },
);

mcpOauth.get("/oauth/mcp/authorize", async (c) => {
  const query = await withDefaultResource(c.req.query(), c.req.raw.headers);
  if (query === "login") return c.html(loginPage(c.req.url));
  const request = parseAuthorizationRequest(query);
  if ("error" in request) return oauthError(c, request.error, request.detail);
  const context = await authorizationContext(request, c.req.raw.headers);
  if (context.error) return oauthError(c, context.error, context.detail, 403);
  if ("login" in context) return c.html(loginPage(c.req.url, c.req.query("error")));
  const outcome = await allowlistOutcome(request, context);
  if (!outcome.allowed) return notApproved(c, request, outcome, context);

  const effective = { ...request, scope: context.scope };
  const grant = await prisma.mcpClientGrant.findFirst({
    where: {
      deviceId: request.deviceId,
      clientTarget: request.clientTarget,
      oauthClientId: request.clientId,
      resource: request.resource,
      memberId: context.memberId,
      organizationId: context.organizationId,
      revokedAt: null,
      expiresAt: { gt: new Date() },
    },
  });
  // Skip consent only for non-loopback HTTPS callbacks matching the consented
  // redirect_uri verbatim whose existing grant already covers every requested scope.
  if (canSkipConsent(effective, grant)) {
    const code = await createAuthorizationCode(
      effective,
      grant!.id,
      context.organizationId,
      context.memberId,
    );
    return c.redirect(codeRedirect(request.redirectUri, code, request.state), 302);
  }

  const notice = c.req.query("checkrail_link") && c.req.query("checkrail_server")
    ? { server: c.req.query("checkrail_server")!, outcome: c.req.query("checkrail_link")! }
    : null;
  return c.html(
    consentPage(
      effective,
      context.client.clientName ?? context.client.clientId,
      context.consentTarget,
      request.kind === "gateway" ? await orgConsentDetails(request, context, notice) : undefined,
    ),
  );
});

const PENDING_AUTHORIZATION_TTL_MS = 10 * 60 * 1000;

/**
 * "Link now" from the Org endpoint consent: hold the authorize request
 * server-side, bound to this session, and start the broker link. Only `state`
 * goes to the provider; the callback comes back to /authorize/resume.
 */
mcpOauth.post("/oauth/mcp/link-now", rateLimit({ windowMs: 60_000, max: 20 }), async (c) => {
  if (!trustedBrowserOrigin(c.req.raw)) {
    return oauthError(c, "access_denied", "trusted Origin header required", 403);
  }
  const form = Object.fromEntries((await c.req.formData()).entries()) as Record<string, string>;
  const request = parseAuthorizationRequest(form);
  if ("error" in request) return oauthError(c, request.error, request.detail);
  if (request.kind !== "gateway") return oauthError(c, "invalid_request", "Link now is for the Org endpoint");
  const context = await authorizationContext(request, c.req.raw.headers);
  if (context.error) return oauthError(c, context.error, context.detail, 403);
  if ("login" in context) return c.html(loginPage(authorizeUrl(request)), 401);
  const outcome = await allowlistOutcome(request, context);
  if (!outcome.allowed) return notApproved(c, request, outcome, context);
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.html(loginPage(authorizeUrl(request)), 401);
  await prisma.pendingAuthorization.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  const pending = await prisma.pendingAuthorization.create({
    data: {
      organizationId: context.organizationId,
      memberId: context.memberId,
      userId: session.user.id,
      sessionId: session.session.id,
      params: authorizeFields(request),
      expiresAt: new Date(Date.now() + PENDING_AUTHORIZATION_TTL_MS),
    },
  });
  const server = String(form.server ?? "");
  const started = await startLink(context, server, pending.id);
  if ("error" in started) {
    await prisma.pendingAuthorization.delete({ where: { id: pending.id } });
    return c.redirect(`/oauth/mcp/authorize?${new URLSearchParams({ ...authorizeFields(request), checkrail_link: started.error, checkrail_server: server })}`, 302);
  }
  return c.redirect(started.url, 302);
});

/** Back from the provider: the same session, once, within 10 minutes, or nothing. */
mcpOauth.get("/oauth/mcp/authorize/resume", async (c) => {
  const id = c.req.query("pending") ?? "";
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  const pending = id ? await prisma.pendingAuthorization.findUnique({ where: { id } }) : null;
  if (!pending || !session || pending.sessionId !== session.session.id || pending.userId !== session.user.id || pending.expiresAt <= new Date()) {
    return oauthError(c, "invalid_request", "this sign-in is unknown, expired, or belongs to another session; start again from your AI tool", 400);
  }
  const claimed = await prisma.pendingAuthorization.deleteMany({ where: { id: pending.id } });
  if (claimed.count !== 1) return oauthError(c, "invalid_request", "this sign-in was already resumed", 400);
  const params = new URLSearchParams(pending.params as Record<string, string>);
  params.set("checkrail_link", (c.req.query("link") ?? "link_failed").slice(0, 40));
  params.set("checkrail_server", (c.req.query("server") ?? "").slice(0, 100));
  return c.redirect(`/oauth/mcp/authorize?${params}`, 302);
});

/**
 * AI tool requests: a Member asks for an AI tool. The form carries the authorize request, so
 * every check runs again here and the entry comes from the server, never the form.
 * One open request per Member and entry: asking again updates the reason.
 */
mcpOauth.post("/oauth/mcp/access-requests", rateLimit({ windowMs: 60_000, max: 10 }), async (c) => {
  if (!trustedBrowserOrigin(c.req.raw)) {
    return oauthError(c, "access_denied", "trusted Origin header required", 403);
  }
  const form = Object.fromEntries((await c.req.formData()).entries()) as Record<string, string>;
  const request = parseAuthorizationRequest(form);
  if ("error" in request) return oauthError(c, request.error, request.detail);
  const context = await authorizationContext(request, c.req.raw.headers);
  if (context.error) return oauthError(c, context.error, context.detail, 403);
  if ("login" in context) return c.html(loginPage(authorizeUrl(request)), 401);
  const outcome = await allowlistOutcome(request, context);
  if (outcome.allowed) return c.redirect(authorizeUrl(request), 302);
  if (outcome.blocked) return notApproved(c, request, outcome, context);
  const reason = typeof form.reason === "string" ? form.reason.trim().slice(0, 500) || null : null;
  const openKey = `${outcome.entry.id}:${context.memberId}`;
  const existing = await prisma.agentClientAccessRequest.findUnique({ where: { openKey } });
  const saved = await prisma.agentClientAccessRequest.upsert({
    where: { openKey },
    create: { organizationId: context.organizationId, entryId: outcome.entry.id, memberId: context.memberId, reason, openKey },
    update: { reason },
  });
  if (!existing) {
    await audit({
      organizationId: context.organizationId,
      actorMemberId: context.memberId,
      action: "agent_client.request",
      targetType: "agent_client_allowlist_entry",
      targetId: outcome.entry.id,
      // The reason is the Member's own words: only its presence is audited.
      metadata: { requestId: saved.id, hasReason: Boolean(reason) },
    });
  }
  const org = await prisma.organization.findUnique({ where: { id: context.organizationId }, select: { name: true } });
  return c.html(notApprovedPage(request, outcome.entry.label ?? outcome.entry.value, "requested", org?.name));
});

mcpOauth.post("/oauth/mcp/authorize", async (c) => {
  if (!trustedBrowserOrigin(c.req.raw)) {
    return oauthError(c, "access_denied", "trusted Origin header required", 403);
  }
  const form = Object.fromEntries(
    (await c.req.formData()).entries(),
  ) as Record<string, string>;
  const request = parseAuthorizationRequest(form);
  if ("error" in request) return oauthError(c, request.error, request.detail);
  if (form.decision !== "approve") {
    // Only redirect to a callback the client registered (RFC 6749 §4.1.2.1).
    const client = await loadClient(request.clientId);
    if (!client || !validateRedirectUri(request.redirectUri, clientRedirectUris(client))) {
      return oauthError(c, "invalid_request", "redirect_uri is not registered");
    }
    return c.redirect(
      authorizationResponseUrl(request.redirectUri, env.mcpOauthIssuer, { error: "access_denied" }, request.state),
      302,
    );
  }
  const context = await authorizationContext(request, c.req.raw.headers);
  if (context.error) return oauthError(c, context.error, context.detail, 403);
  if ("login" in context) return c.html(loginPage(authorizeUrl(request)), 401);
  const outcome = await allowlistOutcome(request, context);
  if (!outcome.allowed) return notApproved(c, request, outcome, context);

  const effective = { ...request, scope: context.scope };
  const expiresAt = new Date(Date.now() + GRANT_TTL_MS);
  const fields = {
    memberId: context.memberId,
    organizationId: context.organizationId,
    scope: effective.scope,
    redirectUri: request.redirectUri,
    expiresAt,
    revokedAt: null,
  };
  const create = {
    ...fields,
    kind: request.kind,
    deviceId: request.deviceId,
    oauthClientId: request.clientId,
    // A laptop client on the Org endpoint keeps the Client Target it was identified as, so
    // agent_client policy rules (ADR-0021) bind it as they would through the CheckRail Agent.
    clientTarget:
      request.clientTarget ??
      (request.kind === "gateway"
        ? identityFor(context.client, { clientTarget: null, redirectUri: request.redirectUri }).clientTarget
        : null),
    resource: request.resource,
  };
  const grant =
    request.kind === "device_loopback"
      ? await prisma.mcpClientGrant.upsert({
          where: {
            deviceId_clientTarget_oauthClientId_resource: {
              deviceId: request.deviceId!,
              clientTarget: request.clientTarget!,
              oauthClientId: request.clientId,
              resource: request.resource,
            },
          },
          update: fields,
          create,
        })
      : await prisma.mcpClientGrant.upsert({
          where: {
            memberId_oauthClientId_resource: {
              memberId: context.memberId,
              oauthClientId: request.clientId,
              resource: request.resource,
            },
          },
          update: fields,
          create,
        });
  await prisma.mcpRefreshToken.updateMany({
    where: { grantId: grant.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  await audit({
    organizationId: context.organizationId,
    actorMemberId: context.memberId,
    actorUserId: context.session.user.id,
    action: "mcp_client_grant.consent",
    targetType: "mcp_client_grant",
    targetId: grant.id,
    metadata: {
      kind: request.kind,
      clientId: request.clientId,
      clientTarget: request.clientTarget,
      deviceId: request.deviceId,
      resource: request.resource,
      scope: effective.scope,
    },
  });
  const code = await createAuthorizationCode(
    effective,
    grant.id,
    context.organizationId,
    context.memberId,
  );
  return c.redirect(codeRedirect(request.redirectUri, code, request.state), 302);
});

async function parseTokenBody(c: Context): Promise<Record<string, string> | null> {
  const contentType = c.req.header("content-type") ?? "";
  let rawBody: Record<string, unknown> | null = null;
  if (contentType.includes("json")) {
    const parsed = await c.req.json<unknown>().catch(() => null);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      rawBody = parsed as Record<string, unknown>;
    }
  } else {
    const fd = await c.req.formData().catch(() => null);
    if (fd) rawBody = Object.fromEntries(fd.entries());
  }
  if (!rawBody) return null;
  const body: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawBody)) {
    if (typeof v !== "string") return null;
    body[k] = v;
  }
  return body;
}

/**
 * A billing block or suspension is temporary: the token endpoint refuses while it lasts but keeps
 * the grant and its refresh family, so access returns once the org is unblocked without re-consent.
 */
async function commerciallyBlocked(organizationId: string): Promise<boolean> {
  try {
    await assertSyncAllowed(prisma, organizationId);
    return false;
  } catch (err) {
    if (err instanceof CommercialError) return true;
    throw err;
  }
}

async function activeGrant(grantId: string) {
  const grant = await prisma.mcpClientGrant.findUnique({
    where: { id: grantId },
    include: {
      member: true,
      device: true,
      oauthClient: { select: { clientId: true, organizationId: true, redirectUris: true, clientName: true } },
    },
  });
  if (
    !grant ||
    grant.revokedAt ||
    grant.expiresAt <= new Date() ||
    !grant.member.active ||
    grant.device?.revokedAt
  ) {
    return null;
  }
  // ADR-0019 §4: a client removed from the allowlist loses the grant at its next refresh.
  const identity = identityFor(grant.oauthClient, { clientTarget: grant.clientTarget, redirectUri: grant.redirectUri });
  if (!(await isAgentClientAllowed(grant.organizationId, identity, grant.memberId))) {
    await revokeDisallowedGrants(grant.organizationId);
    return null;
  }
  // Agent Client grants are not device-bound; member.active + revokedAt is the kill switch.
  if (grant.kind === "control_plane" || grant.kind === "gateway") return grant;
  if (!grant.deviceId) return null;
  const activeDeviceChains = await prisma.deviceToken.count({
    where: {
      deviceId: grant.deviceId,
      revokedAt: null,
      expiresAt: { gt: new Date() },
    },
  });
  return activeDeviceChains > 0 ? grant : null;
}

type ActiveGrant = NonNullable<Awaited<ReturnType<typeof activeGrant>>>;

/**
 * Scope for an issued token: the grant's scope, narrowed to what this code or
 * refresh family was issued for, and (control plane) re-capped to the member's
 * live role so a demoted editor never gets checkrail:author back. Empty = deny.
 */
async function tokenScope(grant: ActiveGrant, issuedScope: string | null): Promise<string> {
  let scopes = grant.scope.split(" ");
  if (issuedScope) scopes = scopes.filter((s) => issuedScope.split(" ").includes(s));
  if (grant.kind === "control_plane") {
    const roles = await loadProductRoles(grant.member);
    scopes = scopes.filter((s) => s !== CHECKRAIL_AUTHOR_SCOPE || hasRole(roles, "editor"));
  }
  return scopes.join(" ");
}

/** Normalise the token-request resource the same way authorize did (e.g. trailing slash). */
function canonicalResource(value: string): string {
  return resolveMcpResource(value, env.betterAuthUrl, env.gatewayUrl)?.resource ?? value;
}

async function accessTtlSeconds(grant: ActiveGrant): Promise<number> {
  // Offline grace governs device loopback tokens only; control-plane and gateway
  // grants are re-checked on every request, so the org's grace setting does not apply.
  if (grant.kind === "control_plane" || grant.kind === "gateway") return ACCESS_TOKEN_TTL_SECONDS;
  const settings = await prisma.organizationSettings.findUnique({
    where: { organizationId: grant.organizationId },
    select: { mcpOfflineGraceHours: true },
  });
  const hours = settings?.mcpOfflineGraceHours ?? 24;
  return Math.min(ACCESS_TOKEN_TTL_SECONDS, hours * 3600);
}

async function accessTokenForGrant(grant: ActiveGrant, scope: string) {
  return issueMcpAccessToken(
    {
      issuer: env.mcpOauthIssuer,
      privateKey: await getMcpSigningKey(),
      kid: env.mcpOauthKid,
      ttlSeconds: await accessTtlSeconds(grant),
    },
    {
      subject: grant.memberId,
      organizationId: grant.organizationId,
      deviceId: grant.deviceId,
      clientTarget: (grant.kind === "device_loopback" ? grant.clientTarget : null) as Parameters<
        typeof issueMcpAccessToken
      >[1]["clientTarget"],
      // did/tgt bind loopback tokens only; a gateway grant's Client Target stays server-side.
      clientId: grant.oauthClientId,
      grantId: grant.id,
      resource: grant.resource,
      scope,
    },
  );
}

mcpOauth.post(
  "/oauth/mcp/token",
  rateLimit({ windowMs: 60_000, max: 40 }),
  async (c) => {
    const body = await parseTokenBody(c);
    if (!body) return c.json({ error: "invalid_request" }, 400);
    const credentials = parseClientCredentials(c.req.header("authorization"), body);
    if ("error" in credentials) return c.json({ error: credentials.error }, credentials.error === "invalid_client" ? 401 : 400);
    if (!credentials.clientId) return c.json({ error: "invalid_request" }, 400);
    const client = await prisma.mcpOAuthClient.findUnique({ where: { clientId: credentials.clientId } });
    if (!client || !authenticateClient(client, credentials)) {
      c.header("WWW-Authenticate", 'Basic realm="oauth/mcp"');
      return c.json({ error: "invalid_client" }, 401);
    }
    const clientId = client.clientId;
    // RFC 8707 `resource` is optional here: omitted means the one bound at authorize.
    const requestedResource = body.resource ? canonicalResource(body.resource) : null;

    if (body.grant_type === "authorization_code") {
      if (!body.code || !body.code_verifier || !body.redirect_uri) {
        return c.json({ error: "invalid_request" }, 400);
      }
      const code = await consumeAuthorizationCode(
        {
          findCode: (codeHash) =>
            prisma.mcpAuthorizationCode.findUnique({ where: { codeHash } }),
          markCodeUsed: async (id, now) =>
            (
              await prisma.mcpAuthorizationCode.updateMany({
                where: { id, usedAt: null, expiresAt: { gt: now } },
                data: { usedAt: now },
              })
            ).count === 1,
        },
        {
          code: body.code,
          verifier: body.code_verifier,
          redirectUri: body.redirect_uri,
          clientId,
          resource: requestedResource,
        },
      );
      if (!code) return c.json({ error: "invalid_grant" }, 400);
      const grant = await activeGrant(code.grantId);
      if (!grant) return c.json({ error: "invalid_grant" }, 400);
      if (await commerciallyBlocked(grant.organizationId)) return c.json({ error: "access_denied" }, 403);
      const ttl = await accessTtlSeconds(grant);
      if (ttl <= 0) return c.json({ error: "access_denied" }, 403);
      const scope = await tokenScope(grant, code.scope);
      if (!scope) return c.json({ error: "invalid_scope" }, 400);

      const refreshToken = randomOAuthSecret();
      const familyId = randomOAuthSecret(24);
      await prisma.mcpRefreshToken.create({
        data: {
          grantId: grant.id,
          familyId,
          tokenHash: hashOAuthSecret(refreshToken),
          scope,
          expiresAt: new Date(
            Math.min(grant.expiresAt.getTime(), Date.now() + GRANT_TTL_MS),
          ),
        },
      });
      return c.json({
        access_token: await accessTokenForGrant(grant, scope),
        refresh_token: refreshToken,
        token_type: "Bearer",
        expires_in: ttl,
        scope,
      });
    }

    if (body.grant_type === "refresh_token") {
      if (!body.refresh_token) {
        return c.json({ error: "invalid_request" }, 400);
      }
      const current = await prisma.mcpRefreshToken.findUnique({
        where: { tokenHash: hashOAuthSecret(body.refresh_token) },
      });
      if (!current) return c.json({ error: "invalid_grant" }, 400);
      const grant = await activeGrant(current.grantId);
      if (
        !grant ||
        grant.oauthClientId !== clientId ||
        (requestedResource !== null && grant.resource !== requestedResource)
      ) {
        await prisma.mcpRefreshToken.updateMany({
          where: { familyId: current.familyId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        return c.json({ error: "invalid_grant" }, 400);
      }
      if (await commerciallyBlocked(grant.organizationId)) return c.json({ error: "access_denied" }, 403);
      const ttl = await accessTtlSeconds(grant);
      if (ttl <= 0) return c.json({ error: "access_denied" }, 403);
      const scope = await tokenScope(grant, current.scope);
      if (!scope) return c.json({ error: "invalid_scope" }, 400);

      const rotated = await rotateRefreshToken(
        {
          findRefreshToken: (tokenHash) =>
            prisma.mcpRefreshToken.findUnique({ where: { tokenHash } }),
          markRefreshTokenUsed: async (id, now) =>
            (
              await prisma.mcpRefreshToken.updateMany({
                where: { id, usedAt: null, revokedAt: null },
                data: { usedAt: now },
              })
            ).count === 1,
          createRefreshToken: (next) =>
            prisma.mcpRefreshToken.create({
              data: { ...next, grantId: grant.id, scope: current.scope },
            }),
          revokeRefreshFamily: async (familyId, now) => {
            await prisma.mcpRefreshToken.updateMany({
              where: { familyId, revokedAt: null },
              data: { revokedAt: now },
            });
          },
        },
        body.refresh_token,
      );
      if (!rotated) return c.json({ error: "invalid_grant" }, 400);
      return c.json({
        access_token: await accessTokenForGrant(grant, scope),
        refresh_token: rotated.refreshToken,
        token_type: "Bearer",
        expires_in: ttl,
        scope,
      });
    }

    return c.json({ error: "unsupported_grant_type" }, 400);
  },
);

mcpOauth.post("/oauth/mcp/revoke", rateLimit({ windowMs: 60_000, max: 40 }), async (c) => {
  const body = await parseTokenBody(c);
  if (!body) return c.json({ error: "invalid_request" }, 400);
  if (body.token) {
    const row = await prisma.mcpRefreshToken.findUnique({
      where: { tokenHash: hashOAuthSecret(body.token) },
    });
    if (row) {
      await prisma.mcpRefreshToken.updateMany({
        where: { familyId: row.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
  }
  return c.body(null, 200);
});
