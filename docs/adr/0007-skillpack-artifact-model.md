# SkillPacks as versioned folder artifacts

Skills are **multi-file directory trees** (e.g. `SKILL.md` + `templates/`, `scripts/`), not inline YAML strings. Organizations publish **SkillPacks** as immutable archives in blob storage. **Bundles** reference `skillPackId@version` alongside MCP servers. External sources (folder upload, git URL, `npx skills`-style registry coordinates) are **snapshotted on security approval** so devices never pull live from GitHub at sync time.

**Considered:** Inline `content:` in manifest (rejected — doesn't scale). Git pull on every device sync (rejected — integrity and air-gap). SkillPacks embedded only inside bundle zip (rejected — can't reuse packs across bundles).
