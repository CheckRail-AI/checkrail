# Hosted connectors: Semantik serves vetted stdio-only MCP servers

Accepted 2026-11-21. Builds on [ADR-0019](./0019-org-endpoint-for-hosted-agent-clients.md), [ADR-0020](./0020-upstream-credential-broker.md) and [ADR-0022](./0022-mcp-servers-outside-the-manifest.md).

Some vendors ship their MCP server only as a stdio package, with the API key read from env. Mailjet's `@mailjet/mailjet-mcp-server` and the official servers of Mailgun, Postmark, Brave Search and Iterable all work this way. The Org endpoint serves remote servers only (ADR-0019 §3), so hosted Agent Clients cannot use them. Device users can, but only through the stdio tunnel with a keychain secret. Customers asked for "Mailjet in Claude" without hosting anything themselves.

## Decision

1. **A separate service, `apps/connector-host`, serves a curated catalog at `POST /{slug}/mcp`.** It uses stateless streamable HTTP. For each request it builds a fresh server from the credentials in the request headers. To the gateway it is an ordinary remote connector on a public HTTPS origin, so ADR-0019 §3 still holds and the SSRF guard is unchanged.
2. **It stores no secrets.** An org adds it as a `static_headers` Connector (ADR-0020 §7, ADR-0022). The credential broker keeps the key and the gateway adds it at egress, so review (`connector.shared_headers`, medium), Team access, tool policy and per-Member InvocationEvents apply unchanged. These vendors' keys are account-wide, so per-Member credentials are not on offer.
3. **Only the gateway may call it.** When an upstream is on `CONNECTOR_HOST_URL`'s origin, the gateway adds a 5-minute HS256 token keyed by `CONNECTOR_HOST_SECRET`, with that origin as audience. connector-host refuses requests without it, so it is not a free public proxy for anyone holding a vendor key.
4. **It is kept out of the gateway.** Third-party code then runs in a process with no Member tokens, broker KEK or database access, and it can pin its own MCP SDK. Mailjet uses SDK 1.29, while the gateway uses v2.
5. **The bar for joining the catalog.** A server may join only if it is stateless and permissively licensed, takes credentials per request in process, is pinned to an exact version, and has been reviewed in a PR. When a package reads env only at load (Brave Search, Postmark), `src/patches.ts` rewrites the exact lines as the module loads (Node's `module.registerHooks`, no new dependency) so they read the credential of the request in flight from an `AsyncLocalStorage`. Each rewrite names its text and match count, so a vendor release that moves it fails at load, never falls back to env. An upstream release adding a credential parameter retires each entry, as Mailgun 2.5.0 did. Spawning a process per org, with the key in its env, was rejected. It would need per-process isolation: on a shared uid, one process can read another's `/proc/<pid>/environ`. It would also cost memory per org, and it would put the isolation boundary inside our product.
6. **The catalog appears in the admin directory only when `CONNECTOR_HOST_URL` is set.** The API reports the URL on `/v1/me`. Self-hosted installs run connector-host as an opt-in compose profile.

## Consequences

- Hosted-only orgs get Mailjet without hosting it. The Connector model, review and policy do not change.
- Each catalog entry is third-party code we run. Version bumps are PRs that get reviewed, and a patched package must be re-checked on every bump until its upstream PR lands.
- `ponytail:` Mailjet fixes its region when the module loads, so `mailjet` and `mailjet-eu` are two module instances in one process. The upgrade path is a `region` in its `userContext`, through an upstream PR.
- Patched packages need their patch re-checked on every version bump; the tests load every one, so a moved line fails CI.
- `ponytail:` each request rebuilds the server's tools from the OpenAPI spec (about 84 tools). The ceiling is CPU per request. The upgrade path is caching the parsed schemas, if profiling shows it matters.
- Licensing: connector-host is AGPL-3.0-only like the other apps; catalog packages must be MIT, Apache-2.0 or similarly permissive (all compatible with AGPLv3), and their notices ship in the image with `node_modules`.
- Mailjet's tools are read-only today. Write and send tools from later entries (Postmark, Mailgun) should start behind a deny preset. The admin does this by recommending and applying Read-only for every hosted entry, even once its tools are known: send tools such as Postmark's `sendEmail` report `destructiveHint: false`, so Block destructive would let them through.

**Considered:** documentation only, where the customer hosts a stdio→HTTP bridge (kept as the fallback for servers outside the catalog). Running connector code in the gateway (rejected, see 4). A generic runner for any npm or Docker stdio server (rejected: it runs untrusted code with customer secrets in our cloud and needs a sandbox per org). Per-Member keys (deferred: no vendor in the launch set has per-user API keys that are worth brokering).
