# Skills over MCP on the Org endpoint

Accepted 2026-12-27. Revises [ADR-0019](./0019-org-endpoint-for-hosted-agent-clients.md) (SkillPacks need the CheckRail Agent) and [ADR-0023](./0023-semantik-admin-tools-on-the-org-endpoint.md) (the Org endpoint serves tools only).

SkillPacks reach people only through the CheckRail Agent, so Members who use hosted AI tools get their organization's MCP servers but not its skills. MCP now has an official Skills extension, `io.modelcontextprotocol/skills` ([SEP-2640](https://modelcontextprotocol.io/seps/2640-skills-extension)): a server lists skills with a digest for every file, and the AI tool reads the files it needs. The Org endpoint can serve approved, assigned SkillPacks that way, with nothing installed.

## Decision

1. **An admin turns it on, per organization. It is off by default.** `OrganizationSettings.skillsOverMcpEnabled`. Packs written and reviewed for laptops start to reach vendor-hosted AI tools, which is a decision for the organization, not a side effect of an upgrade. It is one switch for every connected AI tool. An AI tool that should get nothing is blocked in the Agent Client allowlist.
2. **Only published SkillPack versions assigned to the Member through a Bundle are served.** Same Bundles and priorities as device sync: when two Bundles assign different versions of one pack, the higher-priority Bundle wins. Assignment is read on every request, so removing it takes effect on the next one.
3. **Addresses are `skill://packs/{slug}/{name}/SKILL.md`.** The slug is unique in the organization and never changes; `name` is the `SKILL.md` frontmatter name, which the extension requires as the last part. The version stays out of the address, so an update is the same skill with new digests, and an AI tool that asked for approval asks again.
4. **What is served is fixed at publish.** `SkillPackVersion.skillManifest` holds the skill's entry: the frontmatter, and the address, size and SHA-256 digest of every file. A version that breaks the extension's rules (no valid `name` or `description`, frontmatter outside the YAML subset that MCP SDKs parse, more than 512 files or 16 MiB) stores the reason instead. It still publishes and still reaches Devices. Versions published before this ADR are computed when an admin turns the setting on, so operators have no script to run.
5. **The API stays the only reader of SkillPack storage ([ADR-0018](./0018-skill-pack-blobs-in-postgres.md)).** The gateway answers lists from `skillManifest`, and fetches a file from `GET /v1/skill-pack-versions/{id}/file` with the Member's own token. The API takes the Member from that token, checks the setting and the assignment itself, and compares the bytes with the published digest.
6. **Tool policy ([ADR-0021](./0021-mcp-tool-policy.md)) does not apply to SkillPacks.** Policy decides which tools may be called. A skill is reviewed text; the tools it tells the AI to call are still subject to policy. Access to a skill comes from the setting and the assignment.
7. **Only the aggregated endpoint serves skills.** Single-server routes (`/org/{slug}/mcp/{serverId}`) stand for one MCP server, and SkillPacks belong to none. Device tokens get none either: the CheckRail Agent already installs the same packs on that laptop.
8. **`clientTargets` on a SkillPack ref is not applied,** as for MCP servers on the Org endpoint. It names the local tools whose files the Agent writes.
9. **Two read-only tools cover AI tools without the extension.** `list_skills` and `read_skill` return the same skills and files. They are listed for every AI tool while the setting is on and the Member has a skill that can be served: a stateless server cannot reliably tell which clients support the extension.
10. **Each file read is one InvocationEvent,** with the reserved server id `skillpacks` and the pack and version as its tool name. File content is never recorded.

## Consequences

- Hosted-only customers get SkillPacks. The CheckRail Agent still adds local install, inventory and drift.
- **Turning it off, or unassigning a pack, stops new reads only.** An AI tool may keep a copy it already loaded or imported.
- Skill text is untrusted input to the AI tool, as tool results are. Digests show that a file matches the listing, not that it is safe: security review stays the gate. AI tools without a skill loader of their own get the text through `read_skill` with none of the extension's approval steps.
- Scripts in a pack are served as files. Whether they can run is up to the AI tool.
- A Member who has the CheckRail Agent and also connects the same AI tool to the Org endpoint may see a skill twice.
- A pack whose dependency ([ADR-0016](./0016-skill-pack-dependencies.md)) cannot be served is still served, without it. The version page shows which version cannot be served and why.
- Reading one file opens the whole archive. The limits keep that to 16 MiB unpacked; a small cache is the upgrade path.

**Considered:** on by default (rejected: see 1). A switch per AI tool, or tool policy rules for skills (deferred: assignment and the allowlist cover the known cases, and either can be added later without undoing this). The gateway reading blobs itself (rejected: a second reader of SkillPack storage, and self-hosted installs mount that volume only in the API). Computing digests when a skill is listed (rejected: every list would open every archive, and a digest computed from the bytes it describes proves nothing). Putting the version in the address (rejected: every update would look like a new, unrelated skill). A backfill script that operators run (rejected: anyone who missed it would turn the setting on and see no skills). Serving skills as MCP prompts (rejected: prompts carry no supporting files and few hosted tools show them).
