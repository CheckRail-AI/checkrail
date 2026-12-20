# Neutral manifest as source of truth with per-platform adapters

Bundle content is stored as `semantik/v1` manifests in the control plane. **Adapters** render to Cursor, Claude Code, and Gemini native formats. Cursor's on-disk format is not the database schema. Adapters are versioned and tested with golden files because vendors change config layouts without notice.

**Considered:** Cursor-native as source of truth (rejected — locks product to one vendor). Duplicate per-platform admin editors (rejected — drift between platforms).

_Amended by [ADR-0022](./0022-mcp-servers-outside-the-manifest.md) (2026-10-21): remote MCP servers may live outside the manifest as connectors, and Bundles may reference them._
