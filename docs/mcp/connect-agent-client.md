# Connect your AI tool to CheckRail

There are two endpoints depending on what you want to do:

1. **[Org MCP Endpoint](#org-mcp-endpoint-start-here) (`/org/<org-slug>/mcp` on the gateway)** — **Start here.** Exposes your organization's approved remote MCP servers (GitHub, Atlassian, Slack, etc.) with brokered OAuth, deterministic tool policies, and metadata-only telemetry — **no desktop agent required**. Owners, admins, editors, and security reviewers also get CheckRail's own admin tools (`checkrail__…`) in the same connector automatically ([ADR-0023](../adr/0023-semantik-admin-tools-on-the-org-endpoint.md)).
2. **[CheckRail Admin MCP Server](#checkrail-admin-mcp-server-direct) (`/v1/mcp` on the API)** — Direct connection for CheckRail's own admin/authoring tools and MCP prompts (`import-my-setup`, `draft-bundle`, `draft-skill-pack`) without going through the Org endpoint.

---

## Org MCP Endpoint (start here)

Members using hosted AI tools (`claude.ai`, ChatGPT, Gemini Enterprise, Copilot Studio) or local clients (Cursor, Claude Code, VS Code, Antigravity, OpenCode) can reach every remote MCP server assigned to their teams without installing the desktop agent, through the gateway's **Org endpoint** ([ADR-0019](../adr/0019-org-endpoint-for-hosted-agent-clients.md)):

```
https://<your CheckRail gateway host>/org/<org-slug>/mcp            # every assigned remote server, tools named server__tool
https://<your CheckRail gateway host>/org/<org-slug>/mcp/<serverId> # one server, its own tool names
```

*(For local evaluation via `./deploy/self-hosted/try-local.sh` or `npm run dev:control`, use `http://localhost:3002/org/<org-slug>/mcp` with local clients like Cursor, Claude Code, VS Code, or Antigravity.)*

An admin adds it once per AI tool. **AI tools** in the admin UI (pick the AI tool on the left) shows the exact URL and the steps for each vendor:

- **claude.ai:** an Owner adds it under Organization settings → Connectors; each member clicks **Connect** and signs in once. New tools appear without touching claude.ai again.
- **ChatGPT:** an admin creates and publishes a custom MCP app. ChatGPT keeps a snapshot of the tool list, so the admin refreshes the app whenever bundles change.
- **Gemini Enterprise:** an org-policy override first, then a Custom MCP Server data store. Gemini has no dynamic registration: use **Generate client ID and secret** on its AI tools page (callback `https://vertexaisearch.cloud.google.com/oauth-redirect`) and enter its id and secret. Reload actions after tool changes; at most 100 actions.
- **Copilot Studio:** Manual OAuth with a client from **Generate client ID and secret** on its AI tools page, using the connector's own callback. Turn on **block maker-provided credentials**, or everyone shares the maker's sign-in and CheckRail can no longer tell people apart.
- **Local tools (Cursor, Claude Code, VS Code, Antigravity, OpenCode):** add the Org endpoint URL as a remote HTTP MCP server using the same config format shown [below](#checkrail-admin-mcp-server-direct).
- **Every vendor:** turn off the vendor's own GitHub, Atlassian and Slack connectors, so people cannot bypass CheckRail.

Servers that act as each person in another service (GitHub, Atlassian, Slack) need a **linked account**. The first call returns a link to the person's **My access** page. The person approves once at the provider, and from then on every AI tool, and the desktop agent, uses it. CheckRail holds the tokens encrypted, and an admin sets up the OAuth app on the connector's **Sign-in** tab.

Owners, admins, editors and security reviewers also get **CheckRail's own tools** in the same connector, named `checkrail__…` and limited by role as described below ([ADR-0023](../adr/0023-semantik-admin-tools-on-the-org-endpoint.md)). The Member does not need to accept anything extra, and a role change applies on the next call. They share the chat with your other connectors, so a GitHub issue or Slack message could try to steer them: writes are still drafts that ask you first, and to keep them out of one AI tool, deny **CheckRail (admin tools)** for it under Policies. Prompts (`import-my-setup`, …) are served only by the direct URL below.

### Approving sensitive Google actions

Google asks the person to approve actions such as sending email, sharing a file, moving something to the trash or posting in Chat. CheckRail passes Google's own prompt to the AI tool and the person's answer back to Google. It never answers for them, and tool rules under **Policies** are checked first.

This needs an AI tool that shows MCP forms on protocol version 2026-07-28, such as Claude chat and interactive Claude Code sessions. In other tools, and in unattended runs, most of these actions are not listed, and the rest are refused with an explanation. **Test connection** lists every tool, so an admin can write rules for all of them.

Sending from Gmail (`send_message`, `reply`, `forward`) is off until an admin allows each tool on the connector's Policy tab. "Always allow" is left out of Google's prompts, because Google may count it for every AI tool a person uses through CheckRail.

### SkillPacks in your AI tool

When an admin turns on **Serve SkillPacks to connected AI tools** (Settings → General), the same connector also gives you the SkillPacks assigned to you ([ADR-0032](../adr/0032-skills-over-mcp-on-the-org-endpoint.md)). AI tools get them in one of two ways:

| Your AI tool | How skills arrive |
|---|---|
| Supports the MCP Skills extension: Claude (web), Claude Code, VS Code (Copilot), OpenCode, MCP Inspector | The AI tool lists the skills itself, under its own skills or resources |
| Does not yet: Cursor, Claude Desktop, Microsoft 365 Copilot and others | Through two tools, `list_skills` and `read_skill`. Ask "which skills do I have?" to start |

ChatGPT's support is partial. Support changes quickly: MCP keeps the [current list](https://modelcontextprotocol.io/extensions/client-matrix). Every AI tool sees the two tools, including those that load skills themselves.

To check a connection by hand, open [MCP Inspector](https://github.com/modelcontextprotocol/inspector) (`npx @modelcontextprotocol/inspector`), choose **Streamable HTTP**, enter the Org endpoint URL and connect. An admin approves **MCP Inspector** on the **AI tools** page the first time. The **Skills** tab then lists each SkillPack as `skill://packs/…/SKILL.md`, and `list_skills` and `read_skill` are under **Tools**. Single-server URLs (`/mcp/<serverId>`) serve no skills.

Only remote servers are served. Servers that run on a laptop (stdio) or use credentials from its keychain need the desktop agent; the AI tool is told which ones are missing. The aggregated list is capped at 100 tools. Each call shows up in **Activity** with the member and the AI tool, and an admin revokes a connection on the **AI tools** page. Deactivating a member stops every connection on its next call.

---

## CheckRail Admin MCP Server (direct)

CheckRail also exposes its own MCP server directly on the API. Once your AI tool (Cursor, Claude, ChatGPT, VS Code, Antigravity) is connected, you can ask it about your organization's bundles, SkillPacks, devices and review queue. It can also draft changes and submit them for review for you. Approving, publishing and assigning always happen in the CheckRail admin UI ([ADR-0014](../adr/0014-remote-mcp-server-and-agent-write-boundary.md)).

**Server URL:** `https://<your CheckRail API host>/v1/mcp`. The admin's **AI tools** page (**Set up by chatting**) shows the exact URL with a copy button. For local development it is `http://localhost:3001/v1/mcp`.

Every tool connects the same way. Add the URL as a remote (HTTP) MCP server, and the tool opens a browser window. Sign in to CheckRail, review the permissions, and click **Allow**. You never paste a token.

## Cursor

Add this to `~/.cursor/mcp.json`:

```json
{ "mcpServers": { "checkrail": { "url": "https://<api-host>/v1/mcp" } } }
```

Then go to Settings → MCP → **checkrail** → Connect.

## Claude Code

```bash
claude mcp add --transport http checkrail https://<api-host>/v1/mcp
```

In a session, run `/mcp`, select **checkrail**, then **Authenticate**.

## Claude (claude.ai and the desktop app)

Settings → Connectors → **Add custom connector** → name `CheckRail`, URL `https://<api-host>/v1/mcp` → Connect. On Team and Enterprise plans, an owner may need to add the connector for the organization first.

## ChatGPT

With developer mode enabled for your workspace: Settings → Connectors → **Create**, then enter the URL above with OAuth authentication. Menu names change between ChatGPT releases. You are adding a remote MCP server by URL.

## VS Code

```bash
code --add-mcp '{"name":"checkrail","type":"http","url":"https://<api-host>/v1/mcp"}'
```

Start the server from the MCP view, or when prompted in Copilot Chat, and sign in when asked.

## Antigravity

Add this to `~/.gemini/config/mcp_config.json` (shared by the Antigravity IDE, App and `agy` CLI). The first tool call opens the browser to sign in:

```json
{ "mcpServers": { "checkrail": { "serverUrl": "https://<api-host>/v1/mcp" } } }
```

## OpenCode

Add this to `~/.config/opencode/opencode.json`. The first tool call opens the browser to sign in:

```json
{ "mcp": { "servers": { "checkrail": { "type": "remote", "url": "https://<api-host>/v1/mcp" } } } }
```

## Gemini CLI (deprecated)

Add this to `~/.gemini/settings.json`, then run `/mcp auth checkrail` in the CLI:

```json
{ "mcpServers": { "checkrail": { "httpUrl": "https://<api-host>/v1/mcp" } } }
```

## Or: get it on every admin's laptop

Each organization starts with a **CheckRail Admins** bundle. It contains this MCP server and the `authoring-checkrail-bundles` skill, and it is already approved. Put it live from **Bundles** → **Go live**: the **CheckRail Admins** team is already chosen. The desktop agent then installs it into every supported tool for everyone on that team, and each person signs in once.

## What the permissions mean

| Scope | Grants |
| ----- | ------ |
| `checkrail:read` | Read bundles, SkillPacks, inventory, assignments and review requests, never more than your own role allows. |
| `checkrail:author` | Create and edit **draft** bundle and SkillPack versions, and submit them for security review. It cannot approve, publish, assign or archive anything. Only offered to editors and admins. |

Your role decides which tools your AI tool sees:

- **Admins** see every tool, including drift (`list_drift`) and usage (`get_usage_summary`).
- **Editors** see bundle and SkillPack tools, catalog and MCP Registry search, plus the write tools.
- **Security reviewers** see the review queue with severity chips (`list_review_requests`), each request's risk report (`get_review_risk_report`), and the versions under review. They triage in their AI tool and decide in the browser: every report ends with a link to the request in the CheckRail admin UI. The link carries no credential, so opening it asks you to sign in as usual.
- A member with **no product role** sees none.

An agent never has more access than the person who connected it.

Creating a bundle draft or submitting for review asks you to confirm first. Your tool either shows a confirmation dialog, or asks you in chat and then repeats the call.

## Prompts

In tools that support MCP prompts (usually a `/` menu):

- **import-my-setup** reads the MCP servers and skills on this machine, shows you a pick list, and creates one draft bundle "Imported from <you>'s laptop" submitted for review. Credentials become `${KEYCHAIN:...}` placeholders; their values never leave your machine.
- **draft-bundle** describes what your team needs and gets back a validated draft.
- **draft-skill-pack** does the same for a skill.
- **explain-drift** (admins) answers "what's drifting and what should I do about it", and offers to draft the fixes.
- **promote-observed-mcp** (admins) turns an MCP server members already run unmanaged into a draft bundle entry, found through the official MCP Registry.
- **review-brief** (reviewers) walks the queue: the risk report first, advisory signals second, and the link to decide last.

Resources your tool can read: the manifest schema, the authoring guide, the Client Target paths, your catalog (`checkrail://catalog/bundles`, `checkrail://catalog/skill-packs`), and example manifests (`checkrail://examples/bundle/{name}`).

## Which AI tools are allowed

**AI tools** lists the AI tools that may act for your members. New organizations allow the built-in desktop clients (Cursor, Claude Code, VS Code, Antigravity, Gemini CLI, Copilot CLI, Codex, OpenCode) and the known hosted ones (claude.ai, ChatGPT, Gemini Enterprise, Microsoft 365 Copilot). Any other tool that tries to sign in shows up there as **pending** until an admin approves it. Removing a tool disconnects it everywhere at once. Hosted tools are recognized by their exact callback URL, never by name or host pattern.

**Activity** shows which AI tool made every call. That depends on each person signing in: a Copilot Studio agent that uses maker-provided credentials shares the maker's connection with every user, so turn on "block maker-provided credentials" in Copilot Studio.

## Revoking access

An admin can revoke any connection on the **AI tools** page. These connections show there as **CheckRail MCP Server · Agent Client**. Revoking takes effect on the tool's next request. It does not affect the desktop agent or device connections. Deactivating a member also cuts off every AI tool they connected.

## Troubleshooting

- **The tool returns `access_denied` right after sign-in:** your organization's AI client allowlist does not include it yet. An admin approves it on the **AI tools** page.
- **"only loopback callbacks … are supported"**: your tool registered a callback CheckRail does not allow. claude.ai and ChatGPT are built in. For another hosted tool, the operator adds its exact callback URL to `MCP_OAUTH_HOSTED_REDIRECT_URIS` on the API.
- **Hosted tools (claude.ai, ChatGPT) cannot reach `localhost`.** Use a deployment reachable over HTTPS, or a tunnel, to try them locally.
- **ChatGPT falls back to `chatgpt.com/connector/oauth/…` and registration fails:** the authorization server is not returning `iss`. Check that the deployment is current.
- **No tools listed**: your account has no editor, security or admin role in this organization.
