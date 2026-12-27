# CheckRail Platform

Open-source governance for every AI tool call an organization's Members make. **Agent Identity** is the core product: the **Org endpoint**, the **Agent Client** allowlist, the credential broker (**Linked accounts**) and **Tool policy** decide who is asking, through which AI tool, what it may do, and whose credential it uses, with no install. The **CheckRail Agent** is the upgrade for laptops: it distributes approved MCP servers and SkillPacks to **Devices**, inventories what is installed, and routes laptop calls through the same checks.

## Language

**Organization**:
A tenant (the business). All cloud data is scoped by organization.
_Avoid_: Account (ambiguous with user login), Company (informal)

**Platform Operator**:
Vendor staff who provision **Organizations**, assign deployment mode and commercial terms, and suspend tenants. Gated by IdP group (production) or seed flag (dev). Uses `/operator/*` in the Admin app — invisible to org admins.
_Avoid_: Super admin (ambiguous with org owner), Root user

**OrganizationCommercial**:
Commercial envelope on an **Organization**: lifecycle status (`trial`, `active`, `grace`, `suspended`, `churned`), deployment mode (`cloud`, `self_hosted`), plan tier, seat limit, Stripe IDs. One row per org. Plan tiers are seat bands with one flat price each: `free` up to 5, `starter` 25, `team` 75, `business` 200, `enterprise` by contract; `trial` is 30 days at 200 and lapses to `free`.
_Avoid_: Subscription (Stripe object — use for payment provider detail only), Account (billing)

**User**:
A human identity in Better Auth (global login). May belong to zero or more Organizations.
_Avoid_: Account, Employee (ok in UX copy only)

**Member**:
The link between a **User** and an **Organization**. Only **Members** may register **Devices** and receive bundle sync. Provisioned via **SSO JIT or invitation**. (SCIM is not implemented.)
_Avoid_: User (when you mean org membership), Employee record

**Invitation**:
A pending offer for a specific email to become a **Member** of an **Organization**. Created by an org admin (bulk CSV or API); becomes a **Member** when the invitee signs up or signs in and accepts the invite link. Email delivery is optional: with SMTP configured the invitee gets an email; without it, admins copy the link. An account is created only from an invitation (or as the first account on an empty install, or self-serve sign-up), and never outside the IdP on an SSO domain, where the invitee accepts through the IdP. CheckRail has no passwords: people sign in with an emailed link, Google, or SSO. Lasts 7 days; admins can resend or revoke.
_Avoid_: Invite (verb ok in UI), User (invitation is not yet membership)

**Team**:
A subgroup within an **Organization** (e.g. engineering). **SyncAssignments** target Teams, not raw User lists.
_Avoid_: Group (ambiguous with IdP group — say **IdP group** when meaning Okta/Entra)

**Device**:
A single installed desktop agent on an **employee laptop**, bound to a **Member**. The agent manages AI tool configuration on that machine.
_Avoid_: Endpoint (infra jargon in admin UI only), Machine

**CheckRail Agent**:
The employee-facing desktop app that enrolls a **Device** and applies **Managed configuration**. Product name shown in the menu bar/tray, and the built app's name. The signed-in window title includes the **Organization** name (e.g. `Acme Corp — CheckRail Agent`). Internal filesystem paths remain under `~/.checkrail/`.
_Avoid_: Workstation Agent (former name), MCP Agent (too narrow for employees), Agent alone

**Managed configuration**:
The org-controlled MCP, SkillPack, and related AI settings the agent applies on a **Device**. There is no alternate employee-owned profile on the same machine.
_Avoid_: Work profile, Personal profile, Corporate mode

**Agent Client**:
A third-party AI client (Cursor, Claude, ChatGPT, Gemini CLI) acting **on behalf of a Member** through MCP OAuth. It does so against the **CheckRail MCP Server** (admin plane), the **Org endpoint** (employee plane, no Device), or a Device's loopback resource server. Its identity is the OAuth client (`azp`) plus the grant. Distinct from **CheckRail Agent** (our desktop app) and from **Client Target** (a client whose config we manage on a Device). On the CheckRail MCP Server its authority is capped by its Member's role and by the write boundary in [ADR-0014](./docs/adr/0014-remote-mcp-server-and-agent-write-boundary.md): read broadly, write only up to draft and submit-for-review. Each Organization keeps an allowlist of the Agent Clients that may act for its Members ([ADR-0019](./docs/adr/0019-org-endpoint-for-hosted-agent-clients.md)). The admin console and member pages call Agent Clients, hosted and local, **AI tools**; code, APIs and ADRs keep *Agent Client*.
_Avoid_: Agent (ambiguous with CheckRail Agent), AI client (ambiguous with Client Target, in UI copy too), Bot

