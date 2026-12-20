<p align="center">
  <img src="./assets/main-logo.png" alt="CheckRail Logo" width="240" />
</p>

<h1 align="center">CheckRail</h1>

<p align="center">
  <strong>Open-source governance for enterprise AI tools — manage MCP servers, skills, credentials, and tool policies across hosted AI clients and employee laptops.</strong>
</p>

<p align="center">
  <a href="https://checkrail.ai">Website</a> ·
  <a href="./docs/security-overview.md">Security Overview</a> ·
  <a href="./docs/threat-model.md">Threat Model</a> ·
  <a href="./docs/self-hosting.md">Self-Hosting Guide</a> ·
  <a href="./SECURITY.md">Report a Vulnerability</a>
</p>

<p align="center">
  <a href="https://www.linkedin.com/showcase/checkrailai">LinkedIn</a> ·
  <a href="https://x.com/checkrailai">X / Twitter</a> ·
  <a href="https://github.com/CheckRail-AI/checkrail">GitHub</a> ·
  <a href="https://www.youtube.com/@CheckRailAI">YouTube</a>
</p>

---

## What CheckRail Does

CheckRail gives security and IT teams one control plane to govern how employees and AI agents connect to company tools:

1. **Org MCP Endpoint (no device install required):** Expose approved remote MCP servers ("Connectors") to hosted AI clients (`claude.ai`, ChatGPT, Gemini Enterprise, Copilot) through a single member-authenticated gateway URL, gated by an Agent Client allowlist ([ADR-0019](./docs/adr/0019-org-endpoint-for-hosted-agent-clients.md)).
2. **Credential Broker:** Link per-member OAuth accounts (GitHub, Atlassian, Slack, …) or org-shared Connector credentials with envelope-encrypted storage (`AES-256-GCM`). AI tools never see upstream tokens, and deactivating a Member revokes access centrally ([ADR-0020](./docs/adr/0020-upstream-credential-broker.md)).
3. **Deterministic Tool Policy & Catalog Monitoring:** Allow or deny specific MCP tools by server, tool name, or annotation class per Team or Agent Client — enforced at every chokepoint, failing closed ([ADR-0021](./docs/adr/0021-mcp-tool-policy.md)). Capture and hash server tool catalogs to alert on runtime "rug-pull" description changes ([ADR-0015](./docs/adr/0015-tool-catalog-capture.md)).
4. **Desktop Agent (macOS & Windows):** Distribute reviewed **Bundles** (neutral `checkrail/v1` manifests) and versioned **SkillPacks** across Cursor, Claude Code, VS Code, Antigravity, Copilot CLI, Codex, OpenCode, and Gemini CLI; inventory installed config; detect drift; and keep `${KEYCHAIN:…}` static secrets strictly in the OS keychain ([ADR-0002](./docs/adr/0002-neutral-manifest-with-adapters.md), [ADR-0003](./docs/adr/0003-secrets-in-device-keychain-only.md)).
5. **Security Review Queue & Metadata-Only Telemetry:** Every Bundle, SkillPack, and Connector goes through review before publish. Usage telemetry records **InvocationEvents** only (server, tool, timing, status) — never prompts, tool arguments, or response payloads ([ADR-0004](./docs/adr/0004-mcp-usage-via-full-proxy.md)).

## Architecture

```mermaid
flowchart TB
  subgraph cp [Control Plane & Gateway]
    Admin[Admin Console - Next.js]
    API[Control Plane API - Hono + Better Auth]
    GW[MCP Gateway - Policy + Telemetry + Broker]
    CH[Connector Host - Optional Stateless stdio]
    DB[(Postgres)]
  end

  subgraph hosted [Hosted AI Tools - No Install]
    HostedAI[claude.ai / ChatGPT / Copilot / Gemini]
  end

  subgraph laptop [Employee Laptop - Optional Desktop Agent]
    Agent[CheckRail Agent - Tauri + Node Sidecar]
    Targets[Cursor / Claude Code / VS Code / ...]
    KC[(OS Keychain)]
  end

  HostedAI -->|MCP OAuth| GW
  Admin --> API
  API --> DB
  GW --> DB
  GW -->|Brokered creds + SSRF guard| Upstream[Third-Party MCP Servers]
  GW -.-> CH
  Agent -->|Sync + Inventory + Drift| API
  Targets -->|MCP Proxy| GW
  Agent --> Targets
  Agent --> KC
```

## Security & Trust

We publish the full source code so security teams can audit every trust boundary directly:

- **[Security Overview](./docs/security-overview.md)** — what the desktop agent reads/never reads, metadata-only telemetry scope, envelope encryption, and cloud vs. self-hosted isolation.
- **[Threat Model](./docs/threat-model.md)** — desktop privilege model, credential broker vault mitigations, gateway/auth controls, and known open risks.
- **[SECURITY.md](./SECURITY.md)** — private vulnerability reporting and response targets.
- **No phone-home on self-hosted:** `DEPLOYMENT_MODE=self_hosted` requires no license key, has no seat limit, and forcibly disables product analytics ([apps/api/src/env.ts](./apps/api/src/env.ts)).

## Quick Start: Self-Host with Docker Compose

Self-hosting CheckRail is free, includes every feature, and has no seat limit ([ADR-0026](./docs/adr/0026-open-source-and-free-self-host.md)).

