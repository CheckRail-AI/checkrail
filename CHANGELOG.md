# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0](https://github.com/CheckRail-AI/checkrail/compare/v0.1.2...v0.2.0) (2026-12-27)


### Added

* **admin,api,desktop:** show a "Check your email" step after asking for a sign-in link ([#31](https://github.com/CheckRail-AI/checkrail/issues/31)) ([29c26ca](https://github.com/CheckRail-AI/checkrail/commit/29c26cabe8a748b3508d4cc4e201ae846adab51f))
* **admin,api:** build a bundle, choose its team and put it live in one flow ([#48](https://github.com/CheckRail-AI/checkrail/issues/48)) ([c142ef0](https://github.com/CheckRail-AI/checkrail/commit/c142ef096ab23fba5286ac87ba48d776617590dd))
* **admin,api:** review tool changes on each connector's Changes tab ([#33](https://github.com/CheckRail-AI/checkrail/issues/33)) ([6e675f1](https://github.com/CheckRail-AI/checkrail/commit/6e675f1a352c57a84e5b6dc028e57c2f8b9646b7))
* **api,admin:** skip setup steps, hide the setup guide, and see a weekly summary on Home ([#32](https://github.com/CheckRail-AI/checkrail/issues/32)) ([053ec7d](https://github.com/CheckRail-AI/checkrail/commit/053ec7d17d761cbd5b6c3b410dcb161bdb5c0300))
* **gateway,api,admin:** serve assigned SkillPacks to connected AI tools over MCP ([#46](https://github.com/CheckRail-AI/checkrail/issues/46)) ([17e17c6](https://github.com/CheckRail-AI/checkrail/commit/17e17c61e7ca744906a04e339efc1b5c512af447)), refs [#44](https://github.com/CheckRail-AI/checkrail/issues/44)


### Fixed

* **api:** tell an offboarded member's desktop agent that access was revoked ([#50](https://github.com/CheckRail-AI/checkrail/issues/50)) ([dd18561](https://github.com/CheckRail-AI/checkrail/commit/dd18561b64da881f52a52f4acf437158dda0393f))

## [0.1.2](https://github.com/CheckRail-AI/checkrail/compare/v0.1.1...v0.1.2) (2026-12-26)


### Fixed

* **deps:** update dependencies and support Mailgun MCP 2.5 ([#28](https://github.com/CheckRail-AI/checkrail/issues/28)) ([9e79964](https://github.com/CheckRail-AI/checkrail/commit/9e79964db4357a7c864356993d22ccea66946003))

## [0.1.1](https://github.com/CheckRail-AI/checkrail/compare/v0.1.0...v0.1.1) (2026-12-25)


### Fixed

* **api:** let the desktop agent and MCP consent forms submit ([#27](https://github.com/CheckRail-AI/checkrail/issues/27)) ([9f93e41](https://github.com/CheckRail-AI/checkrail/commit/9f93e4158d18b436d88d323c2693aeba8cad2297))
* **desktop:** read OS randomness via getrandom instead of rand ([94daf38](https://github.com/CheckRail-AI/checkrail/commit/94daf38bfa013650c12028fb40f25f5170b58525))
* **desktop:** return the OS RNG error from write_json_private instead of panicking ([86e030f](https://github.com/CheckRail-AI/checkrail/commit/86e030f49eabf7d0253729ce6923eff763258d71))
* **scripts:** make the local dev seed and connector tests work on a fresh clone ([#25](https://github.com/CheckRail-AI/checkrail/issues/25)) ([256d8c7](https://github.com/CheckRail-AI/checkrail/commit/256d8c7af21f07c3938ccf29e9e71ad132ae2083))

## [0.1.0] - 2026-12-20

### Added

- Initial open-source release of CheckRail under AGPL-3.0-only (with MIT for `packages/manifest-schema`, `packages/inventory-schema`, and `packages/adapters-*`).
- Control plane API (`apps/api`), Next.js admin console (`apps/admin`), MCP gateway (`apps/gateway`), hosted connector host (`apps/connector-host`), and Tauri desktop agent (`apps/desktop`) with neutral `checkrail/v1` manifests and Client Target adapters.
- Org MCP endpoint, per-member OAuth and org-shared credential broker, deterministic tool policy, tool catalog change detection, metadata-only InvocationEvents, and free self-hosted Docker Compose deployment.
