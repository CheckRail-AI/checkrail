# Testing guide

How to verify the CheckRail Platform locally. This page covers setup, seed credentials, what touches your machine, running the tests, troubleshooting and the pre-PR checklist.

---

## Prerequisites


| Tool         | Used for                                  |
| ------------ | ----------------------------------------- |
| Node.js 24   | API, admin, adapters, desktop engine      |
| npm 12.2.0   | `npm i -g npm@12.2.0` (Node 24 ships 11)  |
| Docker       | Postgres + Mailpit (`docker compose up -d`) |
| Rust stable  | Desktop agent (`tauri dev`, `cargo test`) |
| `jq`, `curl` | Smoke scripts                             |
| `zip`        | SkillPack seed (`seed:skill-pack`)        |


```bash
npm install
npm run dev          # Postgres + migrations + API + Admin + desktop (see below)
npm run seed         # once, after API is up
```

**Install policy** ([.npmrc](./.npmrc)): npm resolves only versions published 3+ days
ago, and a dependency's install script runs only if `allowScripts` in
[package.json](./package.json) approves it. Approvals are pinned to a version, so
bumping prisma, esbuild or workerd fails `npm install` / `npm ci` with
`ESTRICTALLOWSCRIPTS` until someone reviews the new script and runs
`npm approve-scripts <pkg>`. `npm install-scripts ls` lists what is pending.

Or manual bootstrap:

```bash
docker compose up -d
cp apps/api/.env.example apps/api/.env
printf 'MCP_OAUTH_PRIVATE_KEY="%s"\n' "$(openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt | awk '{printf "%s\\n", $0}')" >> apps/api/.env
npm -w @checkrail-ai/api run db:migrate
```

`docker compose up -d` also starts **Mailpit**, a dev-only mail catcher. The API
from `.env.example` sends invitations and sign-in links to it (SMTP `:1025`);
read them at **http://localhost:8025**. If your `apps/api/.env` lacks
`SMTP_*` or `CHECKRAIL_OPEN_SIGNUP=1`, copy those lines from `.env.example`,
or the seed and smoke scripts fail at sign-up with
`403 INVITATION_REQUIRED` (sign-up is invite-only).



### Dev servers (`npm run dev`)


| Script                        | What runs                                                                           |
| ----------------------------- | ----------------------------------------------------------------------------------- |
| `npm run dev`                 | Docker Postgres, `db:deploy`, then turbo: API (:3001), Admin (:3000), gateway (:3002), connector-host (:3003), desktop agent |
| `npm run dev:control`         | Same infra, but API (:3001) + Admin (:3000) + Gateway (:3002) only (no Rust/Tauri)  |
| `npm run dev:apps`            | Turbo only — use when Postgres is already up                                        |
| `./scripts/dev.sh --no-infra` | Same as `dev:apps` but accepts `--control`                                          |


On start, `scripts/dev.sh` (every script above except `dev:apps`) generates a P-256 `MCP_OAUTH_PRIVATE_KEY` in
`apps/api/.env` when that file exists and the variable is missing or empty. It never replaces an existing key.

First-time: run `npm run seed` in another terminal once API responds (or start with `npm run dev:control`, seed, then restart with full `npm run dev`).

### Local Docker evaluation (`deploy/self-hosted/try-local.sh`)

To test the published self-hosted Docker images locally without Node 24, TLS, or manual `.env` setup:

```bash
./deploy/self-hosted/try-local.sh          # boots Admin :3000, API :3001, Gateway :3002, Mailpit :8025 + prints 1-click sign-in link
./deploy/self-hosted/try-local.sh --down   # stops stack and removes local volumes + .env.try
```

Pass `MAILPIT_PORT=8026` if port `8025` is already occupied by the root dev `docker-compose.yml` Mailpit container. Uses [deploy/self-hosted/docker-compose.try.yml](./deploy/self-hosted/docker-compose.try.yml) (`NODE_ENV=development`, isolated compose project `checkrail-try`); production `deploy/self-hosted/docker-compose.yml` remains strict HTTPS-only.

---



## Default credentials (after `npm run seed`)

Seed is idempotent. Re-run anytime: `./scripts/seed-local-dev.sh` or `npm run seed`.

