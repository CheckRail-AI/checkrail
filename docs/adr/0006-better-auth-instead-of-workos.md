# Better Auth instead of WorkOS for identity

We use **Better Auth** (self-hosted in our API) with the **organization**, **SSO** (`@better-auth/sso`), and optionally **SCIM** (`@better-auth/scim`) plugins instead of WorkOS. This avoids per-MAU vendor cost at 100+ seats while keeping SAML/OIDC and org-scoped multi-tenancy in our Postgres database.

**Trade-off:** We own auth infrastructure, security patches, and SSO/SCIM edge cases. WorkOS-style "drop-in enterprise" UX moves to Better Auth's organization enterprise dashboard + our admin UI.

**Considered:** WorkOS (rejected for cost at scale). Clerk Organizations + Enterprise (rejected — similar cost profile). Auth0 (rejected — heavier ops).

**Amended by [ADR-0029](./0029-passwordless-sign-in.md):** no passwords; people sign in with email links, Google or SSO.
