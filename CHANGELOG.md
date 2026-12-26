# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
