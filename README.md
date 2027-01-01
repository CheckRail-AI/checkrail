<p align="center">
  <img src="./assets/main-logo.png" alt="CheckRail Logo" width="240" />
</p>

<h1 align="center">CheckRail</h1>

<p align="center">
  <strong>Open-source MCP gateway & AI tool governance — govern remote MCP servers, brokered OAuth credentials, deterministic tool policies, and laptop skills from one control plane.</strong>
</p>

<p align="center">
  <a href="https://checkrail.ai">Try CheckRail Cloud</a> ·
  <a href="#try-checkrail-in-2-minutes">2-Min Local Tryout</a> ·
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

### Why security & IT teams trust CheckRail

- **Truly open source & free to self-host:** AGPL-3.0 (MIT for manifest, inventory, and client adapters). Every feature is included on self-hosted installs — **no license key, no seat limit** ([ADR-0026](./docs/adr/0026-open-source-and-free-self-host.md)).
- **Zero phone-home:** `DEPLOYMENT_MODE=self_hosted` forcibly disables all product analytics in code ([apps/api/src/env.ts](./apps/api/src/env.ts)).
- **Metadata-only telemetry:** Records server, tool name, member, AI tool, timing, and allow/deny outcome — **never captures prompts, tool arguments, or response payloads** ([ADR-0004](./docs/adr/0004-mcp-usage-via-full-proxy.md)).
- **Credentials never reach AI tools or Git:** Per-member OAuth tokens are held in an envelope-encrypted vault (`AES-256-GCM`); laptop static secrets stay strictly in the OS keychain (`${KEYCHAIN:…}`). Deactivating a member revokes access centrally.
- **Auditable trust boundaries:** Full source, published [Security Overview](./docs/security-overview.md), and [Threat Model](./docs/threat-model.md) covering every trust boundary and known open risk.

https://github.com/user-attachments/assets/927fb25f-ec86-4036-ba9b-8943bd0e01a3

<p align="center">
  <a href="https://youtu.be/K4K9YHUfV-A">
    <img src="./assets/admin-overview.png" alt="CheckRail Admin Console — live Org MCP Endpoint flow with deterministic tool policies and metadata-only activity" width="100%" />
  </a>
</p>

<p align="center">
  <em>Control plane overview: AI tools → CheckRail policy &amp; credential broker → Connectors · <a href="https://youtu.be/K4K9YHUfV-A">Watch walkthrough on YouTube →</a></em>
</p>

<details>
  <summary>More screenshots: Deterministic Tool Policies & Metadata-Only Activity</summary>
  <br />
  <p><strong>Deterministic Tool Policies</strong> — allow or deny tools by name, annotation class (<code>destructive</code>, <code>readOnly</code>), team, or AI tool. Edited in the Admin UI only, never via an MCP tool:</p>
  <img src="./assets/admin-policies.png" alt="CheckRail Deterministic Tool Policies" width="100%" />
  <br /><br />
  <p><strong>Metadata-Only Activity</strong> — every allowed and policy-denied call across hosted and local AI tools, with zero prompts or payloads recorded:</p>
  <img src="./assets/admin-activity.png" alt="CheckRail Metadata-Only Activity Log" width="100%" />
</details>

---

## Start Without Installing Anything on Laptops — Expand When Ready

### 1. Start in 5 minutes (no laptop install): Org MCP Endpoint

Connect hosted AI tools (`claude.ai`, ChatGPT, Gemini Enterprise, Copilot Studio) and local clients (Cursor, Claude Code, VS Code, Antigravity, OpenCode) to **one member-authenticated gateway URL** (`/org/<slug>/mcp`) — no desktop agent required ([ADR-0019](./docs/adr/0019-org-endpoint-for-hosted-agent-clients.md), [connect guide](./docs/mcp/connect-agent-client.md)):

- **Credential Broker:** Link per-member OAuth accounts (GitHub, Linear, Atlassian, Slack, …) or org-shared Connector credentials with envelope encryption (`AES-256-GCM`). AI tools never see upstream tokens, and deactivating a Member cuts off access on the next call ([ADR-0020](./docs/adr/0020-upstream-credential-broker.md)).
- **Deterministic Tool Policy & Rug-Pull Monitoring:** Allow or deny specific MCP tools by server, tool name, or annotation class per Team or AI tool — enforced at every chokepoint, failing closed ([ADR-0021](./docs/adr/0021-mcp-tool-policy.md)). Capture and hash tool catalogs to alert on runtime description changes ([ADR-0015](./docs/adr/0015-tool-catalog-capture.md)).
- **Security Review Queue & Metadata-Only Activity:** Every Connector, Bundle, and SkillPack goes through human review before publish. Activity records metadata-only `InvocationEvents` — never prompts or payloads ([ADR-0004](./docs/adr/0004-mcp-usage-via-full-proxy.md)).

