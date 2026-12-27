# @checkrail-ai/api — control plane

Multi-tenant REST API: Better Auth (organization + teams + SSO), product RBAC,
desktop OAuth PKCE, device registration/sync, bundle security-review workflow,
and metadata-only invocation telemetry ingest.

## Run locally

```bash
docker compose up -d                      # repo root: Postgres 17 on :5433
cp apps/api/.env.example apps/api/.env
npm install
npm -w @checkrail-ai/api run db:migrate
npm -w @checkrail-ai/api run start      # http://localhost:3001
```

End-to-end check (auth → roles → review workflow → PKCE → device → telemetry → offboarding):

```bash
./scripts/smoke-core-flow.sh
```

Stable local dev credentials for running the desktop agent locally (`npm -w @checkrail-ai/desktop run tauri dev`):

```bash
./scripts/seed-local-dev.sh
# or: npm run seed
```

Unit tests: `npm -w @checkrail-ai/api test`

## Layout

| Path | Purpose |
|------|---------|
| `src/auth.ts` | Better Auth instance (org + teams + SSO plugins, org-creation hooks) |
| `prisma/schema.prisma` | BA-generated tables + app tables (regen BA part: `npm run auth:generate`) |
| `src/middleware/session.ts` | BA session → Member + product roles (`editor` \| `security` \| `admin`) |
| `src/middleware/device.ts` | Device JWT auth + revocation/offboarding enforcement |
| `src/routes/device-oauth.ts` | `GET /device/authorize`, `POST /oauth/token` (PKCE S256, rotating refresh) |
| `src/routes/bundles.ts` `review.ts` | Bundle CRUD, versions (manifest-validated), review queue, publish |
| `src/routes/devices.ts` `events.ts` | Register, heartbeat, inventory, sync, invocation batch ingest |
| `src/routes/admin.ts` | Org settings, members, product roles, sync assignments, SSO register |
| `src/routes/invitations.ts` | Bulk CSV/JSON invites |
| `src/routes/skill-packs.ts`, `src/skill-pack-ingest/` | SkillPack upload, git and registry import, validation |
| `src/routes/connectors.ts`, `src/lib/connectors.ts` | Connectors (org MCP servers): access, sign-in setup, review |
| `src/routes/mcp-oauth.ts`, `src/lib/mcp-oauth.ts` | MCP OAuth authorization server for Agent Clients |
| `src/routes/agent-clients.ts`, `src/routes/mcp-grants.ts` | AI tool allowlist, requests and grants |
| `src/routes/linked-accounts.ts` | Member linked accounts (credential broker, with `packages/credential-broker`) |
| `src/routes/tool-policy.ts`, `src/routes/tool-catalog.ts` | Tool policy rules and captured tool catalogs |
| `src/routes/marketplace.ts`, `src/marketplace/catalog.ts` | Curated connector and skill catalog |
| `src/routes/checkrail-mcp.ts`, `src/mcp/` | CheckRail MCP Server (`/v1/mcp`) |
| `src/routes/analytics.ts`, `src/analytics/` | Activity (InvocationEvents) queries |
| `src/routes/operator.ts`, `src/routes/billing.ts` | Platform Operator console and cloud billing (cloud only) |

## Auth model cheat sheet

- **Web admin**: Better Auth session cookie (`/api/auth/*`). POSTs to BA routes need an `Origin` header.
- **Desktop agent**: public client `desktop`, PKCE S256, loopback redirect only.
  Access JWT 15 min (memory), rotating refresh 30 d (OS keychain, [ADR-0003](../../docs/adr/0003-secrets-in-device-keychain-only.md)).
- **Offboarding**: `PATCH /v1/members/:id/active {"active": false}` → device tokens revoked: refresh 403 `access_revoked` + device APIs 401.
- Walkthrough: [`scripts/smoke-core-flow.sh`](../../scripts/smoke-core-flow.sh) runs the whole flow with curl; [employee-onboarding.md](../../docs/auth/employee-onboarding.md) explains it
