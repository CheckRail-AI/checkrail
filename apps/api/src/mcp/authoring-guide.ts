/** Served as the `checkrail://guide/authoring` MCP resource. Keep in step with bundle.schema.json. */
export const AUTHORING_GUIDE = `# Authoring for CheckRail

CheckRail distributes an organization's approved AI tooling — MCP servers and
SkillPacks — to employee laptops. You (an AI agent) can read the catalog and,
with the \`checkrail:author\` scope, draft changes and submit them for review.
A human always approves, publishes, and assigns in the CheckRail admin UI.

## Vocabulary

- **Bundle** — a named, versioned set of MCP servers and SkillPack references.
- **BundleVersion** — one immutable version of a Bundle's manifest.
  Lifecycle: \`draft\` → \`pending_security\` → \`approved\` / \`rejected\` → \`published\`.
- **SkillPack** — a versioned directory tree with a \`SKILL.md\`, installed into
  each tool's skills folder (e.g. \`~/.cursor/skills/{slug}/\`).
- **Client Target** — an AI tool CheckRail configures: \`cursor\`, \`claude-code\`,
  \`antigravity\`, \`gemini-cli\` (deprecated: prefer \`antigravity\`), \`vscode\`, \`copilot-cli\`, \`codex\`, \`opencode\`. See \`checkrail://schema/client-targets\`.
- **SyncAssignment** — which published BundleVersion goes to which team.

## The manifest (checkrail/v1)

The full JSON Schema is the \`checkrail://schema/checkrail-v1\` resource. Shape:

\`\`\`yaml
apiVersion: checkrail/v1
kind: Bundle
metadata:
  name: engineering-baseline        # slug: ^[a-z0-9][a-z0-9-]{0,62}$
  displayName: Engineering baseline
spec:
  clientTargets: [cursor, claude-code]   # required, at least one
  mcpServers:
    - id: github                    # slug, unique within the bundle
      transport: stdio              # stdio | http | sse
      command: npx
      args: ["-y", "@modelcontextprotocol/server-github"]
      env:
        GITHUB_PERSONAL_ACCESS_TOKEN: "\${KEYCHAIN:github_pat}"
    - id: linear
      transport: http
      url: https://mcp.linear.app/mcp   # the upstream URL, never a proxy URL
      auth: { type: oauth }
      clientTargets: [cursor]           # optional per-server narrowing
    - connectorRef: jira                # an org connector, by slug (see below)
  skillPackRefs:
    - skillPackId: pr-review            # SkillPack slug in this org
      version: 3                        # a published version
\`\`\`

Rules the validator enforces:

- \`stdio\` servers need \`command\` and may not have \`url\` or \`auth\`.
  \`http\`/\`sse\` servers need \`url\`.
- \`proxy: false\` (http/sse only) renders the upstream URL directly, bypassing
  the CheckRail gateway — no usage metering or policy. The review risk report
  flags it high; use it only for servers that cannot sit behind the gateway.
- **Secrets never appear in a manifest.** Every \`env\` value and every
  \`auth.headers\` value must be a keychain reference: \`\${KEYCHAIN:name}\`.
  Each employee's desktop agent stores the real value in their OS keychain.
- A remote server the organization already runs as a **connector** (an
  org-level MCP server, reviewed on its own) is referenced with
  \`connectorRef: <slug>\` instead of being defined again. Defining a remote
  server inline under a connector's slug is rejected, and publishing needs the
  connector enabled. Nothing else may sit next to \`connectorRef\` except
  \`displayName\` and \`clientTargets\`.
- \`skillPackRefs\` must point at published versions in this org. A SkillPack
  that invokes other skills needs those skills in the same bundle too
  (dependencies are closed at the Bundle).

## How to work

1. Read before you write: \`search_catalog\`, \`list_bundles\` and
   \`list_skill_packs\` show what exists. Prefer a new version of an existing
   bundle over a near-duplicate bundle. \`checkrail://examples/bundle/{name}\`
   has worked examples; \`search_mcp_registry\` finds a server's real package
   or URL in the official MCP Registry.
2. Always run \`validate_manifest\` and fix every issue before drafting.
3. Drafts go to security review. Tell the user the reviewer will see
   everything, and that approval happens in the admin UI, not in chat.
4. Never ask the user to paste a token or password to you. Use a
   \`\${KEYCHAIN:...}\` placeholder and tell them the desktop agent will prompt
   for the value on their laptop.
5. Nothing you draft reaches a laptop until a human approves, publishes, and
   assigns it.
`
