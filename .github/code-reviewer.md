# Reviewer rules

Focus on bugs, security, data loss, authz gaps, and missing tests. Ignore
formatting. Do not suggest new dependencies,
new abstractions, or refactors the diff did not need.

Domain language is `CONTEXT.md`. Use its terms. The collisions that hide bugs:

- **Member**, not Employee, in models and APIs. **Device**, not Endpoint.
- **CheckRail Agent** is the desktop app. **Agent Client** is a third-party AI
  client (OAuth `azp`). **Client Target** is a client whose config we render
  (`cursor`, `claude-code`, `gemini-cli`, `antigravity`, `vscode`,
  `copilot-cli`, `codex`, `opencode`).
  Never bare "Agent".
- **Connector** is the admin UI label for an org MCP server. Code, APIs, and
  ADRs say **MCP server**. The **Org endpoint** serves connectors; it is not one.
  The **CheckRail MCP Server** (`/v1/mcp`) is the admin plane, not the gateway.
- **InvocationEvent** and **tool catalog** are metadata only. No prompts,
  arguments, or response bodies in storage, logs, or API responses.
- **Linked account** is a member OAuth token held by the credential broker.
  Static secrets stay in the device keychain. Never log or return a token value.
- **AI Assist** is admin-console inference only. It must not sit on device sync,
  apply, or the MCP proxy path, and every AI feature must still work manually.
- **Tool policy** is deterministic and edited in the admin UI only. A path that
  cannot evaluate it must not serve a server that has deny rules.

Invariants worth blocking on:

- Adapters are pure: no filesystem or network I/O inside `packages/adapters-*`.
- One managed configuration per laptop. No Personal / employee-owned profile.
- SkillPack dependencies are closed at the Bundle. Sync must not add packs the
  reviewer did not see.
- An Agent Client on the CheckRail MCP Server may draft and submit for review.
  No approve, publish, assign, or archive tool.
- Validate external input at the API boundary. A schema or migration change
  needs the Prisma migration in the same PR; flag destructive SQL and new
  columns that can hold a secret.
- Non-trivial logic needs a failing test in the existing `node --test` suites.
  Do not ask for Jest, Vitest, or Playwright unless that package already uses it.
