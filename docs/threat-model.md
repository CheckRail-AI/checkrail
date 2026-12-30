# CheckRail Threat Model

This document analyzes CheckRail's primary trust boundaries, assets, threats, current mitigations, and known open risks. It covers both the **Desktop Agent** (`apps/desktop`, `packages/desktop-engine`) and the **Control Plane / Gateway / Credential Broker** (`apps/api`, `apps/gateway`, `packages/credential-broker`, `packages/mcp-governance`).

Related: [Security Overview](./security-overview.md) · [SECURITY.md](../SECURITY.md) · [ADR-0020](./adr/0020-upstream-credential-broker.md) · [ADR-0021](./adr/0021-mcp-tool-policy.md)

---

## 1. High-Value Assets

1. **Credential Broker Vault** (`UpstreamOAuthAccount`, `UpstreamOAuthApp`, `McpServer` encrypted headers) — CheckRail's highest-value server-side asset: OAuth refresh/access tokens and org-shared Connector credentials for third-party SaaS MCP servers.
2. **Identity & Token Signing Keys** — `BETTER_AUTH_SECRET`, `DEVICE_JWT_SECRET`, `MCP_OAUTH_PRIVATE_KEY` (ES256), and `CHECKRAIL_CREDENTIAL_KEK`.
3. **Device Keychain & Managed AI Config** — device refresh token and `${KEYCHAIN:…}` static MCP secrets in the OS keychain (`checkrail.{org}`), plus local Client Target configs and SkillPack files executed by AI tools.
4. **Policy & Review Integrity** — published Bundle manifests, SkillPack blobs, Connector definitions, and `ToolPolicyRule` tables that govern what executes on laptops and through the gateway.

---

## 2. Architecture & Trust Boundaries

```mermaid
flowchart TB
  subgraph laptop [Trust Boundary 1: Employee Laptop]
    User[Employee OS User]
    AI[AI Tools: Cursor / Claude Code / VS Code / ...]
    Agent[CheckRail Desktop Agent - Tauri + Node Sidecar]
    KC[(OS Keychain)]
  end

  subgraph hosted [Trust Boundary 2: Hosted AI Vendors]
    HostedAI[claude.ai / ChatGPT / Gemini / Copilot]
  end

  subgraph cp [Trust Boundary 3: CheckRail Control Plane & Gateway]
    API[API + MCP OAuth AS]
    GW[MCP Gateway]
    CH[Connector Host - Stateless In-Process Node]
    DB[(Postgres + Encrypted Vault)]
  end

  subgraph ext [Trust Boundary 4: External Upstreams]
    IdP[Customer IdP - OIDC/SAML]
    Up[Third-Party MCP Servers / APIs]
  end

  AI -->|Loopback MCP RS / proxy URL| Agent
  Agent -->|Keychain API| KC
  Agent -->|HTTPS + Device JWT / WSS Tunnel| API
  Agent -->|HTTPS + Device JWT / WSS Tunnel| GW
  HostedAI -->|HTTPS + MCP OAuth JWT| GW
  API <-->|OIDC/SAML| IdP
  API --> DB
  GW --> DB
  GW -->|Brokered OAuth / Shared Auth + SSRF Guard| Up
  GW -->|Signed JWT + per-request creds| CH
  CH -->|HTTPS API| Up
```

---

## 3. Desktop Agent Threat Analysis

### Privilege model
- The Desktop Agent runs as the **unprivileged logged-in OS user** (never `root` / `SYSTEM` / administrator).
- It supervises a pinned Node 24 sidecar (`packages/desktop-engine`) for pure manifest parsing/rendering, SkillPack extraction, and loopback MCP serving ([ADR-0012](./adr/0012-packaged-typescript-mcp-runtime.md)).
- Production API and gateway URLs (`CHECKRAIL_PROD_API_URL`, `CHECKRAIL_PROD_GATEWAY_URL`) are compiled into the binary so an employee or local script cannot silently redirect enrollment to an attacker control plane.

