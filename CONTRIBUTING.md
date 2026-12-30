# Contributing to CheckRail

Thank you for checking out CheckRail.

## Ways to Contribute Today

- **Bug reports & security feedback:** Open an issue with the [bug report form](https://github.com/CheckRail-AI/checkrail/issues/new?template=bug_report.yml). It asks for steps to reproduce, versions and logs; **About CheckRail → Copy debug info** in the admin console gives you most of it. For security issues, follow [SECURITY.md](./SECURITY.md) instead of filing a public issue.
- **Self-hosting & adapter feedback:** Tell us if a Client Target adapter, Docker Compose step, or documentation page is unclear or out of date.
- **Feature requests & discussions:** Open an issue describing the problem and use case before proposing a large design change.

## Pull Requests & Contributor License Agreement (CLA)

CheckRail is licensed under **AGPL-3.0-only** (with **MIT** for `packages/manifest-schema`, `packages/inventory-schema`, and `packages/adapters-*`). Because contributions under AGPL alone cannot be relicensed for enterprise agreements ([ADR-0026](./docs/adr/0026-open-source-and-free-self-host.md)), **pull requests require signing our [Contributor License Agreement](./CLA.md)** before they can be merged.

- **You keep your copyright.** The CLA licenses your contribution to us; it does not transfer it. We will always also keep it available under the open source license of the part you changed (AGPL-3.0-only, or MIT for the MIT packages).
- **Signing takes a minute, once.** On your first pull request, CLA Assistant comments with a link: open it, read the agreement and sign with your GitHub account. The `license/cla` check then passes on that pull request and on every later one. Every author of a commit in the pull request needs to sign.
- **Contributing for your employer?** Check that you are allowed to (section 5 of the CLA). For one agreement covering all of a company's employees, write to founders@checkrail.ai.

For a larger change, open an issue first so we can agree on the approach before you put in the work.

## Local Development

Prerequisites: Node.js 24, `npm@12.2.0`, Docker (for Postgres), and Rust stable (only for the Tauri desktop agent).

```bash
npm install
npm run dev:control   # Postgres + migrations + API (:3001) + Admin (:3000)
npm run seed          # once, after the API is up
```

To run the full stack including the desktop agent:

```bash
npm run dev
```

See [TEST.md](./TEST.md) for test suites, seed credentials, and sandbox isolation, and [AGENTS.md](./AGENTS.md) for architecture invariants and code conventions.

## Pull Request Conventions

- **PR titles** must follow [Conventional Commits](https://www.conventionalcommits.org/): `<type>(<scope>): <short description>` (for example, `fix(gateway): reject empty upstream response`).
- **Description:** fill in every section of the template: screenshots or a video for visible changes, steps to test, and the impact on users and policies.
- **Tests & typecheck:** run `npm run typecheck` and `npm test` (plus relevant workspace tests) before opening a PR.
- **Database migrations:** all Prisma migrations must be **expand-only** (never drop or rename columns, or add `NOT NULL` without a default, in a release that still serves previous code).
- **Secrets:** never commit real credentials, `.env` files, or real user configs; use redacted fixtures under `fixtures/`.

## Code of Conduct

All participation is governed by our [Code of Conduct](./CODE_OF_CONDUCT.md).
