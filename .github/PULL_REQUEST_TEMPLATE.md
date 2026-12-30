## Summary

<!-- What changed and why? Use a Conventional Commit PR title: <type>(<scope>): <short description> -->

Closes #

## Screenshots or video

<!-- Required if anything on screen or in an email changed: before and after, or a short video for a flow. Otherwise write "No visible change".
     This repository is public: use seed data, never real names, emails, organizations or keys. -->

## How to test

<!-- Steps a reviewer can follow without asking you: where to start, which account or role, what to do, what they should see. -->

1.

**Not tested:** <!-- What you could not try, or "nothing". -->

## Impact on users and policies

<!-- Tick all that apply, or "None of these". This is how we find out that the Terms, the Privacy Policy or a customer notice must change before a release. -->

- [ ] **Personal data:** collects, stores, shows, logs or exports something new about a person, or changes who can see it or how long it is kept
- [ ] **Third parties:** sends data to a new outside service, or more data to one we already use
- [ ] **Tracking and consent:** changes analytics, cookies, session replay, a consent screen or marketing emails
- [ ] **Access:** asks for new OAuth scopes or device permissions, or changes how credentials are stored or used
- [ ] **Commercial terms:** changes price, trial, plan limits, or what a plan includes
- [ ] **Public statements:** makes something we say untrue in the Terms, Privacy Policy, Data Processing Agreement, [security overview](https://github.com/CheckRail-AI/checkrail/blob/main/docs/security-overview.md), or the in-app privacy text
- [ ] **Notice needed:** customers, Members or self-hosted operators must be told, or must agree again, before or when this ships
- [ ] None of these

<!-- For each box ticked: what changes, which page or document needs an update, who must be told and by when, and whether it blocks the release. Cloud, self-hosted or both? -->

## Verification

- [ ] `npm run typecheck`
- [ ] Relevant test suite(s) (`npm test`, `npm -w @checkrail-ai/api test`, `npm -w @checkrail-ai/gateway test`, etc.)
- [ ] Any Prisma migration is expand-only ([docs/migrations.md](https://github.com/CheckRail-AI/checkrail/blob/main/docs/migrations.md))
- [ ] [TEST.md](https://github.com/CheckRail-AI/checkrail/blob/main/TEST.md) updated if verification steps changed
- [ ] No secrets, `.env` files, or unredacted configs included, screenshots and videos too

<!-- First-time contributors: CLA Assistant will post a link to sign CLA.md on this PR. -->
