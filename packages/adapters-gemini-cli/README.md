# @checkrail-ai/adapters-gemini-cli

> **Deprecated.** Google ended consumer Gemini CLI on 2026-06-18; use
> [`@checkrail-ai/adapters-antigravity`](../adapters-antigravity/) for new Bundles.

Pure adapter for the **Gemini CLI** Client Target's `settings.json` MCP block and SkillPacks.

Managed paths are `~/.gemini/settings.json` (`mcpServers`) and
`~/.gemini/skills/{slug}/` on macOS, with equivalent `%USERPROFILE%` paths on Windows.

```typescript
import { geminiCliAdapter } from "@checkrail-ai/adapters-gemini-cli";
```

Managed MCP fragments always render through the configured sidecar/gateway.