### Desktop threats & mitigations

| Threat | Mitigation in codebase | Residual risk / notes |
|--------|------------------------|-----------------------|
| **Local process reads device secrets** | Refresh tokens and `${KEYCHAIN:…}` values live in org-isolated OS keychain entries (`checkrail.{org}` in `apps/desktop/src-tauri/src/keychain.rs`), never in plaintext config or Bundle JSON, and are wiped on offboarding/logout (serialized with sync apply). Manifest validation rejects raw secrets (`ghp_…`, `AKIA…`, etc.) in manifests (`packages/manifest-schema`). | On macOS/Windows, malware already running as the same OS user may prompt or access user-level keychain items depending on OS ACLs. Endpoint EDR remains necessary. |
| **Malicious SkillPack or Bundle achieves local code execution** | SkillPacks and Bundles require security review before publish; SkillPack archive extraction validates symlinks, path traversal, and zip-bomb bounds; manifest dependencies are closed at the Bundle ([ADR-0016](./adr/0016-skill-pack-dependencies.md)); CheckRail's MCP Server cannot approve or publish ([ADR-0014](./adr/0014-remote-mcp-server-and-agent-write-boundary.md)). | An approved stdio MCP server or SkillPack script runs with the user's privileges once installed — security review is the primary gate. |
| **Local loopback proxy / MCP RS abuse by another local process or browser (CSRF / DNS rebinding)** | Loopback listeners bind strictly to `127.0.0.1`, require a per-run bearer token (`localProxyToken`) or MCP OAuth bearer token, and enforce `Origin` checks (`apps/desktop/src-tauri/src/local_mcp_proxy/`, `packages/desktop-engine`). | Standard loopback trust model: hostile websites cannot bypass token/origin checks, while another process running as the same OS user with access to local config files is inside the user boundary. |
| **Employee bypasses governance by editing local AI config directly** | Desktop agent runs periodic inventory scans and reports **Drift** to the control plane; re-apply restores managed entries. | A local user with write access to their own home directory can still manually invoke unapproved tools outside CheckRail. Provider-side OAuth app restrictions ([ADR-0020](./adr/0020-upstream-credential-broker.md)) are the backstop for SaaS data. |
| **Trojanized desktop binary / update path** | Cloud builds are code-signed and notarized on macOS (`spctl` + `notarytool` verified) and code-signed on Windows (`docs/desktop/code-signing.md`). Self-hosters build and sign with their own certificates and distribute via MDM. The agent's updater exists only in builds that carry an update key; it installs nothing without a valid signature from that key, and `requireSignedVersion` ties the signature to the version ([agent updates](./desktop/code-signing.md#agent-updates)). | Self-hosted installs without MDM or code signing rely on internal distribution hygiene. |

---

## 4. Credential Broker Vault Threat Analysis

The credential broker (`packages/credential-broker/`) holds refresh tokens for every linked third-party SaaS account of every Member, plus optional org-shared Connector credentials.

