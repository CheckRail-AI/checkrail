# @checkrail-ai/adapters-shared

Shared types and helpers for Client Target adapters.

## Exports

- `ClientTargetAdapter` — parse/render contract every Client Target adapter implements (`cursor`, `claude-code`, `gemini-cli`, `antigravity`, `vscode`, `copilot-cli`, `codex`, `opencode`)
- `NativePaths` / `NativePathsContent` — documented global config paths per platform × OS
- `WritePlan` — declarative file writes for the desktop agent
- `buildProxyUrl` — org MCP proxy URL builder (cloud gateway + local proxy modes)
- `applyProxyToFragments` — rewrite HTTP/SSE fragments to proxy URLs when `proxy !== false`

## Pure adapter contract

Production adapter modules do **not** read the filesystem. Callers (desktop agent or tests) inject:

- `NativePathsContent.mcpConfig` — parsed native JSON
- `NativePathsContent.installedSkillSlugs` — skill directories for inventory

## Proxy URL rendering

| `proxyMode` | MCP client URL |
|-------------|----------------|
| `cloud_gateway` | `{gatewayBaseUrl}/{mcpServerId}` (`gatewayBaseUrl` is required) |
| `local_proxy` | `http://127.0.0.1:{localProxyPort}/{mcpServerId}` (default port: 8765) |
| either, with `mcpLoopbackPort`, `deviceId` and `clientTarget` set | `http://127.0.0.1:{mcpLoopbackPort}/mcp/{deviceId}/{clientTarget}/{mcpServerId}` |

Stdio transports are rewritten to the proxy URL too (the proxy runs the command). Set `proxy: false` on an http/sse fragment to keep its direct URL; the manifest schema rejects `proxy: false` on stdio.

## SkillPacks

- `materializeSkillPackWritePlan` — emits `WritePlan` file entries under `{skillsRoot}/{slug}/`
- `listInstalledSkillPacks` — maps injected slugs to absolute paths

See [skill-pack-lifecycle.md](../../docs/skills/skill-pack-lifecycle.md).
