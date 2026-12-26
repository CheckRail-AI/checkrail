# Tool catalog capture

A published **BundleVersion** pins an MCP server by `command`/`url`, and security reviews it once. What security actually cares about — the tool names, descriptions, and input schemas the server presents to the model — is fetched at runtime and can change under a pinned reference at any time. MCP spec `2026-07-28` states plainly that tool descriptions are untrusted input unless the server is trusted. Today `apps/gateway` calls upstream `listTools()` on every session init and **discards the result** (`src/mcp/proxy-factory.ts:59`).

**Decision:** persist the tool catalog observed at the proxy — for each `(organization, mcpServerId)`, the set of tool names with a normalized hash of each description and input schema, first-seen and last-seen timestamps, and the raw description text. Deduplicate by hash so steady-state traffic writes nothing. When a catalog changes under a pinned server, raise an alert to the org's security role showing the before/after diff.

**Telemetry scope:** this widens the "metadata-only" promise ([ADR-0004](./0004-mcp-usage-via-full-proxy.md)) and must be described that way in the employee consent copy and privacy one-pager. What is captured is **server-supplied capability metadata** — the same text any user of that server can read. Still excluded, without exception: prompts, tool arguments, response bodies, and anything derived from them. `InvocationEvent` is untouched. Nothing here is employee content, so per-employee attribution is not added.

**Boundaries:**

- Capture is **observational**. It never blocks or rewrites a call. A changed catalog produces an alert, not a denial — a runtime deny engine remains a v1 deferral.
- Retention follows the existing telemetry retention setting (90-day default); the current catalog per server is retained while the server is referenced by a published version.
- Alerting is deterministic (hash comparison). LLM classification of descriptions for injection patterns is a later, additive layer, and its verdicts are advisory (ADR-0013).

**Consequences:** the review queue gains real supply-chain value — approve a server *and its capability surface*, then get told when that surface moves. It also gives the catalog needed for agent-facing semantic search over approved servers as a free side effect. Cost: one table, one write path in the gateway, and a consent-copy update.

**Considered:** active polling of upstream servers from the control plane on a schedule (rejected — needs cloud egress to arbitrary upstreams, breaks for stdio and device-tunneled servers, and duplicates data the proxy already sees). Capturing catalogs only at review time (rejected — a review-time snapshot is exactly the moment an attacker behaves; the value is in continuous observation). Capturing in the desktop agent instead (rejected — `local_proxy` is opt-in, so coverage would be partial; the gateway is the default path per [ADR-0005](./0005-cloud-gateway-default-proxy.md), and the local proxy can emit the same records where it is used).

**Reviewing changes (added 2026-12-26):** the change log keeps every observation, but people review the net change per tool, on the connector's **Changes** tab. Only risky changes on a tool the policy lets someone call ask for a decision (Home, Connectors): an edited description, a changed safety label, or a new tool that is not read-only. Removed tools, new read-only tools, other input changes, and tools that come and go unchanged are listed as information. A connector's first listing is one decision. Keeping a tool acknowledges its changes; denying it also writes an ordinary ADR-0021 name rule. Acknowledging releases the strictest-label pin, so the UI says when it would unblock a tool. Changes stay live until reviewed; nothing here holds a call.

**Revised by [ADR-0021](./0021-mcp-tool-policy.md):** a deterministic tool policy now denies at the proxy; catalog-change alerts stay observational. AI Assist verdicts now follow ADR-0030.
