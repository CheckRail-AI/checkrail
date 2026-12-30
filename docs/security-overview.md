# CheckRail Security Overview

This document summarizes CheckRail's data boundaries, credential architecture, telemetry scope, and deployment isolation for security teams evaluating CheckRail Cloud or self-hosting.

For adversary analysis and open risks, see [Threat Model](./threat-model.md). For vulnerability reporting, see [SECURITY.md](../SECURITY.md).

---

## 1. What CheckRail Reads — and Never Reads

CheckRail governs AI tool access across two paths: **hosted Agent Clients** (claude.ai, ChatGPT, Gemini Enterprise, Copilot) connecting to the MCP gateway's Org endpoint without a device install, and the optional **CheckRail Desktop Agent** managing AI configuration on employee macOS/Windows laptops.

### Desktop Agent file access

| Reads / manages | Never reads |
|-----------------|-------------|
| Supported Client Target MCP config files and skill directories (`cursor`, `claude-code`, `antigravity`, `vscode`, `copilot-cli`, `codex`, `opencode`, deprecated `gemini-cli`) — implemented in `packages/adapters-*` and `packages/desktop-engine` | Source code repositories, documents, emails, browser history, or files outside AI tool config paths |
| CheckRail agent state (`~/.checkrail/`) and its org-scoped OS keychain entries (`checkrail.{org}`) | Other applications' OS keychain items, SSH keys, or arbitrary environment variables |
| Approved SkillPack archives synced into managed skill directories | Chat histories, prompt transcripts, keystrokes, or screen content |

### Telemetry & proxy boundary

All MCP calls routed through CheckRail (gateway or local proxy) follow a strict **metadata-only** capture boundary ([ADR-0004](./adr/0004-mcp-usage-via-full-proxy.md), [ADR-0015](./adr/0015-tool-catalog-capture.md)):

| Captured | Never captured |
|----------|----------------|
| **InvocationEvents:** organization, member, device/Agent Client, MCP server id, tool name, latency, HTTP/MCP status class (`ok`, `error`, `denied`), timestamp | Prompts, chat messages, or LLM responses |
| **Tool catalogs:** tool names, descriptions, and input schemas advertised by approved MCP servers (`tools/list`), hashed for drift/rug-pull alerts — server metadata only, no employee attribution | MCP tool arguments (`tools/call` params) or upstream tool response payloads |
| **Device inventory:** configured MCP server identifiers, SkillPack slugs/versions, and drift against the assigned Bundle | Secret values, OAuth tokens, or API keys |
| **AuditLog:** administrative actions (bundle reviews, approvals, member role changes, policy edits, credential link/revoke events) | Credential material in AuditLog metadata, logs, or API responses |

---

## 2. Credential & Encryption Architecture

CheckRail separates **device-local static secrets** from **server-brokered credentials** ([ADR-0003](./adr/0003-secrets-in-device-keychain-only.md), [ADR-0020](./adr/0020-upstream-credential-broker.md)).

### Static device secrets (`${KEYCHAIN:…}`)
- Personal API keys or static tokens referenced in Bundles (`${KEYCHAIN:key_name}`) are stored exclusively in the employee's OS keychain (macOS Keychain / Windows Credential Manager, service `checkrail.{org}` in `apps/desktop/src-tauri/src/keychain.rs`).
- They are never uploaded to CheckRail's API or gateway. In `cloud_gateway` mode, stdio servers and `${KEYCHAIN:…}` HTTP upstreams execute through the outbound device tunnel so the desktop agent resolves the secret locally and performs the upstream call from the laptop.

### Server-side credential broker (OAuth & org-shared Connectors)
- Hosted Agent Clients have no device keychain, and enterprise offboarding requires central revocation. For third-party MCP servers using `auth: { type: oauth }` (e.g. GitHub, Atlassian, Slack) or org-shared Connector credentials (`static_headers`, `client_credentials`), CheckRail acts as the credential broker:
  - **Envelope encryption** (`packages/credential-broker/src/vault.ts`): each Organization gets a random 256-bit data encryption key (DEK), wrapped by a 256-bit Key Encryption Key (`CHECKRAIL_CREDENTIAL_KEK`) using **AES-256-GCM** with row-bound Additional Authenticated Data (`org`, `member`, `app`, `token kind`), preventing ciphertext swaps across tenants or rows.
  - **Strict unwrap boundary:** only `apps/api` (on link/save) and `apps/gateway` (at egress/refresh) hold the KEK. Agent Clients never receive upstream tokens, and upstreams never receive the Agent Client's CheckRail token (no token passthrough).
  - **One-click offboarding:** deactivating a Member (`active: false`) revokes device refresh tokens, blocks MCP OAuth tokens, deletes linked-account tokens locally, and issues RFC 7009 provider revocation where the upstream supports it.
- **Hosted Connectors (`apps/connector-host`, [ADR-0027](./adr/0027-hosted-connectors.md)):** vetted third-party MCP servers are hosted in a separate stateless Node.js HTTP service that holds no database connection and persists zero secrets. The gateway authenticates each call with a short-lived signed JWT (`x-checkrail-gateway-token`) and passes the org's shared credential per request; `apps/connector-host` scopes credentials in memory per request via `AsyncLocalStorage` (in-process runtime, not per-request stdio child processes).

