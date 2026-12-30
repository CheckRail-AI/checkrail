# Self-hosting guide

Run the **full CheckRail control plane** in your own VPC: API, Admin UI, Postgres, SkillPack blob storage, and (recommended) the MCP gateway. Data stays in your environment.

Self-hosting is free: CheckRail is open source under AGPL-3.0, and a self-hosted install needs no license key, has every feature and has no seat limit ([ADR-0026](./adr/0026-open-source-and-free-self-host.md)). You build and sign your own desktop agent ([below](#build-your-own-desktop-agent)).

**Related:** [ADR-0026](./adr/0026-open-source-and-free-self-host.md) · [Employee onboarding](./auth/employee-onboarding.md)

---

## Architecture

```mermaid
flowchart TB
  subgraph customer [Customer VPC]
    Admin[Admin UI :3000]
    API[Control plane API :3001]
    GW[MCP Gateway :3002 optional]
    PG[(Postgres)]
    Blob[(Blob local or S3)]
    Agent[Desktop agents]
  end

  Admin --> API
  API --> PG
  API --> Blob
  Agent -->|sync inventory usage| API
  Agent -->|MCP local_proxy| GW
  GW --> PG
```

| Component | Required | Notes |
|-----------|----------|--------|
| **API** (`apps/api`) | Yes | Better Auth, bundles, devices, commercial enforcement |
| **Admin** (`apps/admin`) | Yes | Org IT console (not vendor Operator console) |
| **Postgres** | Yes | All tenant + auth data |
| **Blob storage** | Yes | SkillPack versions (`BLOB_BACKEND=local`, `postgres`, or `s3`) |
| **MCP Gateway** (`apps/gateway`) | Recommended | Serves the Org MCP Endpoint (no laptop install required) and device `local_proxy` |
| **Desktop agent** | Optional | Only needed for managing local laptop configs, SkillPacks, and stdio servers ([build it](#build-your-own-desktop-agent)) |

No Stripe, no license key, no seat limit, no telemetry to CheckRail. The one call an install makes on its own is a daily look at our public GitHub releases, which you can [turn off](#update-check).

---

## Roles

| Actor | Where | Purpose |
|-------|--------|---------|
| **Org admin** | Your Admin UI | Bundles, SSO, assignments, members |
| **Employee** | Desktop agent | PKCE login against **your** API |

One install serves one **Organization**. The Platform Operator console (`/operator/*`) is for CheckRail's cloud and has no role on a self-hosted install.

---

## End-to-end provisioning

### 1. Pick your org slug

`CHECKRAIL_ORG_SLUG`: 2–64 lowercase letters, digits or hyphens, e.g. `acme-corp`. It appears in the Org endpoint URL (`/org/{slug}/mcp`). Changing it later creates a new, empty org.

### 2. Deploy the stack

See [Deployment options](#deployment-options) below.

On every API start with `DEPLOYMENT_MODE=self_hosted`, the API upserts the `Organization` for `CHECKRAIL_ORG_SLUG` with every feature and no seat limit. On the first start it also creates `OrganizationSettings` (`proxyMode: local_proxy`, the Agent Client allowlist on) ([`bootstrapSelfHostedOrg`](../apps/api/src/lib/self-hosted-boot.ts)).

### 3. First org admin

API boot creates the **Organization** row only — not a user.

1. Open **your** Admin UI → enter the IT admin email → open the emailed sign-in link (no passwords). Without SMTP, print a link instead: `docker compose exec api node --import tsx scripts/sign-in-link.ts <email>`. Only the first account on an empty install can be created this way; everyone after joins by invitation.
2. On the API host (or any machine with DB access):

```bash
# From repo checkout:
npx tsx scripts/bootstrap-self-hosted-admin.ts admin@yourcompany.com

# Docker Compose (script is included in the API image):
docker compose exec api node --import tsx scripts/bootstrap-self-hosted-admin.ts admin@yourcompany.com
```

3. Sign in again — you should see your org and have admin product roles.
4. Continue with normal onboarding: [employee-onboarding.md](./auth/employee-onboarding.md) (SSO, bundles, assignments).

### 4. Connect AI tools (or optionally deploy desktop agents)

- **Start without installing anything on laptops:** configure `GATEWAY_URL` (public HTTPS) and connect `claude.ai`, ChatGPT, Cursor, Claude Code, VS Code, Gemini Enterprise, or Copilot Studio to `https://<gateway-host>/org/<CHECKRAIL_ORG_SLUG>/mcp` ([connect-agent-client.md](./mcp/connect-agent-client.md)).
- **Optional — manage local laptop configs & SkillPacks:** [build your own desktop agent](#build-your-own-desktop-agent) with your API and gateway URLs, sign it, and distribute it (MDM or a download page). Employees sign in with their company account; the agent learns the org from that sign-in.

---

## Environment variables

### API (`apps/api/.env`)

| Variable | Self-hosted | Description |
|----------|-------------|-------------|
| `DEPLOYMENT_MODE` | **`self_hosted`** | Required |
| `DATABASE_URL` | Required | Postgres connection string |
| `BETTER_AUTH_SECRET` | Required | ≥32 random bytes; session signing |
| `BETTER_AUTH_URL` | Required | Public API URL (must match what browsers use) |
| `DEVICE_JWT_SECRET` | Required | Device token signing; ≠ `BETTER_AUTH_SECRET` |
| `MCP_OAUTH_PRIVATE_KEY` | Required | ES256 PKCS#8 PEM private key (literal `\n` separators) for native MCP OAuth access tokens |
| `MCP_OAUTH_KID` | Required | Key ID (`kid`) published on `/oauth/mcp/jwks` (e.g. `self-hosted-mcp-es256-1`) |
| `ADMIN_ORIGIN` | Required | Admin UI origin for CORS (e.g. `https://admin.example.com`) |
| `CHECKRAIL_ORG_SLUG` | Required | The one org this install serves (2–64 of `a-z`, `0-9`, `-`) |
| `TRUSTED_PROXY_HOPS` | Optional | Reverse proxies in front of the API that append to `X-Forwarded-For` (default `1`, your TLS ingress; `0` if clients reach the API directly). Rate limits key on the client address it yields |
| `PORT` | Optional | Default `3001` |
| `GATEWAY_URL` | Optional | Public **HTTPS** gateway URL. Enables the Org endpoint for hosted AI tools ([ADR-0019](./adr/0019-org-endpoint-for-hosted-agent-clients.md)); unset = disabled |
| `CHECKRAIL_CREDENTIAL_KEK` | Optional | Credential broker key: base64 of 32 random bytes (`openssl rand -base64 32`). Same value on the gateway. Unset = members cannot link third-party accounts. See [Credential broker key](#credential-broker-key) |
| `SMTP_HOST` | Optional | Your mail relay for invitations and sign-in links. Unset = no email: admins copy invite and sign-in links from **People** instead (people can't ask for their own link) |
| `SMTP_PORT` / `SMTP_SECURE` | Optional | Default `587` with STARTTLS; `SMTP_SECURE=true` for implicit TLS (465) |
| `SMTP_USER` / `SMTP_PASSWORD` | Optional | SMTP auth |
| `SMTP_FROM` | If `SMTP_HOST` | Sender, e.g. `CheckRail <no-reply@yourcompany.com>` |
| `TYPESAFE_API_KEY` | Optional | Your own [TypeSafe](https://typesafe.ai) key for AI Assist: SkillPack risk signals, review triage and catalog rerank. Unset = the manual fallbacks (see [AI Assist](#ai-assist)) |
| `BLOB_BACKEND` | Optional | `local` (default), `postgres`, or `s3` |
| `BLOB_LOCAL_ROOT` | Optional | Folder for local blobs and `config.yaml` ([update check](#update-check)). `/data/blobs` in our image |
| `BLOB_S3_*` | If `s3` | R2/S3-compatible settings |

**Not used on self-hosted:** `STRIPE_*`. **No longer read anywhere:** `CHECKRAIL_LICENSE`, `LICENSE_VERIFY_KEY`, `LICENSE_SIGNING_KEY`, `AI_KEY_ENCRYPTION_KEY`, `AI_VENDOR_OPENAI_API_KEY`, `AI_VENDOR_ANTHROPIC_API_KEY`, `AI_VENDOR_GOOGLE_API_KEY`; remove them.

### AI Assist

AI Assist is TypeSafe Jev only; there are no generative providers and no BYO provider keys. Without `TYPESAFE_API_KEY` every AI feature uses its manual fallback: the review queue orders by deterministic severity then age, and `search_catalog` uses a keyword match. Nothing else changes. With a key, an admin turns AI Assist on under **Settings → AI**; the key is yours, so TypeSafe bills you and no CheckRail budget applies. For an AI that reviews your setup, connect your own AI tool to the CheckRail MCP Server.

### Admin

| Variable | Description |
|----------|-------------|
| `NEXT_PUBLIC_API_URL` | Public API URL (browser fetch target) |

### Gateway (optional, `apps/gateway/.env`)

| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | Same Postgres as API |
| `DEVICE_JWT_SECRET` | Same as API |
| `API_URL` | Internal API URL for event emit |
| `PORT` | Default `3002` |
| `GATEWAY_ALLOW_LOOPBACK_UPSTREAMS` | `1` lets bundles point upstreams at the gateway's own loopback; keep `0` |
| `GATEWAY_URL` | Public **HTTPS** gateway URL, same value as on the API. Enables the Org endpoint for hosted AI tools |
| `MCP_OAUTH_ISSUER` | The API's issuer, `{BETTER_AUTH_URL}/oauth/mcp`. Required with `GATEWAY_URL` |
| `CHECKRAIL_CREDENTIAL_KEK` | Same value as on the API (the gateway reads and refreshes linked-account tokens) |
| `ADMIN_ORIGIN` | Admin UI origin, used in "link your account" links |
| `TRUSTED_PROXY_HOPS` | Reverse proxies in front of the gateway that append to `X-Forwarded-For` (default `1`; `0` if clients reach it directly). Rate limits key on the resulting client IP. An integer from 0 to 5; anything else stops the gateway at boot |
| `GATEWAY_UNAUTH_IP_RPM` | Failed sign-ins per client address per minute (default `120`). Expired tokens are not counted. Past the limit, requests with no usable credential get `429`; valid credentials are still served |
| `GATEWAY_EXPIRED_IP_RPM` | Expired tokens per client address per minute (default 10 × `GATEWAY_UNAUTH_IP_RPM`). Past it, expired tokens get `401` without further checks, so clients still refresh |
| `GATEWAY_METADATA_IP_RPM` | OAuth protected-resource metadata reads per address per minute (default `120`) |
| `GATEWAY_PRINCIPAL_RPM` | MCP requests per Member per minute (default `600`) |
| `GATEWAY_ORG_RPM` | MCP requests per org per minute (default `3000`) |
| `GATEWAY_TUNNEL_UPGRADE_IP_RPM` | Device tunnel connects per address per minute (default `300`) |
| `GATEWAY_MAX_TOOLS_PER_UPSTREAM` | Allowed tools served per upstream server (default `500`); the rest are left out of `tools/list` |

### Desktop agent (build time)

| Variable | Description |
|----------|-------------|
| `AGENT_MODE` | `prod` for the build you distribute |
| `CHECKRAIL_PROD_API_URL` | Your public API URL, compiled in |
| `CHECKRAIL_PROD_GATEWAY_URL` | Your public gateway URL, compiled in |

See [Build your own desktop agent](#build-your-own-desktop-agent).

---

## Deployment options

> **Just kicking the tires locally?** Run `./deploy/self-hosted/try-local.sh` for a one-command localhost stack (Admin `:3000`, API `:3001`, Gateway `:3002`, Mailpit `:8025`) with auto-generated local secrets and a 1-click admin sign-in link. **Local evaluation only** — never expose it to a network; use the production Compose setup below for real deployments.

### A. Docker Compose (reference)

Template: [deploy/self-hosted/docker-compose.yml](../deploy/self-hosted/docker-compose.yml)

Production images: `apps/api/Dockerfile`, `apps/admin/Dockerfile`, `apps/gateway/Dockerfile`, and the optional `apps/connector-host/Dockerfile` (build context = repo root).

```bash
cd deploy/self-hosted
cp .env.example .env
# Fill secrets:
#   POSTGRES_PASSWORD:                      openssl rand -hex 32   (avoids '/' and '+' in DSNs)
#   BETTER_AUTH_SECRET / DEVICE_JWT_SECRET: openssl rand -base64 32
#   MCP_OAUTH_PRIVATE_KEY:                  openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt | awk '{printf "%s\\n", $0}'
#   MCP_OAUTH_KID:                          e.g. self-hosted-mcp-es256-1
# Fill public URLs (BETTER_AUTH_URL, ADMIN_ORIGIN, NEXT_PUBLIC_API_URL),
# CHECKRAIL_ORG_SLUG, and pin CHECKRAIL_VERSION to an explicit release tag (e.g. v0.1.0)
# rather than floating :latest (to pin immutable per-service digests, override each service's
# `image: ghcr.io/.../<svc>@sha256:...` in a Compose override file). Never run with empty or
# example auth secrets.

docker compose build
docker compose up -d
```

Published ports (`3000`–`3003`) bind to `${BIND_ADDR:-127.0.0.1}` by default so Docker does not bypass host firewalls (such as UFW) or let callers reach the API/gateway directly and spoof `X-Forwarded-For`. Terminate TLS at a reverse proxy on the host (or override `BIND_ADDR` only on a private VPC interface).

**First boot:**

1. **Postgres** becomes healthy; **API** entrypoint runs `prisma migrate deploy` then starts (creates or updates the org for `CHECKRAIL_ORG_SLUG`).
2. **Gateway** starts after API health check (org default `local_proxy`; the gateway serves `POST /{mcpServerId}`, org from the device token).
3. **Admin** serves the standalone Next.js build (`NEXT_PUBLIC_API_URL` baked at image build time — rebuild admin if the public API URL changes).

**First org admin** (after sign-up at Admin UI):

```bash
docker compose exec api node --import tsx scripts/bootstrap-self-hosted-admin.ts admin@yourcompany.com
```

**Manual migrate** (if you disable the API entrypoint migrate or run one-off):

```bash
docker compose exec api node node_modules/prisma/build/index.js migrate deploy --config apps/api/prisma.config.ts
```

**Rebuild admin** when `NEXT_PUBLIC_API_URL` changes:

```bash
docker compose build --build-arg NEXT_PUBLIC_API_URL=https://api.example.com admin
docker compose up -d admin
```

### B. Manual / systemd (dev or custom)

```bash
# Infra
docker compose up -d   # repo root — Postgres on :5433

# API
cp apps/api/.env.example apps/api/.env
# Set DEPLOYMENT_MODE=self_hosted, CHECKRAIL_ORG_SLUG, public URLs

npm install
npm -w @checkrail-ai/api run db:deploy
npm -w @checkrail-ai/api run start

# Admin (separate terminal)
NEXT_PUBLIC_API_URL=https://api.yourcompany.com npm -w @checkrail-ai/admin run start

# Gateway (optional)
npm -w @checkrail-ai/gateway run start
```

### C. Kubernetes / Helm

No Helm chart is shipped. Map the same env vars and services from the compose file. Run migrations as a Job before rolling the API Deployment.

---

## Build your own desktop agent

CheckRail's signed agent builds point at CheckRail's cloud. A self-hosted install needs its own build: the prod agent compiles its API and gateway URLs in, so employees cannot point it somewhere else.

You need a Mac to build the `.dmg` and a Windows machine (or runner) for the `.msi`, Node 24 with npm 12.2.0, Rust stable, and, to distribute it, your own signing identity: an Apple Developer ID (signing **and** notarisation) and a Windows code-signing certificate. [docs/desktop/code-signing.md](./desktop/code-signing.md) has the steps; [.github/workflows/desktop.yml](../.github/workflows/desktop.yml) is a working CI version of the same build.

```bash
npm ci
npm run desktop:prepare-sidecar        # pinned Node runtime the agent ships with
cd apps/desktop
AGENT_MODE=prod \
CHECKRAIL_PROD_API_URL=https://api.checkrail.yourcompany.com \
CHECKRAIL_PROD_GATEWAY_URL=https://gateway.checkrail.yourcompany.com \
  npx tauri build --bundles dmg         # Windows: --bundles msi
```

Output lands in `apps/desktop/src-tauri/target/release/bundle/`. Set the signing identity in the environment as the code-signing runbook describes, and notarise the DMG before you distribute it; macOS blocks an un-notarised app.

- **Rebuild** when your public API or gateway URL changes, and for each CheckRail release you upgrade to.
- **Bundle identifier:** `ai.checkrail.agent` in `apps/desktop/src-tauri/tauri.conf.json`. Change it if your MDM or signing policy needs your own; agent state (`~/.checkrail/`) and keychain entries (`checkrail.{org}`) do not depend on it.
- **Name:** "CheckRail" is a trademark. You may keep "CheckRail Agent" for an unmodified build used inside your organization; rename a modified build, or one you distribute outside it.

---

## Network and TLS

| Path | Direction | Purpose |
|------|-----------|---------|
| Admin → API | Inbound to API | Session cookies, REST |
| Desktop → API | Inbound to API | OAuth PKCE, sync, inventory |
| Desktop → Gateway | Inbound to gateway | MCP `local_proxy` traffic |
| API → git / npm | Outbound | SkillPack git/registry ingest |
| API → MCP upstreams | Outbound | Org-configured MCP servers |
| API → `api.github.com` | Outbound | [Update check](#update-check), at most once a day; optional |

Terminate TLS at your ingress. Set `BETTER_AUTH_URL`, `ADMIN_ORIGIN`, and `NEXT_PUBLIC_API_URL` to the **public HTTPS** URLs, not internal service names.

**Hosted AI tools (claude.ai, ChatGPT, Gemini Enterprise, Copilot).** They call the gateway's Org endpoint (`{GATEWAY_URL}/org/{orgSlug}/mcp`) from the vendor's cloud, not from the employee's laptop, so the gateway **and** the API (which hosts the OAuth sign-in) must be reachable from the public internet over HTTPS with a publicly trusted certificate ([ADR-0019](./adr/0019-org-endpoint-for-hosted-agent-clients.md)). claude.ai calls come from `160.79.104.0/21`; if you allowlist ingress, allow that range for both hosts. Other vendors do not publish fixed ranges. Customers who only use the desktop agent can keep the gateway internal and leave `GATEWAY_URL` unset.

---

## Credential broker key

MCP servers with `auth: { type: oauth }` (GitHub, Atlassian, Slack, …) act as each member in that service. CheckRail is the OAuth client: a member links their account once on **Linked accounts**, and the gateway injects a fresh access token on every call ([ADR-0020](./adr/0020-upstream-credential-broker.md)). Those tokens are the one secret CheckRail stores. Static secrets (`${KEYCHAIN:…}`) still never leave the laptop.

- **Envelope encryption.** Each organization has a random 256-bit data key; tokens and OAuth client secrets are sealed with it (AES-256-GCM, bound to org, member, app and token type). The data key is stored wrapped by `CHECKRAIL_CREDENTIAL_KEK`, a key **you** hold. Only the API (which writes on link) and the gateway (which reads and refreshes) have it.
- **Generate** with `openssl rand -base64 32` and set the same value on the API and the gateway. Keep it out of the database backup's storage location.
- **Losing the key** makes stored tokens unreadable: members link again. **Rotating** is not automated yet; replacing the key has the same effect.
- **Egress.** The API (discovery, code exchange, revocation) and the gateway (refresh, MCP calls) call the provider directly, through the same SSRF guard as upstream MCP traffic. Allow outbound HTTPS to the providers you use.
- **Offboarding.** Deactivating a member revokes every linked account at the provider (RFC 7009 where offered) and deletes it.

## Blob storage

**Development / small installs:** `BLOB_BACKEND=local` with a persistent volume.

**Production (default for our cloud):** `BLOB_BACKEND=postgres` — archives live in the `blob` table, so your Postgres backups cover them and there is no extra service. See [ADR-0018](./adr/0018-skill-pack-blobs-in-postgres.md).

**Large catalogs:** `BLOB_BACKEND=s3` with managed S3-compatible storage (AWS S3, Cloudflare R2):

```env
BLOB_BACKEND=s3
BLOB_S3_BUCKET=checkrail-skill-packs
BLOB_S3_REGION=auto
BLOB_S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com
BLOB_S3_ACCESS_KEY_ID=...
BLOB_S3_SECRET_ACCESS_KEY=...
```

SkillPack download URLs are signed by the API; blobs never need public ACLs.

---

## Update check

When an admin opens the console, the API asks GitHub for the list of CheckRail releases, at most once a day, and shows a newer one in the sidebar. A release with a security fix also shows under **Needs you** on Home. The server never updates itself.

- **What is sent:** a plain request to `https://api.github.com/repos/CheckRail-AI/checkrail/releases` with the user agent `CheckRail`. No version, organization or install ID. GitHub sees your server's IP address; CheckRail sees nothing.
- **Turn it off** under **Settings → General → Check for new versions**. You then won't hear about security fixes in the console; watch the releases on GitHub instead.
- **Where the switch is saved:** `config.yaml` in `BLOB_LOCAL_ROOT`, whichever `BLOB_BACKEND` you use. The Compose stack keeps that folder in its `blobs` volume. Without a persistent volume there, the switch goes back to on when the container is replaced; with several API copies, they need to share it.
- **Set it before the first start, or manage it yourself:** put the file there with the line below. If the API cannot write to it, the console shows the switch locked. An edit counts at once. If the file cannot be read, the check stays off.

```yaml
updateCheck: false
```

No network access to GitHub is fine: the console just shows no notice.

---

## Upgrades

1. Backup Postgres and blob storage.
2. Read the [release notes](https://github.com/CheckRail-AI/checkrail/releases) of every release you are moving past, "Breaking changes" first. Then deploy the new API/Admin/Gateway images or binaries. With Docker Compose, set `CHECKRAIL_VERSION` in `deploy/self-hosted/.env` to the new tag and run:

```bash
docker compose pull && docker compose up -d
```

   Add `--profile connectors` after `docker compose`, both times, if you run hosted connectors. If you build the images yourself, check out the release tag and run `docker compose build` instead of `pull`.
3. Run migrations (automatic on API container start via `docker-entrypoint.sh`; or manually):

```bash
docker compose exec api node node_modules/prisma/build/index.js migrate deploy --config apps/api/prisma.config.ts
```
4. Restart services.
5. Confirm `/health` and Admin login. In the console, open the account menu, then **About CheckRail**: the console, API and gateway should all show the new version.
6. Spot-check desktop sync on one device.
7. Rebuild and redistribute the desktop agent for the new release ([build it](#build-your-own-desktop-agent)). **Devices** marks every laptop whose agent is older than the server, and the agent tells its user. A build can also [update itself](./desktop/code-signing.md#agent-updates).

**Better Auth `/api/auth/organization/create`:** answers 404 over HTTP in every environment, including dev with `CHECKRAIL_OPEN_SIGNUP=1`. Create orgs from the console sign-up (`POST /v1/signup/organization`) or the operator API (`POST /v1/operator/organizations`); the repo's seed and smoke scripts already do.

**SkillPack git import limits:** git, registry and marketplace imports accept `https://` URLs on port 443 only. Each org runs one git import at a time (`SKILL_PACK_MAX_CONCURRENT_CLONES_PER_ORG`, default 1), and each API process runs 4 at once (`SKILL_PACK_MAX_CONCURRENT_CLONES`), one of them kept for marketplace installs. A second request answers right away with "try again shortly"; it is not queued. One 60 s deadline covers the clone and the import that follows. A checkout is capped at `SKILL_PACK_MAX_CLONE_BYTES` (default 4 × `SKILL_PACK_MAX_BYTES`, at least 100 MB, so 200 MB), and the pack itself at `SKILL_PACK_MAX_FILES` (500) and `SKILL_PACK_MAX_BYTES` (50 MB). A repository with two names in one folder that differ only by case or Unicode normalization is refused, as zip uploads already were. Nothing to configure; raise the caps with those env vars if imports of large repositories are refused.

**Public https ports are kept:** `BETTER_AUTH_URL`, `GATEWAY_URL`, `CONNECTOR_HOST_URL` and `ADMIN_ORIGIN` keep an explicit https port (for example `https://checkrail.example:8443`). Only `:443` and the container ports 3000–3003 are dropped. If one of these URLs carries any other https port, the MCP OAuth issuer default (`${BETTER_AUTH_URL}/oauth/mcp`), the Better Auth base URL and the origin desktop agents compare SkillPack downloads against now include that port; desktop agents keep working only if their API URL includes it too.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| `Missing required env var CHECKRAIL_ORG_SLUG` | `DEPLOYMENT_MODE=self_hosted` with no slug | Set `CHECKRAIL_ORG_SLUG` |
| `CHECKRAIL_ORG_SLUG must be …` | Uppercase, spaces or other characters | Use lowercase letters, digits and hyphens |
| API exits on start with `CHECKRAIL_LICENSE is no longer read` | `CHECKRAIL_LICENSE` is set | Remove it and set `CHECKRAIL_ORG_SLUG` |
| Admin login works but “no organization” | User not a Member | Run `bootstrap-self-hosted-admin.ts` |
| CORS errors | `ADMIN_ORIGIN` mismatch | Must exactly match browser origin |
| Desktop signs in to CheckRail's cloud, not yours | Agent built without your URLs, or a CheckRail download | [Build your own agent](#build-your-own-desktop-agent) with `AGENT_MODE=prod` and both `CHECKRAIL_PROD_*` URLs |
| SkillPack publish fails | Blob path permissions or S3 creds | Check `BLOB_*` and disk |

**Logs:** API prints `[self-hosted] serving org …: no license, no seat limit` on successful boot.

**Verify boot locally** (needs the dev Postgres on :5433):

```bash
cd apps/api && node --import tsx --test test/self-hosted-boot.test.ts
```

---

## Security checklist

- [ ] Unique `BETTER_AUTH_SECRET`, `DEVICE_JWT_SECRET` (≥32 bytes random), hex `POSTGRES_PASSWORD`, and dedicated ES256 `MCP_OAUTH_PRIVATE_KEY` + `MCP_OAUTH_KID`
- [ ] `CHECKRAIL_VERSION` pinned to an explicit release tag (e.g. `v0.1.0`) rather than floating `:latest` (and, for digest pinning, per-service `image: ghcr.io/.../<svc>@sha256:...` entries in a Compose override file)
- [ ] Services bound to `127.0.0.1` (`BIND_ADDR=127.0.0.1`) behind a TLS-terminating reverse proxy with `TRUSTED_PROXY_HOPS` matching your ingress hop count on both API and gateway
- [ ] TLS on all public endpoints
- [ ] Postgres not exposed to the internet
- [ ] Desktop agent built with your URLs, signed and notarised with your own identity
- [ ] SSO configured before wide employee rollout ([settings SSO](../apps/admin/src/app/%28dashboard%29/settings/sso/page.tsx))
- [ ] Blob bucket private; only signed download URLs
- [ ] Gateway SSRF protections enabled (default in `apps/gateway`)

---

## Quick reference

```bash
# .env
CHECKRAIL_ORG_SLUG=acme-corp

# First time
docker compose -f deploy/self-hosted/docker-compose.yml build
docker compose -f deploy/self-hosted/docker-compose.yml up -d
# Admin UI: sign up first admin
docker compose -f deploy/self-hosted/docker-compose.yml exec api node --import tsx scripts/bootstrap-self-hosted-admin.ts admin@company.com

# Desktop: build your own (see above), then employees sign in with their company account
AGENT_MODE=prod CHECKRAIL_PROD_API_URL=https://api.company.com CHECKRAIL_PROD_GATEWAY_URL=https://gateway.company.com \
  npx tauri build
```
