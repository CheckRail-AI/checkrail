# Remote MCP server and the agent write boundary

Admins and security reviewers want to operate the control plane from their own AI tools (Cursor, Claude, ChatGPT, Gemini CLI). We expose a **Semantik MCP Server** for that. Two things need deciding: how it authenticates, and what it is allowed to do.

## Auth: extend the existing MCP OAuth AS

The server is hosted in `apps/api` at `/v1/mcp` (streamable HTTP, targeting MCP spec `2026-07-28`). Authentication reuses the MCP OAuth AS built for [ADR-0011](./0011-loopback-mcp-oauth-broker.md) rather than a new credential type:

- Generalize resource-indicator validation: today `parseLoopbackResource` accepts only `http://127.0.0.1:{port}/mcp/...`. It must also accept the API's own `/v1/mcp` resource URL, and reject everything else.
- Introduce real scopes. Today there is exactly one scope, `"mcp"`, which cannot express read-vs-write. The remote server needs `semantik:read` and `semantik:author` at minimum, consented separately.
- Tokens are **user-scoped**, so a member's existing role (admin / security / editor) is the ceiling on what their agent can see or do. An agent never has more authority than the human who authorized it.
- Reuses DCR, PKCE S256, ES256 JWTs, JWKS, refresh rotation with reuse detection, and the existing `/v1/mcp-client-grants` revocation surface.

**Considered:** org API keys via the Better Auth `apiKey` plugin (rejected — not installed, a new long-lived-credential surface to secure, and claude.ai/ChatGPT connectors effectively require OAuth+DCR). Hosting in `apps/gateway` where the MCP SDK already lives (rejected — the gateway is the employee data path, authenticated by device JWT; putting admin authority there mixes two trust domains). A stdio `npx` CLI (rejected — no remote connector support, another artifact to sign and ship). *Revised 2026-10-26 by [ADR-0023](./0023-semantik-admin-tools-on-the-org-endpoint.md): the gateway's Org endpoint also lists these tools and forwards calls to `/v1/mcp`. The tools still run in the API, and the write boundary below is unchanged. Revised 2026-11-17 by [ADR-0025](./0025-member-api-keys-for-the-org-endpoint.md): Members may use an API key, which an admin turns on, to reach these tools through the Org endpoint. The write boundary still applies.*

## Write boundary: read broadly, write only up to draft

An agent that can draft, approve, publish **and** assign a bundle can push arbitrary executable MCP config to every employee laptop in one turn, with the human reduced to a rubber stamp. That deletes the reason the security review queue exists.

**Allowed via MCP:**

- Read anything the member's role already permits — bundles, versions, manifests, SkillPacks, trees, diffs, inventory, drift, usage analytics, the review queue and its risk reports.
- Create a **draft** bundle version; update a draft manifest; create a SkillPack version from an AI-authored tree; submit for review.

**Human-UI-only, never exposed as an MCP tool:**

- `approve` / `reject` a review request, `publish` a version, create or change a **SyncAssignment**, archive or unarchive, and all member / SSO / SCIM / billing / operator administration.

**Reviewer handoff:** MCP tools may return a **plain deep link** (`{ADMIN_URL}/review/{id}?from=mcp`) with no token in it. Approval requires the reviewer's authenticated session and a deliberate click in the admin UI. Tokenized one-click approval links are rejected: the URL would be a config-push capability sitting in a chat transcript, and chat-client link prefetching could approve unattended.

**Accountability:** every MCP-originated mutation writes an `AuditLog` row whose actor distinguishes an agent from a human, and records the OAuth client id (`azp`) plus the grant id. "An agent did it, on behalf of this member, from this client" must be answerable from the audit log alone.

**Consequences:** this deliberately departs from strict agent-native parity (any action a user can take, an agent can also take). The parity we hold instead: *anything an agent can produce, a human can inspect and must approve.* Revisit only with an explicit org opt-in setting, audited and off by default — not by quietly widening scopes.

## Addendum: onboarding through the Semantik MCP Server

The Semantik MCP Server is every org's first MCP server, and onboarding runs through it: connect your AI tool, import your existing setup, review it, share it. Three decisions make that loop work without widening the write boundary above.