| Threat | Mitigation in codebase |
|--------|------------------------|
| **Database dump / SQL backup exposure** | Envelope encryption (`packages/credential-broker/src/vault.ts`): each Organization has a random 256-bit DEK wrapped by `CHECKRAIL_CREDENTIAL_KEK`. All secrets use AES-256-GCM; without the KEK (kept outside Postgres backups), database rows are unreadable. |
| **Cross-tenant or cross-row ciphertext substitution** | Every AES-256-GCM seal binds explicit Additional Authenticated Data (`org-data-key:{org}`, `linked-account:{org}:{member}:{app}:{kind}`, `upstream-oauth-app:{org}:{server}:client-secret`, `connector-headers:{org}:{server}`). Moving a blob to another row fails decryption. |
| **Token leakage to AI tools, logs, or admins** | Agent Clients never see upstream tokens; upstreams never see CheckRail tokens (no passthrough). Logs redact `code` and `state`; API responses and AuditLog never include secret values (admins see status, scopes, and timestamps only). |
| **OAuth account mix-up / CSRF on link** | OAuth `state` is cryptographically bound to the authenticated Member who initiated the link; scopes are taken strictly from the reviewed manifest/Connector definition. |
| **Concurrent refresh races invalidating rotating refresh tokens** | Single-flight token refresh lock prevents duplicate concurrent refreshes against providers with refresh-token rotation. |
| **SSRF via admin-configured MCP or OAuth URLs** | All upstream MCP, OIDC discovery, and OAuth endpoints go through `safeFetch` / `ssrf.ts` (blocks private/loopback/link-local/metadata IP ranges, pins resolved IPs against DNS rebinding, enforces response size and `$ref` budgets, and fails fast on unexpected redirects). |
| **Stale access after offboarding** | Deactivating a Member deletes local tokens immediately and issues best-effort RFC 7009 revocation at every linked provider; all future gateway calls fail immediately because member status is checked before egress. |

---

## 5. Control Plane, Auth & Gateway Threat Analysis

| Threat | Mitigation in codebase |
|--------|------------------------|
| **Cross-org SSO hijacking or invite link abuse** | Both company domains and SSO providers require **DNS TXT verification** before accepting sign-ins (`apps/api/src/auth.ts`, `apps/api/src/lib/sso.ts`, `apps/api/src/lib/org-domain.ts`). Google SSO additionally verifies the Workspace `hd` claim matches the provider domain. Invitation and hand-issued sign-in links are org-scoped and do not silently verify email or trigger cross-org auto-join. |
| **Privilege escalation to Platform Operator via customer IdP** | `operatorSyncDecision` (`apps/api/src/lib/operator-idp-sync.ts`) honors `PLATFORM_OPERATOR_IDP_GROUP` **only** when `providerId`, `organizationId`, and optional pinned `issuer` match the CheckRail-owned `PLATFORM_OPERATOR_SSO_*` env config; customer IdPs can neither grant nor revoke operator access. `PLATFORM_OPERATOR_SSO_ORG_ID` is required at boot whenever `PLATFORM_OPERATOR_SSO_PROVIDER_ID` is set, the provider must be domain-verified and registered to that org, and `PLATFORM_OPERATOR_SSO_ISSUER` (optional) must be `https://`. |
| **Prompt injection causing an AI tool to self-approve config or weaken policy** | Hard write boundary on CheckRail's MCP Server ([ADR-0014](./adr/0014-remote-mcp-server-and-agent-write-boundary.md)): no approve, publish, assign, Connector enable, or `ToolPolicyRule` edit tool exists. Policy is edited solely in the admin UI by authorized human roles. |
| **Tool rug-pull (approved MCP server mutates tool descriptions/schemas at runtime)** | Gateway captures and hashes every server's `tools/list` catalog and alerts security reviewers on changes ([ADR-0015](./adr/0015-tool-catalog-capture.md)). Deterministic tool policy strips denied tools from `tools/list` and blocks `tools/call`, failing closed if policy cannot be evaluated ([ADR-0021](./adr/0021-mcp-tool-policy.md)). |
| **Malicious SkillPack ingest (SSRF, RCE, zip bombs)** | SkillPack git clones run through an SSRF-pinned local CONNECT proxy with per-org concurrency caps, strict deadlines, and process-group termination (`apps/api/src/skill-pack-ingest/git-clone.ts`); archive extraction rejects symlinks, traversal, and oversized expansions (`zip-safe.ts`). No runtime `npx` package execution occurs. |
| **Harmful or leaked SkillPack text through the Org endpoint** | Off by default; an admin turns it on per organization, and each change is audited ([ADR-0032](./adr/0032-skills-over-mcp-on-the-org-endpoint.md)). Only reviewed, published versions assigned to the Member are served. Assignment is checked on every request by the gateway and again by the API, which reads the files with the Member's own token, answers one `404` for everything not allowed, and compares each file with its published digest. **Residual risk:** skill text is untrusted input to the AI tool, as tool results are. A digest shows that a file matches the listing, not that it is safe: security review is the gate. An AI tool may keep a copy after access is removed. |
| **Hosted connector secret persistence or cross-request leakage (`apps/connector-host`)** | Stateless single-process Node.js HTTP service ([ADR-0027](./adr/0027-hosted-connectors.md)): authenticates every request with a short-lived gateway JWT (`x-checkrail-gateway-token`), runs vetted third-party MCP packages **in-process** over `StreamableHTTPServerTransport` (`apps/connector-host/src/app.ts`), and scopes per-request credentials via `AsyncLocalStorage` (`apps/connector-host/src/patches.ts`, with load-time hooks for env-only packages). Zero secrets are written to disk or persisted across requests. (See §6 for shared-process trust boundary notes.) |
| **Rate-limit bypass via spoofed `X-Forwarded-For` or direct container exposure** | `TRUSTED_PROXY_HOPS` extracts the client IP from the right of `X-Forwarded-For` on both API (`apps/api/src/middleware/rate-limit.ts`) and gateway (`apps/gateway/src/routes/org.ts`, with IPv4/IPv6 `/64` normalization and WebSocket `maxPayload` caps). Self-hosted and dev Docker Compose stacks bind published ports to `127.0.0.1` (`${BIND_ADDR:-127.0.0.1}`) by default so external callers cannot bypass host firewalls (UFW) or the TLS reverse proxy. |
| **Container supply-chain drift or runtime code tampering** | Production Dockerfiles pin `node:24-alpine` by immutable multi-arch SHA-256 digest, run as unprivileged non-root users (`mcpe`, `nextjs`, `gateway`, `connectorhost`), and keep application code and `node_modules` root-owned (read-only to the runtime user). |

