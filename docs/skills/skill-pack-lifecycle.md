# SkillPack lifecycle

How organizations publish **multi-file skills** and how employees receive them on disk. Complements MCP sync in [employee-onboarding.md](../auth/employee-onboarding.md).

## Terms

| Term | Meaning |
|------|---------|
| **SkillPack** | Named catalog entry in an Organization (e.g. `pr-review`) |
| **SkillPackVersion** | Immutable snapshot: blob archive + content hash + review status |
| **SkillPackSource** | How the version was ingested: `upload`, `git`, or `skills_registry` |
| **Bundle** | Assignment unit referencing MCP servers + `skillPackRefs[]` |

See [CONTEXT.md](../../CONTEXT.md).

---

## Why not inline YAML?

Claude Code / Cursor skills use **progressive disclosure**: a root `SKILL.md` plus optional folders (`templates/`, `examples/`, `scripts/`, `references/`). Inline YAML in a bundle manifest cannot represent trees, breaks review diffs, and hits size limits. MCP config stays in the manifest; skills use **artifacts**.

---

## Publish channels (admin)

All channels produce the same output: a **SkillPackVersion** draft → security review → **snapshot blob** → `published`.

```mermaid
flowchart TD
  subgraph sources [Editor sources]
    Upload[Drag-drop folder or zip]
    Git[Git repository URL + ref]
    Registry[npx skills / registry coordinates]
  end
  subgraph control [Control plane]
    Validate[Validate tree + SKILL.md]
    Draft[SkillPackVersion draft]
    Review[Security review queue]
    Blob[Immutable blob in blob storage]
    Pub[Published version]
  end
  Upload --> Validate
  Git --> Validate
  Registry --> Validate
  Validate --> Draft
  Draft --> Review
  Review --> Blob
  Blob --> Pub
```

### 1 — Drag-and-drop folder or zip (v1)

- Editor drops a folder or uploads `.zip`
- Server validates:
  - Contains `SKILL.md` at pack root
  - Max file count / total bytes (default 500 files, 50 MB: `SKILL_PACK_MAX_FILES`, `SKILL_PACK_MAX_BYTES`)
  - No symlinks, no `..` path traversal
  - Optional: frontmatter `name` / `description` parse check
- Creates `SkillPackVersion` with `source: upload`

### 2 — Git repository

- Editor provides `repoUrl` + `ref` (tag, SHA, or branch)
- On **submit for review**, server clones shallow, runs same validation, stores `sourceRef` metadata
- On **approve/publish**, server builds archive → **snapshot blob** (ref is frozen; moving tag later does not affect published version)

### 3 — Skills registry

- Editor searches or pastes coordinates (e.g. `owner/repo` or package-style id used by the skills CLI registry)
- On submit, server resolves to a **git/tarball URL** (registry adapter) and treats like git import
- Search goes to the skills.sh API and resolution to git, both from the API server; nothing runs `npx`. The stored artifact is always our blob

**Locked rule:** Devices never fetch git/registry at sync time — only signed download URL for the published blob ([snapshot on publish](../adr/0007-skillpack-artifact-model.md)).

---

## Security review

Same queue as MCP bundles, separate item type:

| Field | Reviewer sees |
|-------|----------------|
| File tree | Path list + sizes (not full content dump) |
| Diff | Added/removed/changed paths vs previous published version |
| Entry | `SKILL.md` preview (first N KB) |
| Scripts | Flag if `scripts/` contains executables |
| Source | upload / git@sha / registry coord |

Reject → version stays draft; approve → eligible to publish.

A skill rarely needs its own review. Added to a Bundle, straight from the Marketplace or from Skill packs, a draft version is reviewed with that Bundle and published when the Bundle goes live ([ADR-0033](../adr/0033-one-flow-for-bundles.md)).

---

## Bundle composition

Bundles **reference** SkillPacks; they do not embed file trees. The `skillPackRefs[]` shape is defined in [`packages/manifest-schema`](../../packages/manifest-schema/) ([skill-pack-ref.schema.json](../../packages/manifest-schema/schema/skill-pack-ref.schema.json)); the validator rejects inline `spec.skills` and refs to unpublished SkillPackVersions.

```yaml
apiVersion: checkrail/v1
kind: Bundle
metadata:
  name: engineering-baseline
spec:
  clientTargets: [cursor, claude-code, antigravity]
  mcpServers:
    - id: github
      transport: stdio
      # ...
  skillPackRefs:
    - skillPackId: pr-review
      version: 3          # pinned SkillPackVersion
    - skillPackId: security-review
      version: 1
```

IT can update MCP in a bundle without re-uploading skill files, and reuse the same SkillPack across multiple bundles.

---

## Device sync flow

```mermaid
sequenceDiagram
  participant App as Desktop_Agent
  participant API as Control_Plane
  participant Blob as Object_Storage

  App->>API: GET /v1/devices/me/sync
  API-->>App: manifests + skillPackDownloads[]
  loop Each skillPackDownload
    App->>App: Compare contentHash to local state
    alt hash mismatch
      App->>Blob: GET signed URL
      Blob-->>App: zip archive
      App->>App: Verify hash
      App->>App: Extract to staging dir
      App->>App: Adapter materialize to managed paths
      App->>App: Atomic rename / swap
    end
  end
```

