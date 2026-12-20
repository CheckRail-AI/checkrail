# Member API keys for the Org endpoint

Accepted 2026-11-17. Revises the "org API keys" rejection in [ADR-0014](./0014-remote-mcp-server-and-agent-write-boundary.md) and the "MCP access token or device JWT" rule in [ADR-0019](./0019-org-endpoint-for-hosted-agent-clients.md) §1, and drops the earlier "Personal access tokens" deferral.

Some AI tools that orgs want to use cannot do MCP OAuth. They can only send a fixed header to an MCP server. Until now the Org endpoint accepted only an MCP access token or a device JWT, so those tools could not reach Semantik at all. Members worked around it by pointing the tool straight at the upstream server with their own credential, which bypasses tool policy, the credential broker and usage.

## Decision

1. **A Member API key is a third way to authenticate to the Org endpoint.** It is `smk_` followed by 32 random bytes (base64url), sent as `Authorization: Bearer smk_…`. It leads to the Member who created it, and nothing else: Team access to Connectors, the Member's Linked accounts, tool policy, overflow mode ([ADR-0024](./0024-org-endpoint-overflow-mode.md)) and usage all behave as they do for an OAuth grant. It works on the aggregated endpoint and on `/mcp/{serverId}`.
2. **Off by default; an admin opts in.** `OrganizationSettings.memberApiKeysEnabled` gates creating and using keys. Turning it off revokes every key, so turning it back on never revives an old one.
3. **Members manage their own keys; admins see and revoke all.** A key is shown once, when it is created. Only its sha256 and a 12-character display prefix are stored. The value never appears in a later response, a log line or AuditLog metadata. Create, revoke and settings changes are audited.
4. **Expiry is the Member's choice, capped by the org.** `memberApiKeyMaxDays` (default 90) is the longest expiry a Member may pick. With no cap, a Member may choose a key that never expires.
5. **Checked on every request, like a grant.** Not revoked, not expired, same org as the path, `Member.active`, keys still on. Revoking, deactivating or turning keys off stops the next call. `lastUsedAt` is written at most once a minute.
6. **Semantik admin tools are included.** A Member with a product role gets the built-in `semantik` server through a key, as with OAuth ([ADR-0023](./0023-semantik-admin-tools-on-the-org-endpoint.md)). The gateway forwards the key to `/v1/mcp`, which checks it the same way and caps the tools by the live role. The [ADR-0014](./0014-remote-mcp-server-and-agent-write-boundary.md) write boundary is unchanged: draft and submit only. Audit records `azp: api_key` and the `apiKeyId` in place of a grant.
7. **A key is not an Agent Client.** It carries no verifiable client identity, so the org setting is the admin's approval in place of the Agent Client allowlist. `agent_client` tool policy rules do not match a key call; all-member and Team rules do. InvocationEvents record `oauthClientId = api_key` and the `apiKeyId`, so usage groups key calls as "API key".

## Consequences

- Tools without OAuth get the full Org endpoint: brokered credentials, policy, usage and admin tools.
- A key is a long-lived bearer secret held outside Semantik. That is why keys are off by default, expire by default, and are revoked when keys are turned off. A leaked key acts as its Member until it is revoked.
- Admins cannot allow or block one specific tool that uses keys, because Semantik cannot tell which tool sent a key. A Member labels the key, but the label is not verified.
- Each key check is one indexed lookup plus a settings read on every call, the same cost as the grant check it replaces.

**Considered:** admin-issued keys only (rejected: the admin becomes a key courier, and the key still acts as the Member). Better Auth's `apiKey` plugin (rejected again: it is not installed, and these keys must be checked by the gateway, which does not run Better Auth). Binding each key to an allowlist entry (rejected: the binding would rest on the Member's word, which is no stronger than the label). Picking Connectors per key (deferred: a key reaches what its Member can, as a grant does).
