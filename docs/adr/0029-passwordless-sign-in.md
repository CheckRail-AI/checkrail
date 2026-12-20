# Passwordless sign-in: email links, Google, SSO; colleagues join by verified domain

Semantik stores no passwords. A person signs in one of three ways:

- **Company SSO**, for an email domain with a verified SSO provider (per org, unchanged). An address on such a domain can use nothing else.
- **Google**, one platform-wide OAuth client (`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`), no per-org setup.
- **An emailed sign-in link** (Better Auth `magicLink`): 15 minutes, single use, stored hashed.

Every way follows the same account rule as before: a new account needs a pending invitation to that address, the first account on an empty install, or self-serve sign-up. One gate enforces it, Better Auth's `user.validateUserInfo` (`checkSignIn` in `apps/api/src/lib/onboarding.ts`), which runs before a user is created, before Google is linked to an existing account by email, and on every Google sign-in. A sign-in link is never sent to an address that would be refused, and `/login` answers the same either way, so it does not reveal who has an account.

## Without email

Self-hosted installs may run without SMTP. There, nobody can ask for their own link; **an admin issues one** (People → Members → Sign-in link, one hour) and passes it on the way invite links are passed on today. The same refusals as the old admin-issued password reset apply: not for another admin, not for someone in another org, not on an SSO domain. A Platform Operator can issue one for anyone not on SSO. Whoever has database access runs `scripts/sign-in-link.ts`; that is the break-glass path, and how the first admin of an install without email gets in.

**An invite link signs a new invitee in**, as it did when it let them choose a password: the link was already the proof. It does not sign in an address that already has an account, so a leaked invite link never opens an existing account and that person's other orgs; they sign in first, then accept.

## Existing passwords

Password sign-in stops at this release. Existing accounts sign in with a link to the same address, or Google. `/api/auth/sign-in/email` stays only behind `CHECKRAIL_OPEN_SIGNUP=1`, the dev escape hatch the seed and smoke scripts use. The stored hashes are deleted in a later release: migrations are expand-only, and a rollback to a release without email links must still be able to sign people in.

## Colleagues join by verified domain

An org that has proved its company domain by DNS can turn on **auto-join**: anyone who signs in at that domain or a subdomain joins as a plain Member, without an invite, and the account is created if needed. Only a proved domain counts, so nobody can claim `gmail.com` or another company's domain. An email link proves the inbox. A Google sign-in counts only when the Workspace of that domain manages the account (the `hd` claim), because anyone can make a personal Google account on a work address. SSO domains keep SSO, which provisions its own Members.

It runs after the session is created (`databaseHooks.session.create.after` → `autoJoinOnSignIn`). The seat limit applies (ADR-0028): a full plan adds nobody, and they are told to ask their admin. Someone an admin deactivated is never re-added. It is off by default and adds people only: removing them when they leave the company needs SSO with SCIM.

## Consequences

- Semantik never handles a password reset or leaks a hash.
- Signing in depends on email (or Google, or SSO). An install without SMTP is workable, but every sign-in goes through an admin.
- Better Auth sessions last 7 days and refresh on use, so people ask for a link rarely.