**Solo-reviewer exception.** Four-eyes review (a submitter never decides their own request) cannot work when the org has one person who can review, and most trials start that way. While an org has **exactly one** active member holding `security` or `admin`, that member may decide their own submission, but only with a note, in the browser, and the audit row records `selfApproved: true`. The exception switches itself off the moment a second reviewer exists. Agents still cannot approve anything: this relaxes who the human reviewer may be, not who reviews.

**Unpublished SkillPacks are reviewed with the bundle.** A draft BundleVersion may reference SkillPack versions that are not published yet. Submitting the bundle pulls every draft or rejected referenced version into its review as child ReviewRequests, the same grouping [ADR-0016](./0016-skill-pack-dependencies.md) uses for SkillPack dependencies, and one decision covers the group. The "published SkillPacks only" rule moves from draft time to **publish time**: publishing the bundle publishes the approved SkillPacks it references and fails on anything else. Devices therefore still only ever receive published SkillPacks, and the dependency-closure rule of ADR-0016 is unchanged.

**The first MCP server is seeded, never pushed.** Org creation seeds a "Semantik Admins" team with the founding admin, the first-party `authoring-semantik-bundles` SkillPack, and a bundle holding the Semantik MCP Server (`proxy: false`: the admin plane never rides the employee gateway). The version is approved but **unpublished**, and the audit actor is `system`. Publishing and assigning it is the admin's own first action, so no config reaches a laptop without a human choosing it.

**Agent confirmation.** `create_bundle_draft` and `submit_for_review` ask the user first: MRTR `input_required` on `2026-07-28` clients, and a five-minute HMAC `confirmToken` bound to grant, tool and payload on 2025-era clients. SkillPack drafts and edits to a draft don't ask. Nobody else sees them until they are submitted, and asking per skill would turn an import into dozens of prompts. Confirmation is consent UX; the security boundary remains the draft-only write surface.

**Considered:** a per-org "allow self-approval" setting (rejected: it would stay on after the team grows, which quietly removes four-eyes review). Two-phase import, where skills are reviewed and published before the bundle can reference them (rejected: two reviews and two publishes for one import, and onboarding stalls on step 3). Auto-publishing the seeded bundle (rejected: it would be the only path where config reaches laptops without a human publishing it).

## Amendment (2026-10-21): connectors and tool policy are approved by their author

The redesigned console adds a connector (a remote MCP server, [ADR-0022](./0022-mcp-servers-outside-the-manifest.md)) in one sitting: sign-in setup, test, policy, access, enable. Four-eyes review would stop that flow at its last step in every org with more than one reviewer.

**Decision, for now.** A human Member who holds the permission to decide may approve what they created themselves:

- **Connectors.** A Member with `security` or `admin` may enable a remote connector they created. The click is deliberate, in the browser. It writes a ReviewRequest decided at once, and the audit row records `selfApproved: true` and `inline: true`. Members without that role submit for review as before.
- **Tool policy rules** ([ADR-0021](./0021-mcp-tool-policy.md)) take effect when a `security` or `admin` Member saves them. That covers presets too, which write ordinary rules. No second approval, and every change is audited. This confirms ADR-0021: policy never went through the review queue.

**Unchanged.** Bundles and SkillPacks keep four-eyes review, with the solo-reviewer exception above. Agent Clients still approve nothing. A connector an Agent Client drafts through the Semantik MCP Server always goes to the review queue, even when its Member holds `security`. The human-UI-only list grows to include enabling or disabling a connector, changing its access grants, and creating or changing a tool policy rule. No MCP tool may do any of these.

**Why connectors differ from Bundles.** A remote connector puts no executable config on a laptop. Only the gateway reaches it, tool policy narrows it, and disabling it takes effect at once. The provider-side OAuth app restrictions in [ADR-0020](./0020-upstream-credential-broker.md) are a second boundary. A Bundle can put stdio commands on every laptop, so it keeps a second reviewer.

**Revisit** when a customer asks for four-eyes review on connectors, or when connectors can carry anything that runs on a Device. The upgrade is a per-org "require a second reviewer for connectors" setting, off by default. It only tightens. Unlike the self-approval setting rejected above, it cannot quietly stay loose as the team grows.

**Considered:** four-eyes review for connectors (rejected for now: it breaks the one-sitting setup and buys little over policy plus provider-side restrictions). Self-approval only for connectors without sign-in (rejected: the connectors customers add first, GitHub, Atlassian and Slack, all use OAuth, so the exception would almost never apply).
