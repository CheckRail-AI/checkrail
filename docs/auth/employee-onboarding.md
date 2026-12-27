# Employee authentication and onboarding

How a company with **~100 employees** gets every person from **install → sign-in → managed MCP/skills synced**.

Uses **Better Auth** in `apps/api` — not WorkOS.

## Concepts (see [CONTEXT.md](../../CONTEXT.md))

| Term | Meaning |
|------|---------|
| **Organization** | The customer tenant (e.g. Acme Corp) |
| **Member** | A user who belongs to the Organization (Better Auth `member` row) |
| **Team** | Subgroup inside an Organization (engineering, sales) — used for bundle assignment |
| **Device** | Our product row: desktop agent bound to a Member after login |

**Member** is the join between a human and an Organization. **User** without membership cannot sync bundles.

---

## End-to-end flow (happy path)

```mermaid
sequenceDiagram
  participant Admin as IT_Admin
  participant Web as Admin_Web
  participant Auth as Better_Auth_API
  participant IdP as Company_IdP
  participant Emp as Employee
  participant App as Desktop_Agent

  Admin->>Web: Create org / become owner
  Admin->>Web: Configure SSO
  Admin->>Web: Build bundles, choose teams, go live
  Emp->>App: Install desktop app
  Emp->>App: Sign in with Acme Corp
  App->>Auth: Open browser PKCE login
  Auth->>IdP: SAML/OIDC if configured
  IdP-->>Auth: Assertion
  Auth-->>App: Callback tokens
  App->>Auth: Register device + consent
  loop Every poll interval
    App->>Auth: GET sync assignments
    App->>App: Apply managed MCP/skills
  end
```

---

## Phase A — Organization bootstrap (admin, once)

1. **First admin** gets in one of two ways:
   - **Cloud:** the platform operator provisions the Organization (**Operator → Organizations → Provision org**). That creates an `owner` invitation for the first admin, emailed when SMTP is configured and always shown on the org page to copy.
   - **Self-hosted:** the API creates the Organization named by `CHECKRAIL_ORG_SLUG` on boot; the IT admin signs up as the install's first account and runs `bootstrap-self-hosted-admin.ts` ([self-hosting](../self-hosting.md)).

   Otherwise sign-up is invite-only, unless a cloud deployment turns on self-serve sign-up (`CHECKRAIL_SELF_SERVE_SIGNUP=1`, which needs SMTP): then anyone who confirms their email can create an Organization.
2. Admin is **owner** `Member` with product roles derived from the Better Auth org role and `ProductRoleAssignment` rows:
   - `owner` / `admin` → product `admin`
   - custom → `security`, `editor` (stored as `ProductRoleAssignment` rows; see `apps/api/src/middleware/session.ts`)
3. Admin configures **SSO** (recommended for 100 seats):
   - Register SAML/OIDC provider linked to `organizationId`
   - Domain `acme.com` → auto-join Organization on first SSO login (`organizationProvisioning`)
4. **SCIM is not implemented**. Deprovision today means deactivating the Member (`member.active = false`), by hand or via the API.
5. An editor builds a **Bundle** in Admin → Bundles → New bundle: picks skills and connectors, chooses which **Teams** get it, and sends it for security review.
6. Once it is approved, an admin clicks **Go live**, which publishes it and creates its **SyncAssignments** in one step ([ADR-0033](../adr/0033-one-flow-for-bundles.md)).

---

## Phase B — Getting 100 employees into the Organization

**SSO JIT (B1)** is the primary documented path. **Bulk invite (B2)** also works, for example before SSO is configured. **SCIM (B3) is not implemented.**

Two supported channels today (they can be combined):

### B1 — SSO just-in-time (JIT) — recommended default

| Step | What happens |
|------|----------------|
| 1 | IdP is source of truth; no pre-created rows required |
| 2 | Employee opens desktop app → **Sign in with SSO** |
| 3 | Enters `jane@acme.com` → redirected to Okta/Azure AD |
| 4 | Better Auth `provisionUser` + `organizationProvisioning` creates **User** + **Member** |
| 5 | Device registers; sync begins on next poll |

**Requirement:** Email domain (or IdP connection) must map to exactly one Organization.

### B2 — Email invitations (no IdP yet)

| Step | What happens |
|------|----------------|
| 1 | Admin uploads CSV or uses UI: 100 emails + default Team |
| 2 | Each invitation is emailed when SMTP is configured; otherwise the admin copies links from **People → Invitations**. Links last 7 days; **Resend** / **Revoke** per row |
| 3 | Employee accepts invite: **Join** (the invite link signs a new invitee in; no password), Google, or on an SSO domain continues with SSO |
| 4 | Employee installs desktop app → signs in with same email |
| 5 | Device registers |

Useful before SSO is configured.

### B3 — SCIM provisioning (not implemented)

> **Not built.** This describes what SCIM would do if it is built. Nothing below exists today, and no `/scim` endpoint is served.