### 2. Expand to employee laptops when ready (optional): Desktop Agent

When you also want to manage local configs, stdio MCP servers, and skills on employee machines, roll out the **Desktop Agent** (macOS & Windows, Tauri 2 + Node sidecar):

- Distribute reviewed **Bundles** (neutral `checkrail/v1` manifests) and versioned **SkillPacks** across Cursor, Claude Code, VS Code, Antigravity, Copilot CLI, Codex, OpenCode, and Gemini CLI ([ADR-0002](./docs/adr/0002-neutral-manifest-with-adapters.md)).
- Inventory installed AI tool configs across laptops, detect drift, and keep `${KEYCHAIN:…}` static secrets strictly in the OS keychain ([ADR-0003](./docs/adr/0003-secrets-in-device-keychain-only.md)).

## Architecture

```mermaid
flowchart TB
  subgraph hosted ["Start here: Hosted & Local AI Tools (No Install)"]
    HostedAI["claude.ai / ChatGPT / Cursor / Claude Code / Copilot / Gemini"]
  end

  subgraph cp ["Control Plane & MCP Gateway"]
    Admin[Admin Console - Next.js]
    API[Control Plane API - Hono + Better Auth]
    GW[MCP Gateway - Policy + Telemetry + Broker]
    CH[Connector Host - Optional Stateless stdio]
    DB[(Postgres)]
  end

  subgraph laptop ["Optional: Employee Laptop (Desktop Agent)"]
    Agent[CheckRail Agent - Tauri + Node Sidecar]
    Targets[Cursor / Claude Code / VS Code / ...]
    KC[(OS Keychain)]
  end

  HostedAI -->|"MCP OAuth (/org/slug/mcp)"| GW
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

---

## Try CheckRail in 2 Minutes

### Option A: CheckRail Cloud (zero setup)

Start immediately on **[CheckRail Cloud](https://checkrail.ai)** (managed EU-hosted service — no Postgres, TLS, or desktop code signing to operate) and connect your first AI tool to your Org MCP Endpoint in minutes.

### Option B: Local Docker tryout (no Node, no TLS, no manual `.env`)

> **Local evaluation only** — binds to `127.0.0.1` with `NODE_ENV=development` and auto-generated local secrets. Never expose this overlay to a network; use [Option C](#option-c-production-self-host-vpc--https) for real deployments.

```bash
git clone https://github.com/CheckRail-AI/checkrail.git
cd checkrail
./deploy/self-hosted/try-local.sh
```

This pulls the published GHCR images, boots **Admin (`:3000`)**, **API (`:3001`)**, **Gateway (`:3002`)**, and **Mailpit (`:8025`)**, bootstraps a `demo` org, and prints a **one-click sign-in link** plus your local Org MCP Endpoint (`http://localhost:3002/org/demo/mcp`).

Clean up when you're done:

```bash
./deploy/self-hosted/try-local.sh --down
```

### Option C: Production Self-Host (VPC + HTTPS)

Self-hosting CheckRail is free, includes every feature, and has no seat limit ([ADR-0026](./docs/adr/0026-open-source-and-free-self-host.md)).

The production Compose stack runs with `NODE_ENV=production`: the API and gateway require real **HTTPS** public URLs behind a TLS-terminating reverse proxy (they reject `localhost` and plain `http://` origins at boot), and published ports (`3000`–`3003`) bind to `127.0.0.1` for your host reverse proxy.

```bash
cd deploy/self-hosted
cp .env.example .env
# Edit .env: set POSTGRES_PASSWORD, BETTER_AUTH_SECRET, DEVICE_JWT_SECRET,
# public HTTPS URLs (BETTER_AUTH_URL, ADMIN_ORIGIN, NEXT_PUBLIC_API_URL, GATEWAY_URL),
# CHECKRAIL_ORG_SLUG, and MCP_OAUTH_PRIVATE_KEY. Generate the ES256 key with:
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

Full production setup (TLS, SSO, credential broker KEK, S3/Postgres blobs, optional signed desktop agent builds): **[docs/self-hosting.md](./docs/self-hosting.md)**.

---

## Local Development

Prerequisites: Node.js 24, `npm@12.2.0`, Docker (Postgres + Mailpit), and Rust stable (for the desktop agent only).

```bash
npm install
npm run dev:control   # Postgres + migrations + API (:3001) + Admin (:3000) + Gateway (:3002)
npm run seed          # once, after the API is up
```

To run the full stack including the Tauri desktop agent and connector host: `npm run dev`.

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
| `packages/database` | Prisma 8 client and the queries the API and gateway share | AGPL-3.0-only |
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
