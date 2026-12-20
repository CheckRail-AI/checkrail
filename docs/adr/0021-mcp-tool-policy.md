# MCP tool policy: deterministic allow/deny at every Semantik chokepoint

Accepted 2026-10-17. Reverses the earlier deferral of a runtime allow/deny policy engine ([ADR-0015](./0015-tool-catalog-capture.md)).

Knowing which agent acted ([ADR-0019](./0019-org-endpoint-for-hosted-agent-clients.md)) and holding its credentials ([ADR-0020](./0020-upstream-credential-broker.md)) only gives attribution. Customers also need control. Today access is all-or-nothing per MCP server: if a Bundle assigns Jira, every tool Jira's server advertises is callable by every Agent Client of every assigned Member.

## Decision

1. **Rules** are org configuration of the form *(MCP server, tool selector) × subject → allow | deny*.
   - The selector is a tool name, an annotation class (`readOnly`, `destructive`), or `*`.
   - The subject is `all_members`, a Team, or an Agent Client allowlist entry.
   - The most specific selector and subject win, and `deny` wins ties. No matching rule means allow, which is today's behaviour.
2. **Enforcement at every chokepoint:** the gateway (device and Org endpoint traffic) and the device loopback RS. A denied tool is removed from `tools/list`, and a direct `tools/call` gets a tool error ("Blocked by your organization's tool policy") and an InvocationEvent with status `denied`. A path that cannot evaluate policy must not serve a server that has deny rules (fail closed).
3. **Rules are written against the captured tool catalog** ([ADR-0015](./0015-tool-catalog-capture.md)), so admins pick real tool names. Annotation selectors use the MCP tool annotations the server advertises. Those are hints, not guarantees: a server can mislabel a tool, so the UI recommends name rules for anything high-stakes.
4. **Who edits:** security and admin roles, in the admin UI only, with every change audited. No Semantik MCP Server tool may create or change a rule; this extends the [ADR-0014](./0014-remote-mcp-server-and-agent-write-boundary.md) write boundary. Devices receive rules with sync, never from the client.

## Consequences

- Semantik now governs what runs, not only what is installed.
- Policy only covers traffic through Semantik. `proxy: false` servers and employee-added servers bypass it, as they already bypass telemetry. Drift detection and provider-side OAuth app restrictions (ADR-0020) are the backstop.
- Policy is not part of the Bundle manifest and does not go through the security review queue. It only narrows what a reviewed Bundle allows, so it cannot introduce new executable config.

**Considered:** AI-driven or heuristic policy (rejected: ADR-0013 keeps inference out of the proxy path). Rules on tool arguments (deferred: needs in-flight argument inspection and a new consent story; metadata-only capture is unchanged). A general policy engine such as OPA or Cedar (rejected: orgs will have dozens of rules, and a pure evaluation function over one table is enough. `ponytail:` upgrade path if rule shapes outgrow it). Default-deny for tools not yet in the catalog (rejected for v1: it would break every server on first sight; an explicit `deny *` with name allows gives the same result where wanted).
