# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-20

### Added

- Initial open-source release of CheckRail under AGPL-3.0-only (with MIT for `packages/manifest-schema`, `packages/inventory-schema`, and `packages/adapters-*`).
- Control plane API (`apps/api`), Next.js admin console (`apps/admin`), MCP gateway (`apps/gateway`), hosted connector host (`apps/connector-host`), and Tauri desktop agent (`apps/desktop`) with neutral `checkrail/v1` manifests and Client Target adapters.
- Org MCP endpoint, per-member OAuth and org-shared credential broker, deterministic tool policy, tool catalog change detection, metadata-only InvocationEvents, and free self-hosted Docker Compose deployment.