**No passwords in the UI.** CheckRail signs people in with an emailed link, Google, or SSO. To sign in as a seed user, enter the email on `/login` → **Continue with email** → open the **Sign in to CheckRail** email in Mailpit (http://localhost:8025) in the same browser. Or print a link: `npx tsx scripts/sign-in-link.ts admin@acme.local`. The password below is only for the seed and smoke scripts, which sign in over the API while `CHECKRAIL_OPEN_SIGNUP=1` keeps `/api/auth/sign-in/email` on (dev only).


| Role                   | Email                 | Password           | Use                                   |
| ---------------------- | --------------------- | ------------------ | ------------------------------------- |
| **Employee** (desktop) | `employee@acme.local` | `Sup3rSecret!Pass` | PKCE login in desktop agent           |
| **Admin**              | `admin@acme.local`    | same               | Admin UI, putting bundles live        |
| **Security reviewer**  | `security@acme.local` | same               | Approve review requests               |
| **Platform operator**  | `operator@platform.local` | same           | Vendor console: **Operator → Organizations** (`/operator/*`) |


| Setting                           | Default                                      |
| --------------------------------- | -------------------------------------------- |
| API                               | `http://localhost:3001`                      |
| Admin UI                          | `http://localhost:3000`                      |
| Organization slug (desktop login) | `acme-dev`                                   |
| Published bundle                  | `eng-baseline` → Cursor MCP `github` (stdio) |
| Who has it                        | `all_members`                                |
| Demo SkillPack                    | `demo-pack` (if `seed:skill-pack` succeeded) |


Override seed defaults:

```bash
SEED_PASSWORD=... ORG_SLUG=acme-test SEED_OPERATOR_EMAIL=ops@example.com ./scripts/seed-local-dev.sh
```

---



## What touches your real machine


| Path / store                         | Dev (`tauri dev`)                 | Release build   |
| ------------------------------------ | --------------------------------- | --------------- |
| `~/.cursor/mcp.json`                 | **No** — uses sandbox             | Yes (real home) |
| `~/.checkrail/sandbox-home/`          | Yes — fake employee home          | N/A             |
| `~/.checkrail/{org}/state/`           | Yes — agent metadata, backups     | Yes             |
| macOS Keychain `checkrail.{org_slug}` | Yes — refresh token + MCP secrets | Yes             |


**Dev builds** write managed Client Target configs under:

```text
~/.checkrail/sandbox-home/
  .cursor/mcp.json
  .cursor/skills/
  .claude.json / .claude/skills/
  .gemini/settings.json / .gemini/skills/
  Library/Application Support/Code/User/mcp.json   # macOS VS Code (Windows: %APPDATA%\Code\User\mcp.json)
  .copilot/mcp-config.json / .copilot/skills/
  .codex/config.toml
  .agents/skills/
```

On startup you should see:

```text
dev: managed AI tool configs use /Users/you/.checkrail/sandbox-home
```

Override sandbox location:

```bash
export CHECKRAIL_HOME=/tmp/fake-employee-home
export CHECKRAIL_ROOT=/tmp/checkrail-test     # agent state + default sandbox parent
npm -w @checkrail-ai/desktop run tauri dev
```

**Seed bundle requires a keychain secret** (`github_pat`). Until you save it in the desktop Secrets screen, apply is blocked and `Files applied` stays `0`.

---



## One-command bootstrap for manual testing

```bash
# Terminal 1 — API (`start` applies pending migrations first; `dev` does not)
npm -w @checkrail-ai/api run start

# Terminal 2 — seed (once per DB, or after wipe)
npm run seed

# Terminal 3 — admin (optional)
npm -w @checkrail-ai/admin run dev

# Terminal 4 — desktop agent
npm -w @checkrail-ai/desktop run tauri dev
```

---

## Automated tests

### Quick “run everything local”

```bash
npm test                              # packages — adapters, manifest, desktop-engine, inventory, governance
npm -w @checkrail-ai/api test         # API tests (Postgres)
npm -w @checkrail-ai/gateway test     # gateway (Postgres for test/database.test.ts)
npm -w @checkrail-ai/connector-host test
cd apps/desktop/src-tauri && cargo test
```

### Marketplace addresses

```bash
node scripts/check-catalog.mjs                # every vendor-hosted entry; or name some: ... linear notion
node --test scripts/check-catalog.test.mjs    # the script's own tests, no network
```

Asks each MCP server in `apps/api/src/marketplace/catalog.ts` to initialize. Needs Node 24 and internet access, but no `npm install`, keys or running stack.
A sign-in challenge counts as healthy. Timeouts, dropped connections, 429 and 5xx are tried three times over about a minute. It exits 1 and names each entry that failed, and why.
Entries served by connector-host are listed as not checked; `npm -w @checkrail-ai/connector-host test` covers those.
It does not sign in, so a pass does not prove that OAuth or the tools work: use **Test with your account** for that. Some vendors also answer 401 on any path, so a wrong path there can pass.
CI runs it daily, and on demand from **Actions → catalog → Run workflow**.

### Get started and Home, by hand

As `admin@acme.local`: on **Get started**, skip **Tell your team** (the total drops by one) and bring it back. On **Home**, use
**Hide guide** and the × on the welcome, reload (both stay hidden), then bring them back from **Customize**. Skips are the
org's; hiding is per Member, so another admin still sees the guide. The SSO step also ticks for a Google sign-in managed by the
Google Workspace of a verified company domain; that needs a real Google client, so `apps/api/test/signup.test.ts` covers it with a stored ID token.

### Terms and marketing emails, by hand

Hosted service only, and off with `CHECKRAIL_OPEN_SIGNUP=1`, so the seed, smoke and E2E scripts never meet it. Start the API with
`CHECKRAIL_OPEN_SIGNUP=0 CHECKRAIL_SELF_SERVE_SIGNUP=1` and sign up at `/signup`: **Name your organization** has a required Terms box and an
optional, unticked marketing box. Anyone who joins another way (invitation, Google, SSO, verified domain) gets **Before you start** once.
**Profile → Email from CheckRail** turns marketing emails on and off. Every answer is a new `userConsent` row.
`apps/api/test/consent.test.ts` covers the rules. When the published Terms or the marketing wording change, update the versions in
`apps/api/src/lib/consent.ts`.

### Version and About, by hand

Account menu (bottom of the sidebar, or top right on **My access**): **About CheckRail** shows the version, and opens a dialog with
the console, API and gateway versions. Stop the gateway and reopen it: that row says **Did not answer**. A dev server shows no commit;
start it with `GIT_SHA=$(git rev-parse HEAD)` to see one. The "different versions" warning appears only with
`DEPLOYMENT_MODE=self_hosted`. `apps/api/test/version.test.ts` and `apps/admin/test/version.test.ts` cover the logic.

### Update notice, by hand

Needs `DEPLOYMENT_MODE=self_hosted` and an admin. The notice only shows when GitHub has a newer release, so put an older version in the root
`version.txt` (don't commit it) and restart the API: **Update available** appears above **Settings** in the sidebar and opens the steps.
**Settings → General → Check for new versions** turns it off and writes `config.yaml` to `BLOB_LOCAL_ROOT` (`apps/api/.blobs` in dev).
Make that file read-only and reload: the switch is locked. `apps/api/test/updates.test.ts` covers the daily limit, what is sent, the
security and breaking flags, and the file.

### Outdated CheckRail Agents, by hand

Run the API with a root `version.txt` newer than the agent's `apps/desktop/src-tauri/Cargo.toml` (don't commit it), with one enrolled
laptop. After the next sync the agent says **CheckRail Agent is out of date**, and **Devices** shows **Outdated** next to its version.
To try the agent's own updater, build two versions with a throwaway key ([agent updates](./docs/desktop/code-signing.md#agent-updates)), give
them their own `identifier` and `CHECKRAIL_ROOT` so your installed agent is not touched, and serve `latest.json` locally. A `--debug` build
accepts `http://` addresses. Check that quitting installs the update, that **Restart now** comes back on the new version, and that a changed
file is refused. `cargo test` covers which notice shows; the download and install have no automated test.

### Bundles, by hand

The whole flow, with the seed users ([ADR-0033](./docs/adr/0033-one-flow-for-bundles.md)). `apps/admin/e2e/bundle-lifecycle.spec.ts` covers steps 1–3 and 6.

1. As `employee@acme.local` (editor): **Bundles → New bundle**. Name it, pick a skill and a connector from the Marketplace, **Continue**, choose **Engineering**, **Continue**, **Send for review**. Continue stays off until something is picked and somebody is chosen. A Marketplace connector shows a notice that it must be enabled before the bundle can go live.
2. As `security@acme.local`: **Review** shows who gets it, and offers **Approve** but no way to put it live.
3. As `admin@acme.local`: **Bundles** shows **Go live** on that row. The dialog has Engineering ticked already; one click publishes and assigns. An admin reviewing it can use **Approve & go live** instead.
4. **Change what’s in it** starts v2 from what people have now; they keep v1 until v2 goes live. **Go back to v1** puts the older version back.
5. **Change** next to *Who has it* names whoever would lose the bundle before you save.
6. **Take offline** removes it from everyone and remembers who had it.

### The same connector twice, by hand

`apps/admin/e2e/connector-copies.spec.ts` covers this with Brevo; it needs only the API and the seed.

1. As `admin@acme.local`: **Marketplace →** a service with a shared key, such as Brevo. Save a key.
2. Back in **Marketplace**, its tile has **Add another**. The name starts as “Brevo 2”; the id follows the name until you edit it, and an id in use is refused.
3. The copy’s credential form has the same labels as the first one. The tile then lists both connectors, each with its own key, access and tool policy.

### Smoke scripts (integration, no GUI)

Against a **running API** on `API` (default `http://localhost:3001`):


| Script                                    | Scope                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| `./scripts/smoke-core-flow.sh`               | Auth, RBAC, review workflow, PKCE, device register/sync, telemetry, offboarding             |
| `./scripts/smoke-sync-apply.sh`               | Team assignment, `mergedManifest`, desktop engine apply to **temp dir** (never touches `~/.cursor`) |
| `./scripts/smoke-local-proxy.sh`   | Local MCP proxy forwards `tools/call`, `InvocationEvent` read back via the analytics API    |
| `./scripts/smoke-cloud-gateway.sh` | Cloud gateway HTTP upstream + `proxyMode=cloud_gateway` events + tool catalog capture and one change, reviewed through the Changes tab's API (gateway on :3002) |
| `./scripts/smoke-connectors.sh` | Connectors: editor submits and the inbox enables, test with your account (auth none, then oauth: setup → not linked → tester links → tools), shared Basic-auth headers (wrong credential → `upstream_unauthorized`, right one → tools via a mock that requires the header, `MOCK_REQUIRE_AUTH`; value never returned; adding a second header keeps the first, removing it leaves the rest; editor cannot change the URL), Team grant without a Bundle, outsider sees nothing, grant removal, frozen fields, `connectorRef` validation, disable (gateway on :3002; the oauth steps need `CHECKRAIL_CREDENTIAL_KEK`) |
| `./scripts/smoke-tool-policy.sh` | Tool policy: a deny rule hides a connector's tool on the Org endpoint and refuses a direct call (`denied` in Activity), a Team exception restores it, `check` names the deciding rule, presets write ordinary rules (gateway on :3002) |
| `./scripts/smoke-activity.sh`               | Analytics APIs (summary, by-user, by-tool, unused-mcp, by-team, CSV) + editor 403           |
| `./scripts/smoke-skill-packs.sh`               | SkillPack upload → dependency detection → grouped review (child request, cascade approve, child decide 409) → publish → bundle closure rejection → bundle ref → device download hash verify |
| `./scripts/smoke-skills-over-mcp.sh` | Skills over MCP: publish + assign a SkillPack → nothing served while the setting is off → switch on → `skills/list`, `resources/read` (digest matches), `list_skills`, `read_skill` as a hosted AI tool → reads in Activity → unassign → `-32602` (gateway on :3002). `CONFORMANCE=1` adds the official MCP Skills scenarios |
| `./scripts/smoke-operator-billing.sh`               | Platform operator, seat limits, suspend, billing status                                       |
| `./scripts/smoke-mcp-server.sh`               | CheckRail MCP Server: seeded org, DCR → PKCE → token, write boundary, draft + submit (legacy confirm), agent audit, solo self-approval, publish CheckRail Admins |
| `./scripts/smoke-credential-broker.sh`    | Credential broker: admin OAuth app (discovery), connect tool error with link, state bound to member, link → brokered calls on Org endpoint + device path, offboarding revokes at the provider, unlink + unassign revoke, no values anywhere |
| `./scripts/smoke-agent-clients.sh`        | Agent Client allowlist: new-org defaults, Not approved page → request → Approve for Teams → Block, removal revokes grants, device-path client-token attribution (forged ignored), local_proxy event attribution, Usage client filter |
| `./scripts/smoke-org-endpoint.sh`         | Org endpoint, API + gateway: DCR → PKCE → `iss` → token → 401 challenge → aggregated `tools/list` (remote only, gaps in instructions) → `tools/call` → hosted InvocationEvent → per-server endpoint → cross-org / revoked grant / inactive member 401, active-member check, hosted vs loopback callbacks, admin-registered confidential client, no secrets in logs/audit |


```bash
npm -w @checkrail-ai/api run start
./scripts/smoke-core-flow.sh
./scripts/smoke-sync-apply.sh
./scripts/smoke-local-proxy.sh
./scripts/smoke-cloud-gateway.sh   # gateway on :3002
./scripts/smoke-skill-packs.sh
./scripts/smoke-skills-over-mcp.sh       # API + gateway on :3002; CONFORMANCE=1 for the official scenarios
./scripts/smoke-mcp-server.sh
./scripts/smoke-org-endpoint.sh          # API + gateway on :3002
./scripts/smoke-agent-clients.sh         # API + gateway on :3002
./scripts/smoke-credential-broker.sh     # + CHECKRAIL_CREDENTIAL_KEK on both, GATEWAY_ALLOW_LOOPBACK_UPSTREAMS=1 on the API
```

`smoke-sync-apply` / `smoke-local-proxy` / `smoke-cloud-gateway` create ephemeral org/users; safe to run alongside `acme-dev` seed.
Every smoke script signs users up directly, so the API needs `CHECKRAIL_OPEN_SIGNUP=1`
(set in `.env.example`); without it they stop at `403 INVITATION_REQUIRED`.
They also send `Origin: $API`, so `BETTER_AUTH_URL` must be the API URL they call (`http://localhost:3001`
by default). With `BETTER_AUTH_URL` on a tunnel, sign-up stops at `403 INVALID_ORIGIN`: Better Auth 1.7 checks
any `Origin` on sign-up and sign-in, even without a cookie. Start the API with `BETTER_AUTH_URL=http://localhost:3001 ADMIN_ORIGIN=http://localhost:3000` for the smoke run.
Cookie-authenticated `/v1` writes need `Origin` to equal the API's `ADMIN_ORIGIN` (403 otherwise) and
`content-type: application/json` (415 otherwise), even with no body; only an empty `DELETE` and the multipart
SkillPack upload skip the JSON type. The seed and smoke scripts, which also create their orgs through
`POST /v1/signup/organization` (the console's own sign-up route), send `$ADMIN_ORIGIN` (default
`http://localhost:3000`), so set `ADMIN_ORIGIN` for the script when the API uses another one. Better Auth's
`/api/auth/organization/create` answers 404 over HTTP in every environment, `CHECKRAIL_OPEN_SIGNUP` included.
With `CHECKRAIL_OPEN_SIGNUP=1` that route's per-IP cap is 1000 orgs an hour (10 otherwise), so a full smoke run fits.

#### Not against production

Keep the smoke scripts local. They sign users up directly, which needs
`CHECKRAIL_OPEN_SIGNUP=1`, and that must never be set on production. Each run also
leaves throwaway users and orgs behind (`task07-<ts>`, `task08-<ts>`, `task08cg-<ts>`,
all `@acme.com`); reset your local dev Postgres volume (`docker compose down -v && docker compose up -d`) whenever you want a clean slate.

---

## Troubleshooting

| Symptom                            | Likely cause                                    | Fix                                                                                          |
| ---------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `Files applied: 0`, Secrets screen | Missing `github_pat` in keychain                | Save secret in UI; or use bundle without `KEYCHAIN:` refs for smoke-only                     |
| Desktop engine fails in dev        | System Node 24 / `tsx` unavailable               | Run `npm install` at repo root; dev intentionally uses system Node                            |
| API `start` exits with `P3009`     | An earlier migration failed on this database    | Undo what it applied, then `npm -w @checkrail-ai/api exec -- prisma migrate resolve --rolled-back <name>` ([details](docs/migrations.md#when-a-migration-fails)) |
| Packaged build says sidecar missing | Pinned Node runtime was not prepared             | Run `npm run desktop:prepare-sidecar`, then rerun the Tauri build                             |
| `bundled desktop engine not found` (release) | Path mismatch / stale build — engine lives at `Resources/resources/desktop-engine.mjs` | Rebuild/reinstall agent; empty admin catalog is not the cause |
| Desktop can’t reach API            | Wrong `CHECKRAIL_API_URL`                          | Default `http://localhost:3001`                                                              |
| Seed fails “API not reachable”     | API not running                                 | `npm -w @checkrail-ai/api run start`                                                       |
| Seed or smoke script stops with 403 on a `/v1` write | API uses another `ADMIN_ORIGIN`      | Run the script with the same `ADMIN_ORIGIN` as `apps/api/.env`                               |
| Connector test or MCP token request answers 500 | No `MCP_OAUTH_PRIVATE_KEY` in `apps/api/.env` | Restart with `npm run dev:control`, which generates one                          |
| Admin login fails                  | Missing `Origin` / CORS                         | Admin must call API with cookies; use `localhost` URLs from seed                             |
| Real `~/.cursor` changed           | Release build or `CHECKRAIL_HOME` unset in release | Use `tauri dev` or set `CHECKRAIL_HOME`                                                         |
| Skill pack missing                 | `zip` missing or seed skipped                   | Install `zip`; `npm -w @checkrail-ai/api run seed:skill-pack`                              |
| Drift: `SecretMissing`             | Expected until keychain filled                  | Save secrets or ignore for MCP-only tests                                                    |
| macOS download says "damaged" or can't be opened | Gatekeeper quarantines unsigned web downloads | Drag the app to `/Applications` and run: `xattr -cr "/Applications/CheckRail Agent.app"` |

---

## Git hooks

`npm install` points `core.hooksPath` at [`.githooks/`](.githooks/) (root `prepare` script). `pre-commit` needs no Postgres; `pre-push` does, because most API tests and one gateway test file use it.

| Hook | Runs | Time |
|------|------|------|
| `pre-commit` | `npm run typecheck` | ~2s |
| `pre-push` | typecheck, `npm test`, API tests, gateway tests | ~20s |

- Skip once: `git commit --no-verify` / `git push --no-verify`. CI runs the same checks, so skipping only defers the failure.
- Pre-push API and gateway tests read `apps/api/.env` and `apps/gateway/.env`; copy each from its `.env.example` first.
- Pre-push needs a migrated Postgres at `DATABASE_URL`: `docker compose up -d`, then `npm -w @checkrail-ai/api run db:deploy`. After a schema change, run `db:generate` in both `@checkrail-ai/api` (Prisma 7 client) and `@checkrail-ai/database` (Prisma 8 contract). If the database refuses connections, the API tests fail and the push stops in about 15 seconds. A database that accepts connections but never answers takes about 2 minutes, because those tests wait for the timeout below.
- The API test script sets `--test-timeout=30000` and `--test-force-exit`, so a hung test fails and a server or socket left open cannot keep the push waiting. A leaked handle in a passing run is not reported.
- A GUI git client that fails with `npm: command not found` is not loading your shell's Node (nvm/fnm). Commit from a terminal, or make Node available on the client's PATH.

## Suggested pre-PR checklist

```bash
docker compose up -d
npm run typecheck                           # tsc --noEmit across packages + apps; expect 0 errors
npm test
npm -w @checkrail-ai/api test
npm -w @checkrail-ai/gateway test
npm -w @checkrail-ai/connector-host test
cd apps/desktop/src-tauri && cargo test
npm -w @checkrail-ai/admin run build      # when touching admin
npm -w @checkrail-ai/api run start &
./scripts/smoke-core-flow.sh
./scripts/smoke-sync-apply.sh
./scripts/smoke-local-proxy.sh
./scripts/smoke-cloud-gateway.sh   # gateway on :3002
# Packaged desktop / sidecar changes:
npm run desktop:prepare-sidecar && npm run desktop:bundle-engine
# Admin E2E:
npm run seed && RUN_E2E=1 npm -w @checkrail-ai/admin run test:e2e
# Desktop sync/apply / OAuth:
npm run seed && npm -w @checkrail-ai/desktop run tauri dev
```
