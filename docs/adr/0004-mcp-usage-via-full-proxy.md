# MCP usage telemetry via full proxy

Per-user MCP **usage** in v1 means **InvocationEvents** captured by routing all org-managed MCP through a proxy (cloud gateway default, local proxy opt-in). Metadata only: tool name, timing, status — no request/response bodies. Default retention 90 days. Skill invocation telemetry is deferred to v1.1.

**Considered:** Log parsing only (rejected — brittle, incomplete). Inventory-only "usage" (rejected — doesn't answer "what actually ran").

**Amended by [ADR-0015](./0015-tool-catalog-capture.md):** server-advertised tool catalogs are also captured. **Amended by ADR-0028:** retention is set per plan.
