// Example checkrail/v1 manifests, served as `checkrail://examples/bundle/{name}`.
// Each one validates against the schema (test/checkrail-mcp.test.ts checks it); the
// SkillPack refs in `team-with-skills` must exist in the org before it validates there.

export const BUNDLE_EXAMPLES: Record<string, { description: string; manifest: string }> = {
  'stdio-with-secret': {
    description: 'One local (stdio) server whose token comes from each member’s OS keychain.',
    manifest: `apiVersion: checkrail/v1
kind: Bundle
metadata:
  name: github-tools
  displayName: GitHub tools
  description: GitHub MCP for everyone who ships code.
spec:
  clientTargets: [cursor, claude-code, vscode]
  mcpServers:
    - id: github
      transport: stdio
      command: npx
      args: ["-y", "@modelcontextprotocol/server-github"]
      env:
        GITHUB_PERSONAL_ACCESS_TOKEN: "\${KEYCHAIN:github_pat}"
`,
  },
  'remote-servers': {
    description:
      'Remote (http/sse) servers: one with OAuth, one with a static header from the keychain, one narrowed to a single Client Target.',
    manifest: `apiVersion: checkrail/v1
kind: Bundle
metadata:
  name: product-remote
  displayName: Product team (remote)
spec:
  clientTargets: [cursor, claude-code]
  mcpServers:
    - id: linear
      transport: http
      url: https://mcp.linear.app/mcp
      auth: { type: oauth }
    - id: internal-docs
      transport: sse
      url: https://docs.internal.example.com/mcp/sse
      auth:
        type: static_headers
        headers:
          Authorization: "\${KEYCHAIN:internal_docs_token}"
    - id: sentry
      transport: http
      url: https://mcp.sentry.dev/mcp
      auth: { type: oauth }
      clientTargets: [cursor]
`,
  },
  'team-with-skills': {
    description:
      'MCP servers plus SkillPacks. Each skillPackRefs entry is a SkillPack slug and version in this org — list_skill_packs shows them.',
    manifest: `apiVersion: checkrail/v1
kind: Bundle
metadata:
  name: platform-team
  displayName: Platform team
spec:
  clientTargets: [claude-code, codex]
  mcpServers:
    - id: filesystem
      transport: stdio
      command: npx
      args: ["-y", "@modelcontextprotocol/server-filesystem", "~/src"]
  skillPackRefs:
    - skillPackId: authoring-checkrail-bundles
      version: 1
`,
  },
}
