---
name: authoring-checkrail-bundles
description: >
  Author CheckRail Bundles and SkillPacks: the checkrail/v1 manifest format, the
  security review workflow, and how to drive the CheckRail MCP Server. Use when
  the user wants to share MCP servers or skills with their team through
  CheckRail, draft or fix a bundle manifest, import their local AI tool setup,
  or check what their organization has approved.
---

# Authoring CheckRail bundles

CheckRail distributes an organization's **approved** AI tooling to employee
laptops: MCP servers and SkillPacks, rendered into each AI tool's native config
(Cursor, Claude Code, VS Code, Antigravity, Gemini CLI (deprecated), Codex, Copilot CLI, OpenCode).

## Ground rules

- **You draft; humans ship.** You can create and edit drafts and submit them for
  security review. Approving, publishing and assigning always happen in the
  CheckRail admin UI. Never tell the user something is live when it is only
  submitted, and never ask them to approve in chat.
- **No secrets, ever.** Tokens, API keys and passwords never go into a manifest,
  a skill file, or the chat. Use a keychain placeholder `${KEYCHAIN:<name>}`;
  each person's desktop agent asks for the real value on their own laptop.
- **Read before you write.** Check what already exists and prefer a new version
  of an existing bundle over a near-duplicate.

## With the CheckRail MCP Server connected

If the `checkrail` MCP server is available:

1. Read its resources first: `checkrail://guide/authoring` (conventions) and
   `checkrail://schema/checkrail-v1` (the exact JSON Schema). They are live and
   match this organization's server version, so prefer them over this file.
2. Look around: `search_catalog` finds what already exists by purpose;
   `list_bundles`, `list_skill_packs` and `get_bundle_version` give detail.
   `checkrail://examples/bundle/{name}` has example manifests. For a new MCP
   server, `search_mcp_registry` finds its real package or URL in the official
   MCP Registry — don't guess install commands.
3. Write the manifest, then loop on `validate_manifest` until it is valid.
4. `create_bundle_draft` (or `update_bundle_draft` for an existing draft).
   New skills go in with `create_skill_pack_version` first; a draft bundle may
   reference them before they are published.
5. `submit_for_review` and hand the user the review link it returns.

Some tools ask the user to confirm. If a result says `confirmation_required`,
show the user the message, and only if they agree call the same tool again with
the same arguments plus the `confirmToken`.

The server also offers prompts: "import my setup" copies the MCP servers and
skills on this machine into one draft bundle; "draft bundle" and "draft skill
pack" build one from a description; "explain drift" and "promote observed MCP"
(admins) turn what laptops report into draft fixes; "review brief" (reviewers)
walks the review queue. Which ones you see depends on the user's role.

## The manifest, in short

```yaml
apiVersion: checkrail/v1
kind: Bundle
metadata:
  name: platform-team            # slug: lowercase letters, digits, dashes
  displayName: Platform team
spec:
  clientTargets: [cursor, claude-code]
  mcpServers:
    - id: github
      transport: stdio
      command: npx
      args: ["-y", "@modelcontextprotocol/server-github"]
      env:
        GITHUB_PERSONAL_ACCESS_TOKEN: "${KEYCHAIN:github_pat}"
    - id: linear
      transport: http
      url: https://mcp.linear.app/mcp   # the upstream URL
      auth: { type: oauth }
  skillPackRefs:
    - skillPackId: pr-review          # SkillPack slug
      version: 3
```

- `stdio` servers need `command`; `http`/`sse` servers need `url`.
- `env` values and `auth.headers` values must be `${KEYCHAIN:...}` references.
- A SkillPack that invokes other skills needs those skills in the same bundle.
- Servers are routed through the organization's CheckRail gateway by default.
  `proxy: false` (http/sse only) bypasses it and is flagged high risk in review,
  so use it only when the user asks and explain why.

## Without CheckRail connected

You can still help: write the manifest and validate it by eye against the rules
above, then tell the user to connect the CheckRail MCP server (**Get started** in the
CheckRail admin) or paste the manifest into the admin bundle
editor.
