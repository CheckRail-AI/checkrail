# Secrets live in device keychain only

The SaaS stores MCP **templates** with placeholders (e.g. `${KEYCHAIN:github_token}`). Secret values never leave the employee device keychain. The admin UI shows `secret_configured: true|false` per MCP server on a device, not the value.

**Considered:** Org encrypted vault in SaaS (rejected for v1 — breach blast radius). Admin pastes keys in web UI (rejected — security review blocker).

**Superseded in part 2026-10-17 by [ADR-0020](./0020-upstream-credential-broker.md) (amended 2026-10-25):** per-member OAuth tokens (`auth: { type: oauth }`) and org-shared Connector credentials (`static_headers` and `client_credentials` on a Connector) are held server-side, envelope-encrypted per org, by the credential broker. Device-only static secrets (`${KEYCHAIN:…}` in inline Bundle `static_headers` or stdio `env`) still never leave the device.