| Step | What happens |
|------|----------------|
| 1 | IT configures SCIM endpoint from Better Auth in Okta/Entra |
| 2 | IdP pushes 100 users → **Member** rows appear as `active` |
| 3 | IdP groups map to **Teams** (app hook or SCIM group mapping) |
| 4 | Employees install app → SSO login (no invite email needed) |
| 5 | Deprovision in IdP → `member.active = false` → device tokens revoked on next API call |


---

## Phase C — Desktop app authentication (technical)

Better Auth sessions are cookie-based for the **web admin**. The **desktop agent** uses **OAuth 2.0 PKCE** with a custom public client and a loopback callback.

### Recommended: browser PKCE + loopback

```
1. Desktop: generate code_verifier + state
2. Desktop: open system browser →
   https://auth.api.example.com/device/authorize
     ?client_id=desktop
     &code_challenge=...
   (no org: the desktop asks for nothing up front)
3. User enters their email; a domain with an SSO provider goes to the IdP, any
   other email gets a one-time sign-in link by email (Better Auth magic link), or
   they use Google. CheckRail has no passwords.
   The org is the Member's own: one active membership is used as is, several
   show a picker. User confirms "Continue as {email}"; that form POSTs
   /device/authorize from the API's own Origin. A browser session alone never issues a code, so another local
   program cannot open this URL and collect a token for the signed-in user.
4. Browser redirects → http://127.0.0.1:{port}/callback?code=...
5. Desktop: POST /oauth/token → access_token + refresh_token
6. Desktop: store refresh_token in OS keychain (separate from MCP secrets namespace)
7. Desktop: POST /v1/devices/register  Authorization: Bearer ...
```

### Token lifecycle

| Token | Storage | Lifetime |
|-------|---------|----------|
| Refresh token | OS keychain | Long (rotating refresh) |
| Access token | Memory | Short (~15 min) |
| Device id | Agent state + API | Until revoked |

On `member.active = false` or device revocation: the device APIs return `401` and a token refresh returns `403 access_revoked` → CheckRail Agent shows "Access revoked" and stops sync. A refresh that returns `400 invalid_grant` (expired, or a replayed token) only signs it out.

### Sign-in UX copy

- Email first: one **Email** field and **Continue**. The email's domain picks the SSO provider (Better Auth `POST /api/auth/sign-in/sso` with `email`) and the browser goes to the IdP with the email as `login_hint`.
- No provider for the domain: CheckRail emails a 15-minute, single-use sign-in link, and never says whether the address has an account. **Check your email** then replaces the form: the address, the spam-folder hint, **Resend link** (after 30 seconds) and **Use a different email**. It is the same on `/login`, `/signup`, invitations, and the API-hosted page that CheckRail Agent and AI tools open. CheckRail Agent waits 20 minutes for the browser, longer than the link lives. **Continue with Google** is there when the platform has a Google client.
- No passwords anywhere (CheckRail stores none to leak or reset). Without SMTP, an org admin issues a one-hour link from **People → Members → Sign-in link** (plain Members whose only org is theirs) and passes it on like an invite link; the platform operator does for anyone; whoever has database access runs `scripts/sign-in-link.ts <email>` (the break-glass path, also for an owner on an SSO domain whose IdP is down).

---

## Phase D — After login: bundles and MCP/skills

1. **Consent screen** (employer-managed device) — must complete before first sync.
2. **Poll** `GET /v1/devices/me/sync`:
   - Resolve Member's **Teams**
   - Merge all applicable **SyncAssignments** (priority rules: `apps/api/test/sync-assignments.test.ts`)
   - Return published MCP manifests + `skillPackDownloads[]` + `org.proxyMode`
3. **Renderer** applies MCP config to managed tool paths.
4. **SkillPack installer** downloads archives (if hash changed), verifies, materializes trees.
5. **Proxy**: all org MCP routed per `proxyMode`.
6. **Inventory** snapshot uploaded same poll.

Employee does **not** pick bundles — assignment is entirely admin-driven by Team membership.

---

## Example rollout checklist

| # | Task | Owner |
|---|------|-------|
| 1 | Create Organization + SSO in admin | IT |
| 2 | Test SSO with 2 users | IT |
| 3 | Build a baseline Bundle (GitHub connector + skills) for all members or the largest Team, and review it | Security |
| 4 | Put it live | IT |
| 5 | Distribute desktop installer (MDM or internal wiki) | IT |
| 6 | Communicate: agent manages AI tooling on company laptops | IT |
| 7 | Monitor admin **Devices** dashboard for adoption % | IT |
| 8 | Review **MCP usage** after 1 week (admin **Activity**) | Security |

---

## Data model changes (auth-related)

```
User          — Better Auth user
Member        — organizationId, userId, role, active
ProductRoleAssignment — memberId, role (security, editor, admin)
Team          — organizationId, name, slug
TeamMember    — teamId, memberId
Device        — memberId, orgId, agentVersion, lastSeenAt, consentAt
Invitation    — Better Auth managed (invite flow)
SsoProvider   — Better Auth SSO plugin
```

`Member` has no `metadata` or `externalId` column. SCIM correlation would need a nullable `externalId` with `@@unique([organizationId, externalId])`.