### `skillPackDownloads[]` item

```json
{
  "skillPackId": "pr-review",
  "version": 3,
  "contentHash": "sha256:abc...",
  "downloadUrl": "https://...signed...",
  "byteSize": 124000,
  "entrypoint": "SKILL.md"
}
```

### Local state (`~/.checkrail/{orgSlug}/state/skill-packs.json`)

```json
{
  "pr-review": { "version": 3, "contentHash": "sha256:abc...", "installedAt": "..." }
}
```

### Platform materialization (adapters)

Each adapter maps a extracted pack root to native layout, e.g.:

| Platform | Managed destination |
|----------|------------------------------------------|
| Claude Code | `~/.claude/skills/{pack-slug}/` (Win: `%USERPROFILE%\.claude\skills\`) |
| Cursor | `~/.cursor/skills/{pack-slug}/` (Win: `%USERPROFILE%\.cursor\skills\`) |
| OpenCode | `~/.config/opencode/skills/{pack-slug}/` (Win: `%USERPROFILE%\.config\opencode\skills\`) |
| Antigravity | `~/.gemini/config/skills/{pack-slug}/` (Win: `%USERPROFILE%\.gemini\config\skills\`) |
| Gemini CLI (deprecated) | `~/.gemini/skills/{pack-slug}/` (Win: `%USERPROFILE%\.gemini\skills\`) |
| VS Code, Copilot CLI | `~/.copilot/skills/{pack-slug}/` (Win: `%USERPROFILE%\.copilot\skills\`) |
| Codex | `~/.agents/skills/{pack-slug}/` (Win: `%USERPROFILE%\.agents\skills\`) |

Cursor also reads `~/.claude/skills`; managed materialization still writes `.cursor/skills` so each Client Target owns its own tree.

**Atomic install:** extract to `{dest}.staging` → validate `SKILL.md` exists → rename → remove old version directory.

---

## Skills over MCP: SkillPacks without a laptop

An admin can have the Org endpoint serve SkillPacks to connected AI tools ([ADR-0032](../adr/0032-skills-over-mcp-on-the-org-endpoint.md)). It is off by default: **Settings → General → Serve SkillPacks to connected AI tools**. A Member then gets the published versions assigned to them through Bundles, the same ones a Device would, with nothing installed. Which AI tools can use them is in [connect-agent-client.md](../mcp/connect-agent-client.md#skillpacks-in-your-ai-tool).

A version must meet MCP's rules to be served:

| Rule | Limit |
|------|-------|
| Files | 512, including `SKILL.md` |
| Unpacked size | 16 MiB |
| `SKILL.md` frontmatter | A `name` in lowercase letters, digits and hyphens, and a `description`. No YAML anchors or tags |

These are tighter than the upload limits, so a version can be fine for laptops and still not be served. Its page then says **Not available over MCP**, with the reason. To fix it, publish a new version.

A change of assignment, or turning the setting off, applies to the next request. An AI tool may keep a copy of what it already loaded.

---

## Dependencies

Skills invoke other skills in prose — the Agent Skills format has no dependency field
(`mattpocock/skills@grill-me` is one line: *Call the Skill tool with "grilling"*).
[ADR-0016](../adr/0016-skill-pack-dependencies.md):

| Step | Behaviour |
|------|-----------|
| Ingest | `SKILL.md` frontmatter `name` → `skillName`; mentions matching `Skill tool with "x"` or inline-code `` `/x` `` become `dependencies[]` when `x` exists in the import source (sibling skill folders) or the catalog. Other mentions are warnings only. |
| Submit for review | Every dependency must exist in the catalog (`409 dependency_missing` otherwise). Draft/rejected dependency versions become **child ReviewRequests** of the submission; published/approved ones are listed as covered. |
| Security review | One queue row for the group. Parent risk report adds `dependency.*` findings (a child's severity lifts the group). Reviewer sees each dependency's report, tree and SKILL.md inline; **Approve all / Reject all** decides parent + children in one transaction. Children cannot be decided alone. |
| Version page | **Dependencies** card with catalog status per name; **Import missing dependencies** re-clones the source at the recorded SHA and creates one SkillPack (slug = skill name) + draft version per missing skill, transitively. Each goes through review + publish like any version. |
| Bundle | `validateBundle` raises `skill_pack_dependency_missing` unless every dependency of every ref is provided (by slug or skill name) by another `skillPackRef` in the same manifest. |
| Sync | Unchanged — devices download exactly the packs the reviewed bundle lists. |

Slug should equal the skill name: devices materialize under `skills/{slug}/`, which is the
directory other skills (and the harness) look for. The version page warns on mismatch.

## Inventory (admin visibility)

Per device, per SkillPack ref:

- `skillPackId`, `version`, `contentHash`
- `installStatus`: `current` | `out_of_date` | `missing` | `verify_failed`
- **Not** full per-file listing in v1 (path list + hashes only if needed for support)

Drift flags:

- `skill_pack_out_of_date` — assigned v3, device has v2
- `local_skill_pack_unmanaged` — tree on disk not in catalog (hash unknown)
