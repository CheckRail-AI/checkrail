# MCP servers outside the manifest: connectors, and Bundles that reference them

Accepted 2026-10-21. Amended 2026-10-25 to add org-shared Connector auth (`static_headers` and `client_credentials`). Amended 2026-11-02: a reviewed connector's `url` changes by a new review. Amends [ADR-0002](./0002-neutral-manifest-with-adapters.md).

Every MCP server is defined inside a BundleVersion manifest. The Org endpoint ([ADR-0019](./0019-org-endpoint-for-hosted-agent-clients.md)) serves a Member the remote servers their SyncAssignments resolve to. Giving claude.ai users GitHub therefore takes a Bundle, a review, a publish and an assignment, which is Semantik Agent packaging. An org with no Devices should never need a Bundle. Sign-in setup ([ADR-0020](./0020-upstream-credential-broker.md)), tool policy ([ADR-0021](./0021-mcp-tool-policy.md)) and the tool catalog ([ADR-0015](./0015-tool-catalog-capture.md)) all belong to the server, not to a Bundle version.

## Decision

1. **A remote MCP server is an org-level record** (`McpServer`; called *Connector* in the UI). It holds:
   - its `slug`, equal to the manifest server id, so linked accounts, InvocationEvents, catalog entries and policy rules keep their keys;
   - `url`, transport (`http` | `sse`) and `auth` (`none` | `oauth` with scopes | `static_headers` | `client_credentials` with scopes);
   - a status: `draft` → `needs_sign_in_setup` → `in_review` → `enabled` | `disabled`.

   It is the source of truth for that server's definition, sign-in setup, access, policy and catalog.
2. **Access is granted directly** to Teams or `all_members`. The Org endpoint serves the enabled servers granted to the Member, unioned with the remote servers in Bundles assigned to them, deduplicated by slug.
3. **Bundles may define a remote server inline (unchanged) or reference one** with `connectorRef: <slug>`. Sync resolves references to full definitions before rendering, so adapters stay pure and never see a reference. For a `static_headers` connector, sync resolves `auth` to `{ type: "static_headers", headers: {} }` so secret values stay in the cloud credential broker and Devices never prompt for keychain keys. Publishing a BundleVersion fails when a reference names a missing or disabled server, or when an inline remote server reuses the slug of an existing connector (use `connectorRef`). stdio and device-keychain servers (`${KEYCHAIN:…}`) stay inline, because they need a Device.
4. **What was reviewed is what is served.** Once a connector is enabled, its transport and `auth` cannot change; changing them means a new connector. `ponytail:` if admins ask for edits, the upgrade path is connector versions, each one reviewed. Its `url` can change, because a server that moved otherwise strands the connector's slug, access, policy and linked history, and each change is itself a review: a human with `security` (and `admin` when stored headers or a client secret would go to the new url), never an MCP tool, decides it at once with the risk report frozen against the new url. On a new origin, nothing the old server issued follows: Members' linked accounts are revoked, a self-registered OAuth app is removed, and lock-down ticks clear. Shared headers and client credentials do follow, which is why the admin confirms the host they will reach. Disabling a connector removes it from the Org endpoint at once and from Devices at their next sync, with no new BundleVersion. Re-enabling it (a human with `security`, never an MCP tool) needs no new review, since the definition is still the last one reviewed.
5. **Review.** Enabling a connector is a security review, and its author may approve it if they hold the role ([ADR-0014 amendment, 2026-10-21](./0014-remote-mcp-server-and-agent-write-boundary.md)). A Bundle that references a connector shows the reference and the connector's status in its review, and does not re-review the connector.
6. **Migration.** A backfill creates a connector (actor `system`) for each remote server in a published, assigned BundleVersion. Its access grants mirror the current assignments, so no Member gains or loses a tool. Published manifests stay untouched.

## Consequences

- Hosted-only orgs set up connectors, access and policy without ever opening Bundles. Bundles become Semantik Agent packaging.
- A connector now changes Device config without a new BundleVersion, by being disabled or by a reviewed `url` change: nothing else about an enabled connector's definition moves. Drift detection treats a disabled connector's removal as expected. Org MCP renders through proxy URLs, so a `url` change touches no laptop's config.
- An inline remote server sharing a connector's slug keeps its manifest's `url` on the Device path until its Bundle is republished with `connectorRef`; the UI says so when a `url` changes (`ponytail:` ceiling, same cleanup as below).
- There are two ways to define a remote server until a cleanup step rewrites inline remote servers as references (`ponytail:` ceiling).
- `packages/manifest-schema` gains `connectorRef`, and the adapter golden tests cover a resolved reference on macOS and Windows.
- Agent Clients may draft connectors through the Semantik MCP Server, but may not enable them, grant access or write policy (ADR-0014).

**Considered:** references only for remote servers (rejected: it rewrites every published manifest into new BundleVersions for every org). Connectors never in Bundles (rejected: GitHub would be defined twice, once for hosted tools and once for laptops, and the two would drift apart). Freely editable connector definitions (rejected: an edit would change served config without a review). Re-creating the connector when a `url` moves, the original rule (rejected 2026-11-02: the slug is unique and keys the access, policy, catalog and usage history, so an enabled connector could not be replaced in place).