---

## 3. Governance & Runtime Controls

- **Security review queue & four-eyes boundary:** Bundles, SkillPacks, and Connectors are versioned and reviewed before publishing. CheckRail's own MCP Server enforces a hard agent write boundary ([ADR-0014](./adr/0014-remote-mcp-server-and-agent-write-boundary.md)): AI tools can read configuration and submit drafts for review, but **no approve, publish, assign, or tool-policy write tool exists**.
- **Deterministic tool policy** (`packages/mcp-governance/src/policy.ts`, [ADR-0021](./adr/0021-mcp-tool-policy.md)): allow/deny rules by `(server, tool name | annotation class | *)` × `(all members | Team | Agent Client)`. Denied tools are stripped from `tools/list` and rejected at `tools/call`. Enforcement fails closed: any path that cannot evaluate policy refuses to serve a server with deny rules.
- **Agent Client allowlist** ([ADR-0019](./adr/0019-org-endpoint-for-hosted-agent-clients.md)): Organizations control which hosted AI tools may authenticate against their Org endpoint.
- **SSRF & ingest protection** (`packages/credential-broker/src/ssrf.ts`, `apps/api/src/skill-pack-ingest/`): upstream MCP calls, OIDC discovery, and OAuth token exchanges pass through an SSRF guard blocking private, loopback, link-local, and metadata IP ranges, pinning resolved IPs against DNS rebinding, enforcing redirect/size/`$ref` bounds, and refusing silent cross-host redirects. SkillPack git clones run through an SSRF-pinned local CONNECT proxy with concurrency caps, process-group timeouts, and archive symlink/path-traversal/zip-bomb checks (no runtime `npx` execution).
- **Passwordless authentication & org boundaries** ([ADR-0029](./adr/0029-passwordless-sign-in.md)): Better Auth with SSO (OIDC/SAML), Google, or single-use email links — no passwords. Both company auto-join domains and SSO providers require **DNS TXT verification** before accepting sign-ins. Invitation and hand-issued sign-in links are org-scoped and never silently verify email or trigger cross-org auto-join.
- **Local proxy & deployment hardening:** the Desktop Agent's loopback MCP proxy (`127.0.0.1`) requires a per-run bearer token and rejects cross-origin browser requests; self-hosted and dev Docker Compose stacks bind published ports to `127.0.0.1` by default behind your TLS reverse proxy (`TRUSTED_PROXY_HOPS` enforced on both API and gateway); production container images pin `node:24-alpine` by immutable multi-arch SHA-256 digest and run as unprivileged non-root users with root-owned application code.
- **Advisory-only AI Assist**: optional TypeSafe Jev risk signals and catalog rerank never sit in the sync, apply, or MCP proxy path, never block/approve reviews, and degrade cleanly to deterministic fallbacks when `TYPESAFE_API_KEY` is unset.

---

## 4. Data Retention

| Data class | Default retention | Notes |
|------------|-------------------|-------|
| `InvocationEvents` | 90 days (configurable per org) | Metadata only |
| Captured tool catalogs | While server is referenced + 90-day history | Server capability metadata only |
| Audit logs, Bundle/SkillPack versions | Retained for organization lifetime | Immutable version history |
| Linked-account OAuth tokens | Until unlinked, unassigned, or Member deactivated | Deleted immediately on revocation |
| Device tokens | Access JWT: 15 min; refresh token: 30 days (rotated) | Revoked immediately on Member deactivation |

---

## 5. Cloud vs. Self-Hosted Isolation

| Aspect | CheckRail Cloud (`checkrail.ai`) | Self-Hosted (`DEPLOYMENT_MODE=self_hosted`) |
|--------|----------------------------------|---------------------------------------------|
| Hosting | EU multi-tenant cloud operated by CheckRail | Your own VPC / Docker / Kubernetes |
| Data residency | EU infrastructure; Postgres + gateway managed by CheckRail | 100% inside your network. The API reads CheckRail's public GitHub releases once a day and sends nothing about you; an admin can [turn it off](./self-hosting.md#update-check) |
| License / telemetry | Commercial seat-band plans; opt-in EU analytics on `app.checkrail.ai` | **Free, no license key, unlimited seats** ([ADR-0026](./adr/0026-open-source-and-free-self-host.md)); analytics env vars forcibly stripped on boot (`apps/api/src/env.ts`) |
| Encryption KEK | Managed by CheckRail Cloud | Held exclusively by you (`CHECKRAIL_CREDENTIAL_KEK`) |
| Desktop agent | Signed & notarized by CheckRail pointing at `*.checkrail.ai` | Built and signed by you pointing at your own API/gateway URLs ([docs/self-hosting.md](./self-hosting.md#build-your-own-desktop-agent)) |
| AI Assist subprocessor | TypeSafe (only if org admin enables AI Assist) | Off by default; only active if you supply your own `TYPESAFE_API_KEY` |