**CheckRail MCP Server**:
The first-party MCP server on the control plane (`apps/api`, `/v1/mcp`) that exposes the **Catalog**, inventory, usage, and review queue as MCP tools, resources, and prompts to an **Agent Client**. Admin/security plane only — unrelated to the employee MCP proxy path (**Proxy mode**) and to the device loopback resource server.
_Avoid_: MCP gateway (that is the employee proxy in `apps/gateway`), Our MCP, API MCP

**Member API key**:
A secret (`smk_…`) a **Member** creates to reach the **Org endpoint** from an AI tool that cannot do MCP OAuth. It acts as that Member, is checked on every request like an OAuth grant, and is off until an admin turns keys on ([ADR-0025](./docs/adr/0025-member-api-keys-for-the-org-endpoint.md)). It is not an **Agent Client**: it has no verified client identity.
_Avoid_: Personal access token, PAT, token (ambiguous with OAuth access tokens)

**Org endpoint**:
The per-Organization MCP endpoint on the gateway (`{GATEWAY_URL}/org/{orgSlug}/mcp`) that serves a Member's assigned remote MCP servers to **Agent Clients** with no **Device**, mainly hosted tools such as claude.ai and ChatGPT. Tools are named `{serverId}__{toolName}`. An admin adds it once per vendor; Bundles and Teams decide what each Member sees ([ADR-0019](./docs/adr/0019-org-endpoint-for-hosted-agent-clients.md)). Employee plane only; it exposes no admin tools. The UI calls it "your CheckRail connector URL": the hosted vendor's own word, used to explain where to paste it.
_Avoid_: CheckRail MCP Server (admin plane), Connector (for the Org endpoint itself: it serves connectors, it is not one), Hosted mode

**Connector**:
UI label for an Organization's remote MCP server (`McpServer`, [ADR-0022](./docs/adr/0022-mcp-servers-outside-the-manifest.md)): what the admin console and member pages call GitHub, Jira or Slack as CheckRail serves them. In code, APIs and ADRs the domain term stays **MCP server** (`connectorRef` in a Manifest is the one exception). A Connector's lifecycle shows as *Needs sign-in setup* → *In review* → *Enabled*.
_Avoid_: Connector for the **Org endpoint**, for Client Target config, or for an **Adapter**; Integration, App

**Linked account**:
A Member's OAuth authorization to a third-party MCP server (e.g. their GitHub account). The credential broker on the gateway holds it, encrypted server-side, and injects it at egress. Revoked when the Member is deactivated ([ADR-0020](./docs/adr/0020-upstream-credential-broker.md)). Admins see its status, never its value.
_Avoid_: Connection, Integration, Secret (secrets are static values in the device keychain, [ADR-0003](./docs/adr/0003-secrets-in-device-keychain-only.md))

**Tool policy**:
Organization rules that allow or deny MCP tools per server, by Team or Agent Client, enforced wherever CheckRail proxies MCP traffic. A denied tool is removed from `tools/list` and its calls are refused ([ADR-0021](./docs/adr/0021-mcp-tool-policy.md)). Deterministic only; it never inspects arguments.
_Avoid_: Policy engine, Guardrails, Firewall

**AI Assist**:
In-app, server-side AI features: SkillPack risk signals with review triage, and catalog search rerank. TypeSafe Jev typed judgments on the operator's key, no generative model. An org that wants an AI to draft or critique its setup uses its own **Agent Client** on the **CheckRail MCP Server**. Every AI Assist feature degrades to the equivalent manual flow when AI is disabled, over budget, or erroring — nothing on the **Device** path depends on it.
_Avoid_: Copilot (collides with the `copilot-cli` **Client Target** and GitHub Copilot), AI agent, Assistant

**AI-authored**:
Provenance on a **SkillPackVersion** (`source = ai_authored`) or a draft **BundleVersion** indicating the content was produced by an **Agent Client**, recording provider, model, prompt version, and what the generation was grounded on. Visible to the reviewer; carries no privilege — AI-authored artifacts pass through the same **Security review queue**.
_Avoid_: Generated (too generic), Synthetic

