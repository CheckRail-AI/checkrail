# @checkrail-ai/manifest-schema

Canonical `checkrail/v1` **Bundle** representation: JSON Schema, TypeScript types, validator, and CLI. See [ADR-0002](../../docs/adr/0002-neutral-manifest-with-adapters.md), [ADR-0007](../../docs/adr/0007-skillpack-artifact-model.md).

## Layout

```
schema/bundle.schema.json          # Bundle (draft 2020-12), $refs skill-pack-ref
schema/skill-pack-ref.schema.json  # SkillPackRef
src/index.ts                       # types + parseManifest + validateBundle
cli/validate-manifest.ts           # CLI wrapper
examples/engineering-baseline.yaml # pr-review@3 + one MCP server
```

## Usage

```ts
import { validateBundle } from "@checkrail-ai/manifest-schema";

const result = await validateBundle(yamlSource, {
  // The API wires this to the org's SkillPack catalog.
  skillPackResolver: (skillPackId, version) => lookupStatus(skillPackId, version),
});
if (!result.valid) console.error(result.issues);
```

CLI:

```sh
npm run manifest:validate -- packages/manifest-schema/examples/engineering-baseline.yaml \
  --registry packages/manifest-schema/examples/registry.example.json
```

`--registry` is a JSON map of `skillPackId → { version → status }` standing in for the API's catalog.

## Validation rules (beyond structure)

| Rule | Issue code |
|------|-----------|
| Manifest source ≤ 128KB | `manifest_too_large` |
| No inline `spec.skills[]` (removed in v1 — use SkillPacks) | `inline_skills_removed` |
| Unique `mcpServers[].id` | `duplicate_mcp_server_id` |
| `transport` consistency (stdio ⇒ `command`, no `url`; sse/http ⇒ `url`, no `command`/`args`) | `schema` |
| `env` values must be `${KEYCHAIN:key_id}`; no raw credentials anywhere | `schema` / `raw_secret` |
| Each `skillPackRef` resolves to a **published** SkillPackVersion (when a resolver is provided) | `skill_pack_not_found` / `skill_pack_not_published` / `skill_pack_archived` |
| Every skill a referenced version invokes is provided by another `skillPackRef` ([ADR-0016](../../docs/adr/0016-skill-pack-dependencies.md)) | `skill_pack_dependency_missing` |
| The reserved CheckRail server id is not used for a proxied server or `connectorRef` | `reserved_mcp_server_id` |
| `auth.headers` does not set a forbidden header name | `forbidden_header` |
| Each `connectorRef` names an enabled Connector, and an inline remote server does not take a Connector's slug (when a resolver is provided, [ADR-0022](../../docs/adr/0022-mcp-servers-outside-the-manifest.md)) | `connector_not_found` / `connector_not_enabled` / `connector_slug_taken` |

## Tests

```sh
npm test
```