---

## 6. Known Open Risks & Planned Hardening

We document known ceilings transparently so self-hosted operators and cloud evaluators can account for them:

1. **Environment-variable KEK on Cloud:** Today `CHECKRAIL_CREDENTIAL_KEK` is an environment variable shared by `apps/api` and `apps/gateway` (`packages/credential-broker/src/vault.ts`). Anyone with both runtime env access and database access can unwrap org data keys. **Upgrade path:** wrap per-org data keys via a dedicated cloud KMS (AWS/GCP KMS) using the existing `OrgDataKey.kekId` column, and automate key rotation.
2. **Provider revocation gaps:** Some OAuth providers (for example, GitHub classic/OAuth apps) do not offer RFC 7009 token revocation endpoints. CheckRail deletes its copy immediately on offboarding, so no CheckRail client can use the token again, while provider-side revocation relies on the org's IdP/SaaS offboarding.
3. **External penetration testing:** An independent gateway and credential-broker penetration test is planned prior to broad enterprise cloud rollout (per [ADR-0020](./adr/0020-upstream-credential-broker.md)).
4. **No SCIM yet:** User provisioning uses SSO JIT and invitations; offboarding requires deactivating the Member in CheckRail (manually or via API) until SCIM is implemented.
5. **Direct/unproxied MCP servers:** Servers explicitly marked `proxy: false` (flagged high-severity in the review risk report) or added manually outside CheckRail bypass gateway telemetry and tool policy. Use drift alerts and SaaS-side OAuth app allowlists to close that gap.
6. **Shared-process runtime in `apps/connector-host`:** Vetted hosted connectors execute in-process inside a single Node.js runtime (`apps/connector-host/src/app.ts`) with per-request `AsyncLocalStorage` credential isolation (`apps/connector-host/src/patches.ts`), rather than isolated per-request OS processes or containers. A vulnerability or compromised dependency in a hosted connector package could inspect memory of concurrent requests in the same `connector-host` process. Consequently, only audited, pinned packages are admitted; **upgrade path:** per-connector or per-tenant OS/container sandboxing if broader third-party connector hosting is introduced.