**Tool catalog**:
The set of tool names, descriptions, and input schemas an MCP server advertises, as observed at the proxy. Captured per **Organization** and MCP server id so that a change under a published, already-reviewed reference raises an alert ([ADR-0015](./docs/adr/0015-tool-catalog-capture.md)). Server-supplied capability metadata only — never prompts, arguments, or responses.

**Tool change**:
The net difference in one tool of a **Tool catalog** since it was last reviewed: added, edited, removed, or returned unchanged. Risky ones on a tool someone may call *need a decision* on the connector's **Changes** tab: keep it, or deny it for everyone. The rest are listed for information.
_Avoid_: Tool list (ambiguous with a single `tools/list` response), Tool inventory (collides with device **Drift**/inventory)

**Bundle**:
An assignment package in the neutral manifest format: MCP server definitions plus **references** to published SkillPack versions. Does not embed skill file trees. Subject to security review before publish.
_Avoid_: Package, Policy pack

**SkillPack**:
A named, org-owned skill product (e.g. `pr-review`) that versions independently as multi-file directory trees.
_Avoid_: Skill (too vague), Skill bundle (conflicts with Bundle)

**SkillPackVersion**:
An immutable snapshot of a SkillPack: archived folder tree in blob storage, content hash, and review status. Published versions are referenced by Bundles.
_Avoid_: Skill release, Skill file

**Skills over MCP**:
Serving a **Member**'s assigned, published **SkillPackVersions** from the **Org endpoint** through MCP's Skills extension (`io.modelcontextprotocol/skills`), with nothing installed on a **Device**. An admin turns it on per **Organization**; it is off by default ([ADR-0032](./docs/adr/0032-skills-over-mcp-on-the-org-endpoint.md)). The UI calls it "Serve SkillPacks to connected AI tools".
_Avoid_: Skill sync (that is Device delivery), Remote skills

**SkillPackSource**:
How a SkillPackVersion was ingested: `upload` (zip/folder), `git` (URL + ref), or `skills_registry` (coordinates resolvable via the `npx skills` ecosystem).
_Avoid_: Import type

**Skill name**:
The identity a harness resolves a skill by: `SKILL.md` frontmatter `name`, else the source folder name. Stored per SkillPackVersion as `skillName`; should equal the SkillPack slug because devices install under the slug directory.
_Avoid_: Skill id, Command name

**SkillPack dependency**:
A skill name a SkillPackVersion invokes (e.g. `grill-me` calls `grilling`). Detected from `SKILL.md` prose at ingest, stored per version, editable while draft. A Bundle is valid only when every dependency of every referenced version is provided by another `skillPackRef` in the same manifest ([ADR-0016](./docs/adr/0016-skill-pack-dependencies.md)).
_Avoid_: Required skill, Sub-skill

**Dependency review**:
A child ReviewRequest created when a SkillPackVersion is submitted for security review, one per draft dependency version in its closure. Shown inside the parent's review and decided with it (one approve/reject covers the group); never decided alone.
_Avoid_: Sub-review, Linked review

**Manifest**:
The neutral `checkrail/v1` YAML/JSON schema representing Bundle contents before Client Target-specific rendering.
_Avoid_: Config file (too generic)

**Client Target**:
A supported AI client whose user-global MCP and SkillPack configuration can be managed on a Device. Exact IDs are `cursor`, `claude-code`, `gemini-cli`, `antigravity`, `vscode`, `copilot-cli`, `codex`, and `opencode`. `gemini-cli` is deprecated: Google ended consumer Gemini CLI on 2026-06-18 and replaced it with Antigravity. It stays valid for orgs on Gemini Code Assist Standard/Enterprise; new Bundles should use `antigravity`.
_Avoid_: Platform (ambiguous), Client (ambiguous with OAuth or API clients)

**Adapter**:
Pure function translating between Manifest fragments and a Client Target's native format.

