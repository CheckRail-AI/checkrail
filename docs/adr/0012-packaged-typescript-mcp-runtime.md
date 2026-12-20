# Packaged TypeScript MCP runtime (desktop engine)

Scan, apply, inventory, and local MCP ingress run in **`@semantik-tech/desktop-engine`** (Node 24), not in the Tauri Rust crate. Rust **supervises** the sidecar: spawn, health, IPC control channel, and OS integrations (keychain, tray).

| Concern | Owner |
| ------- | ----- |
| Adapter render + filesystem apply | `desktop-engine` |
| Multi-target inventory scan | `desktop-engine` + `inventory-schema` |
| Loopback MCP proxy + OAuth RS | `desktop-engine` |
| Keychain, PKCE browser, Tauri UI | `apps/desktop` (Rust + React) |

**Packaging:** `tauri dev` uses system Node 24. Release builds bundle a pinned Node 24.22.1 sidecar (`npm run desktop:prepare-sidecar`) and an esbuild output of `desktop-engine` (`npm run desktop:bundle-engine`).

**Dual-era MCP:** Gateway and desktop-engine depend on `@modelcontextprotocol/server` (modern `2026-07-28` envelope) and `@modelcontextprotocol/server-legacy` (stateless `2024-11-05` / `2025-06-18` JSON-RPC). Ingress classifies requests and normalizes telemetry either way.

**Considered:** All logic in Rust (rejected — duplicate six adapters + MCP SDK surface). Electron-only desktop (rejected — Tauri + sidecar keeps native shell small).

**Amended by [ADR-0011](./0011-loopback-mcp-oauth-broker.md) (2026-12-12 amendment):** the engine-side loopback OAuth RS was removed.