The Compose stack runs in production mode (`NODE_ENV=production`): the API and gateway require real **HTTPS** public URLs behind a TLS-terminating reverse proxy (they reject `localhost` and plain `http://` origins at boot), and published ports (`3000`–`3003`) bind to `127.0.0.1` for your host reverse proxy. For local development on `http://localhost`, see [Local Development](#local-development) below.

```bash
cd deploy/self-hosted
cp .env.example .env
# Edit .env: set POSTGRES_PASSWORD, BETTER_AUTH_SECRET, DEVICE_JWT_SECRET,
# public HTTPS URLs (BETTER_AUTH_URL, ADMIN_ORIGIN, NEXT_PUBLIC_API_URL),
# CHECKRAIL_ORG_SLUG, and MCP_OAUTH_PRIVATE_KEY, which the API needs to start. Generate it with:
#   openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt | awk '{printf "%s\\n", $0}'

docker compose up -d          # pulls release images (or run `docker compose build` first to build from source)
```

Point your TLS reverse proxy at `127.0.0.1:3000` (Admin), `127.0.0.1:3001` (API), `127.0.0.1:3002` (Gateway) and, if you run hosted connectors, `127.0.0.1:3003` (Connector Host), then open your Admin UI (`ADMIN_ORIGIN`) and enter your email. There are no passwords: open the emailed sign-in link, or, without SMTP, print one:

```bash
docker compose exec api node --import tsx scripts/sign-in-link.ts admin@yourcompany.com
```

Then make that account the org admin:

```bash
docker compose exec api node --import tsx scripts/bootstrap-self-hosted-admin.ts admin@yourcompany.com
```

Full production setup (TLS, SSO, credential broker KEK, S3/Postgres blobs, building and signing your own desktop agent): **[docs/self-hosting.md](./docs/self-hosting.md)**.

Prefer not to operate Postgres, the gateway, backups, and signed desktop builds yourself? **[CheckRail Cloud](https://checkrail.ai)** runs the managed EU-hosted service.

## Local Development

Prerequisites: Node.js 24, `npm@12.2.0`, Docker (Postgres), and Rust stable (for the desktop agent only).

```bash
npm install
npm run dev:control   # Postgres + migrations + API (:3001) + Admin (:3000)
npm run seed          # once, after the API is up
```

To run the full stack including the Tauri desktop agent: `npm run dev`.

Run tests and typecheck:

```bash
npm run typecheck
npm test
npm -w @checkrail-ai/api test
npm -w @checkrail-ai/gateway test
npm -w @checkrail-ai/connector-host test
```

## Repository Layout

| Path | Description | License |
|------|-------------|---------|
| `apps/api` | Control plane REST API, Better Auth, Prisma/Postgres, MCP OAuth AS | AGPL-3.0-only |
| `apps/admin` | Next.js admin console (bundles, connectors, review queue, policies, usage) | AGPL-3.0-only |
| `apps/gateway` | Cloud/VPC MCP proxy, Org endpoint, tool policy, catalog capture, InvocationEvents | AGPL-3.0-only |
| `apps/connector-host` | Stateless host for vetted stdio-only MCP servers over HTTP ([ADR-0027](./docs/adr/0027-hosted-connectors.md)) | AGPL-3.0-only |
| `apps/desktop` | Tauri 2 + React desktop agent (macOS & Windows) | AGPL-3.0-only |
| `packages/desktop-engine` | Packaged Node 24 scan/apply engine | AGPL-3.0-only |
| `packages/credential-broker` | Envelope encryption vault (`AES-256-GCM`), upstream OAuth, SSRF guard | AGPL-3.0-only |
| `packages/mcp-governance` | Deterministic tool policy engine, catalog diffing, member API keys | AGPL-3.0-only |
| `packages/manifest-schema` | Neutral `checkrail/v1` Bundle schema and validator | MIT |
| `packages/inventory-schema` | Device inventory snapshot types, drift detection, CSV export | MIT |
| `packages/adapters-*` | Pure parse/render adapters for supported AI Client Targets | MIT |

## Documentation

| Document | Purpose |
|----------|---------|
| [docs/security-overview.md](./docs/security-overview.md) | Security one-pager: data boundaries, encryption, telemetry, retention |
| [docs/threat-model.md](./docs/threat-model.md) | Threat model for desktop agent, credential broker, and gateway |
| [docs/self-hosting.md](./docs/self-hosting.md) | Self-host the full stack for free; build & sign your own desktop agent |
| [docs/adr/](./docs/adr/) | Architecture Decision Records |
| [CONTEXT.md](./CONTEXT.md) | Domain glossary |
| [docs/auth/employee-onboarding.md](./docs/auth/employee-onboarding.md) | SSO / invitation onboarding and desktop enrollment flow |
| [docs/skills/skill-pack-lifecycle.md](./docs/skills/skill-pack-lifecycle.md) | SkillPack ingest, review, publish, and device sync |
| [docs/mcp/connect-agent-client.md](./docs/mcp/connect-agent-client.md) | Connecting hosted and local AI tools to the Org endpoint |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | Issues, CLA policy, local development, PR conventions |
| [CLA.md](./CLA.md) | Contributor License Agreement, signed once on your first pull request |
| [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) | Contributor Covenant 2.1, and where to report |
| [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) | Third-party licenses: vendored notices, and where built artifacts carry theirs |
| [TEST.md](./TEST.md) | Automated suites, seed credentials, manual verification, sandbox setup |

## License & Trademarks

Copyright © 2026 JAyokunle Enterprise UG (haftungsbeschränkt).

- **AGPL-3.0-only** ([LICENSE](./LICENSE)): all applications and core server/engine packages. If you run a modified CheckRail as a network service, you must offer its users the corresponding source.
- **MIT**: `packages/manifest-schema`, `packages/inventory-schema`, and `packages/adapters-*` (each carries its own `LICENSE`) so external tools can freely read and write CheckRail's manifest and inventory formats.

"CheckRail" and "CheckRail Agent" are trademarks of JAyokunle Enterprise UG (haftungsbeschränkt) and are not licensed with the code — see [TRADEMARK.md](./TRADEMARK.md).