| Client Target | Package | Managed MCP path (macOS) | Skills root |
| ------------- | ------- | ------------------------ | ----------- |
| `cursor` | `@checkrail-ai/adapters-cursor` | `~/.cursor/mcp.json` | `~/.cursor/skills/` |
| `claude-code` | `@checkrail-ai/adapters-claude-code` | `~/.claude.json` | `~/.claude/skills/` |
| `gemini-cli` (deprecated) | `@checkrail-ai/adapters-gemini-cli` | `~/.gemini/settings.json` | `~/.gemini/skills/` |
| `antigravity` | `@checkrail-ai/adapters-antigravity` | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/skills/` |
| `vscode` | `@checkrail-ai/adapters-vscode` | `~/Library/Application Support/Code/User/mcp.json` | `~/.copilot/skills/` |
| `copilot-cli` | `@checkrail-ai/adapters-copilot-cli` | `~/.copilot/mcp-config.json` | `~/.copilot/skills/` |
| `codex` | `@checkrail-ai/adapters-codex` | `~/.codex/config.toml` | `~/.agents/skills/` |
| `opencode` | `@checkrail-ai/adapters-opencode` | `~/.config/opencode/opencode.json` (`mcp.servers`) | `~/.config/opencode/skills/` |

_Avoid_: Plugin, Connector (a Connector is a remote MCP server, not Client Target config)

**Catalog**:
The Organization's set of approved Bundles and MCP server templates available for assignment.
_Avoid_: Registry (reserved for public package registries)

**Drift**:
When a **Device**'s observed configuration differs from what the Organization expects (e.g. employee-added local MCP not in catalog, outdated bundle).
_Avoid_: Non-compliance (too legalistic for eng)

**InvocationEvent**:
Metadata-only record of a single MCP tool call observed through the org proxy (no prompts, args, or response bodies). The UI shows them on **Activity**.
_Avoid_: Log, Audit log (those imply broader payloads)

**Activity**:
The admin console's log of AI tool calls, formerly *Usage*. Each row is Member · AI tool · Connector · tool · outcome. Outcomes: *allowed*, *denied by policy*, *account not linked*, *AI tool not approved*. The first three are **InvocationEvents**. *AI tool not approved* happens at sign-in with no tool call, so those rows come from allowlist refusals and access requests and carry no Connector or tool; they are not InvocationEvents ([ADR-0015](./docs/adr/0015-tool-catalog-capture.md) scope unchanged).
_Avoid_: Usage (former page name), Analytics, Audit log

**Proxy mode**:
Organization setting determining how a **Device**'s MCP traffic is routed: `cloud_gateway` (default) or `local_proxy`. The **Org endpoint** has no Device and always runs in the cloud gateway.
_Avoid_: Telemetry mode

**Audience**:
Who a **Bundle** is for: all **Members**, or chosen **Teams**. Picked while the Bundle is put together, so the reviewer sees it. It is a plan until the Bundle goes live; from then on its **SyncAssignments** say who has it ([ADR-0033](./docs/adr/0033-one-flow-for-bundles.md)).
_Avoid_: Target (a **Client Target** is an app)

**Go live**:
An admin's one action that publishes an approved **BundleVersion** and gives it to its **Audience**, replacing whatever version of that Bundle they had. Also how a Bundle goes back to an older version or changes who has it. The opposite is **take offline**.
_Avoid_: Publish, Assign (its two halves; on their own they leave a Bundle nobody gets)

**Security review queue**:
Workflow requiring a Security-role approval before a BundleVersion or SkillPackVersion becomes Published.
_Avoid_: Approval workflow (too generic)

**Archive**:
Retire a **Bundle** or **SkillPack** from the active **Catalog** without deleting its version history or blob artifacts. Archived items are hidden from default admin lists (restorable via a "Show archived" toggle) and cannot be selected for new assignments or manifest references. Archiving is blocked while the item is still live: a **Bundle** with **SyncAssignments** on a published **BundleVersion**, or a **SkillPack** referenced by a published **BundleVersion** (`skillPackRefs`), must be unassigned/unlinked first. References in draft or in-review **BundleVersions** do not block archive. Employee **Devices** keep their current **Managed configuration** until assignments or bundle versions change — archive alone does not push config changes. An archived item may be **restored** (unarchived) back to the active catalog with the same slug and full history. **Hard delete** remains available only for items with no published versions (draft-only mistakes); published history is never hard-deleted. Archived items are excluded from pickers and cannot receive new **SyncAssignments** or manifest references; draft manifests referencing an archived **SkillPack** fail validation on publish. Archive and restore actions are recorded in **AuditLog**. A blocked archive attempt returns structured blockers (assignments or referencing bundles) so the admin UI can show what must be removed first.
_Avoid_: Soft delete (implementation detail), Delete (implies hard removal)

## Relationships

- A **Platform Operator** manages many **Organizations** (cross-tenant; not a **Member** relationship)
- Each **Organization** has exactly one **OrganizationCommercial** record
- An **Organization** has many **Users**, **Bundles**, and **SkillPacks**
- A **User** becomes a **Member** of an **Organization** before using the desktop agent
- A **Member** has many **Devices**
- A **SkillPack** has many **SkillPackVersions**; Published versions are referenced by **Bundles** via `skillPackRefs`
- **SyncAssignments** link Published **BundleVersions** to **Teams**, `all_members`, or manual cohorts
- A **Bundle** may be **Archived** only when no published **BundleVersion** has active **SyncAssignments**; the UI calls this taking it offline first
- A **SkillPack** may be **Archived** only when no published **BundleVersion** references it in `skillPackRefs`; list and detail pages show referencing bundles via a count with popover drill-down
- **Teams** have many **Members** via **TeamMember**
- A **Device** reports **DeviceInventorySnapshots** and **InvocationEvents** for its **Managed configuration**
- A **Bundle** selects one or more **Client Targets** through `spec.clientTargets`; an MCP server or SkillPack reference may narrow that set with its own `clientTargets`
- An **Agent Client** acts for exactly one **Member** and is revocable per grant without offboarding that Member's **Devices**
- A **Member** may use CheckRail with no **Device**: their hosted **Agent Clients** reach the **Org endpoint**
- A **Member** has many **Linked accounts**, at most one per third-party MCP server; deactivating the Member revokes them all
- **Agent Clients** may produce **AI-authored** drafts; only a human may approve, publish, or assign them

## Example dialogue

> **Dev:** "Can an employee opt out of org MCP on their laptop?"
> **Domain expert:** "No separate Personal mode. If they add MCP manually outside the agent, we flag **Drift** — but the product assumes employer-managed devices."

> **Dev:** "Is an unpublished **Bundle** edit the same as a new **BundleVersion**?"
> **Domain expert:** "Editors draft against the Bundle; submitting creates a **ReviewRequest**. Only Published **BundleVersions** are immutable and sync to **Devices**."

> **Dev:** "Can someone download the desktop app before IT adds them?"
> **Domain expert:** "They can install, but sign-in fails until they're a **Member** — via SSO from their company email or an invite. No Member, no sync."

## Flagged ambiguities

- "Usage" was the UI name for **InvocationEvents** (MCP tool calls); the console now calls it **Activity**, which also lists *AI tool not approved* sign-in refusals. Neither covers skill file reads — skills are inventory-only. `usage` remains in existing API routes and code.
- **UI terms vs domain terms**: the console says **Connector** and **AI tools**; code, APIs and ADRs say **MCP server** and **Agent Client**. Never "AI client", which collides with **Client Target**.
- "Skills" means **SkillPack** directory trees ([skill-pack-lifecycle.md](./docs/skills/skill-pack-lifecycle.md)), not inline text in a Bundle YAML.
- **Cursor rules** (`.cursor/rules`) are not SkillPacks; org sync targets `.cursor/skills/{slug}/`.
- **Authentication** is Better Auth ([ADR-0006](./docs/adr/0006-better-auth-instead-of-workos.md)). Onboarding: [employee-onboarding.md](./docs/auth/employee-onboarding.md).
- **Managed configuration** replaces the removed Work/Personal profile model ([ADR-0001](./docs/adr/0001-single-managed-configuration.md)).
- **"Agent"** alone is banned: say **CheckRail Agent** (our desktop app) or **Agent Client** (a third-party AI client), so the bare word never means two things. "Workstation Agent" was an earlier name for the desktop app; don't use it.
- **"AI"** in a feature name means **AI Assist** (in-app inference). The **CheckRail MCP Server** is not AI Assist — it carries no inference of its own except the TypeSafe rerank in `search_catalog`; the model belongs to the **Agent Client**.
- **"Gateway"** in the product means CheckRail's own employee MCP proxy (`apps/gateway`, **Proxy mode** `cloud_gateway`). Elsewhere the word names any network-side control point that sees only traffic sent through it; say "CheckRail's proxy" where that could confuse.
- **Metadata-only telemetry** now covers two record types: **InvocationEvent** (per tool call, unchanged) and **Tool catalog** (server-advertised capability metadata, [ADR-0015](./docs/adr/0015-tool-catalog-capture.md)). Prompts, arguments, and response bodies remain excluded from both.
