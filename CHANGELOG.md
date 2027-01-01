# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0](https://github.com/CheckRail-AI/checkrail/compare/v0.3.1...v0.4.0) (2027-01-01)


### Added

* **gateway:** query the database with Prisma 8 ([#80](https://github.com/CheckRail-AI/checkrail/issues/80)) ([41a723d](https://github.com/CheckRail-AI/checkrail/commit/41a723da77cf7108fc4d4db0c0b4eec168445cbd))

## [0.3.1](https://github.com/CheckRail-AI/checkrail/compare/v0.3.0...v0.3.1) (2026-12-31)


### Changed

* **admin:** load page data with the session and trim slow list queries ([#78](https://github.com/CheckRail-AI/checkrail/issues/78)) ([3cff870](https://github.com/CheckRail-AI/checkrail/commit/3cff87084c7717eed33ee3fac348bc4ad233f37a))
* **api:** cache CORS preflights and look the session up once per request ([#77](https://github.com/CheckRail-AI/checkrail/issues/77)) ([689b068](https://github.com/CheckRail-AI/checkrail/commit/689b0689d8ecf094f716490249bf8c7609696b44))

## [0.3.0](https://github.com/CheckRail-AI/checkrail/compare/v0.2.0...v0.3.0) (2026-12-30)


### Added

* **admin,api,gateway:** show the running version in About CheckRail ([#66](https://github.com/CheckRail-AI/checkrail/issues/66)) ([24db745](https://github.com/CheckRail-AI/checkrail/commit/24db7454d70b6054dcee6da206481d9b0bf4aaeb))
* **admin,api:** add the same Marketplace connector more than once, each with its own key ([#64](https://github.com/CheckRail-AI/checkrail/issues/64)) ([d825354](https://github.com/CheckRail-AI/checkrail/commit/d82535411460139ec46a5ee48baeb45c68e4caa5))
* **admin,api:** tell self-hosted admins about new versions ([#67](https://github.com/CheckRail-AI/checkrail/issues/67)) ([0228c65](https://github.com/CheckRail-AI/checkrail/commit/0228c651b79b77967799e301c454eee19c5a3fdc))
* **api,admin:** add ten services to the Marketplace ([#65](https://github.com/CheckRail-AI/checkrail/issues/65)) ([304543a](https://github.com/CheckRail-AI/checkrail/commit/304543aa6cee846699940bfc40696f1ee4d31037))
* **api,admin:** ask for the Terms and marketing emails at sign-up ([#73](https://github.com/CheckRail-AI/checkrail/issues/73)) ([4a6e745](https://github.com/CheckRail-AI/checkrail/commit/4a6e745b39085bf728ec2bb98da70c4308a3ab97))
* **api,admin:** change a connector's OAuth scopes with its URL ([#63](https://github.com/CheckRail-AI/checkrail/issues/63)) ([158bcbd](https://github.com/CheckRail-AI/checkrail/commit/158bcbd1a033bf94b7487646a794bdd3989886c5))
* **api,admin:** shorten the cloud trial to 7 days ([#74](https://github.com/CheckRail-AI/checkrail/issues/74)) ([94d9d44](https://github.com/CheckRail-AI/checkrail/commit/94d9d44f29ba0b53f238da46980485b7caa0811e))
* **desktop,api,admin:** show outdated agents and let signed builds update themselves ([#69](https://github.com/CheckRail-AI/checkrail/issues/69)) ([c15dc04](https://github.com/CheckRail-AI/checkrail/commit/c15dc0423829ed91aa4c75740f1ca89a93b22f39))
* **gateway,api,admin:** relay Google approval prompts and update the Workspace connectors ([#68](https://github.com/CheckRail-AI/checkrail/issues/68)) ([e4f10fd](https://github.com/CheckRail-AI/checkrail/commit/e4f10fda2e8a27ebd787baf597aa43d931ceab22))


### Fixed

* **admin:** mask text and labels in session replay ([#72](https://github.com/CheckRail-AI/checkrail/issues/72)) ([89ae852](https://github.com/CheckRail-AI/checkrail/commit/89ae852404c097de26f79397eb7750e91d20e43d))
* **admin:** show Antigravity once on the AI tools page ([#59](https://github.com/CheckRail-AI/checkrail/issues/59)) ([c19295c](https://github.com/CheckRail-AI/checkrail/commit/c19295c5b01fccc6adcd1bd85a7e055f65e07d3f))
* **api,gateway,credential-broker:** move the Atlassian connector to MCP v2 ([#61](https://github.com/CheckRail-AI/checkrail/issues/61)) ([3317a77](https://github.com/CheckRail-AI/checkrail/commit/3317a778a60075eec965f34a56b4516bcaa7231d))
* **gateway,admin:** keep MCP sessions, read streamed answers, and correct Atlassian's setup step ([#70](https://github.com/CheckRail-AI/checkrail/issues/70)) ([1600dbb](https://github.com/CheckRail-AI/checkrail/commit/1600dbbc8d208402c1c58efbda07513917006539))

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
