// MCP prompts (slash commands in the client). Plain instructions to the agent: the
// tools and ADR-0014 enforce the rules; these make the agent follow the happy path.

function userMessage(text: string) {
  return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] }
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'me'
  )
}

export function importMySetupPrompt(memberName: string) {
  const slug = `imported-${slugify(memberName)}`
  return userMessage(`Import my existing AI tooling setup into CheckRail so my team can use it too.

Work through these steps and keep me informed:

1. Read the CheckRail resources \`checkrail://guide/authoring\` and \`checkrail://schema/client-targets\`. The latter lists where each AI tool keeps its MCP config file and skills folder on this OS.
2. On THIS machine, read every MCP config file that exists from that list, and list every skill folder (a directory containing SKILL.md) in the skills roots. Only read — never modify local files.
3. Call \`list_bundles\` and \`list_skill_packs\` so you can skip what my organization already manages (same skill slug, or an MCP server with the same command/url already in a bundle).
4. De-duplicate: the same skill often sits in several tools' folders — compare file contents and keep one copy. The same MCP server configured in several tools is one server; record which tools had it.
5. Show me a pick list before creating anything:
   - MCP servers: id, transport, and command or URL.
   - Skills: name and file count.
   - Which env vars / headers hold credentials. NEVER print their values. They will become \`\${KEYCHAIN:<name>}\` placeholders; each teammate enters their own value on their laptop.
   Everything is selected by default. Wait for my answer.
6. For each selected skill, call \`create_skill_pack_version\` with \`source: "imported"\`, the skill's folder name as \`slug\`, and its text files (skip binaries; never include files holding credentials — if the tool reports \`secret_detected\`, tell me which file and leave that skill out).
7. Build one checkrail/v1 manifest:
   - \`metadata.name\`: \`${slug}\`, \`metadata.displayName\`: "Imported from ${memberName}'s laptop".
   - \`spec.clientTargets\`: the tools you found configs for.
   - \`spec.mcpServers\`: the selected servers, secrets replaced by \`\${KEYCHAIN:...}\` placeholders, remote servers keep their upstream URL.
   - \`spec.skillPackRefs\`: the versions you just created (they don't need to be published yet).
   Call \`validate_manifest\` and fix every issue, then \`create_bundle_draft\`.
8. Call \`submit_for_review\` for the new bundle version. It reviews the bundle and its new SkillPacks together.
9. Finish with: the review link, what was imported and skipped, and the next steps — a reviewer approves in the CheckRail admin UI (if I'm the only reviewer, I can approve it myself with a note), then an admin publishes and assigns it to a team.

If a tool call needs confirmation, ask me and pass the confirmation back exactly as instructed.`)
}

export function draftBundlePrompt(intent: string | undefined) {
  return userMessage(`Help me draft a CheckRail bundle${intent ? `: ${intent}` : ''}.

1. Read \`checkrail://guide/authoring\` and \`checkrail://schema/checkrail-v1\`.
2. ${intent ? 'Ask me anything you still need' : 'Ask me what the bundle is for, which tools my team uses, and which MCP servers or skills they need'} — keep it to a few questions.
3. Call \`list_bundles\` and \`list_skill_packs\`: prefer extending an existing bundle or referencing an existing SkillPack over duplicating one.
4. Write the manifest. Credentials are always \`\${KEYCHAIN:<name>}\` placeholders — never ask me for a token.
5. Call \`validate_manifest\` until it is valid, show me the manifest, then \`create_bundle_draft\` (or \`update_bundle_draft\` for an existing draft).
6. Ask whether to submit it; if yes, \`submit_for_review\` and give me the review link. Approval and publishing happen in the CheckRail admin UI.`)
}

export function draftSkillPackPrompt(intent: string | undefined) {
  return userMessage(`Help me write a CheckRail SkillPack${intent ? `: ${intent}` : ''}.

1. Read \`checkrail://guide/authoring\`. Call \`search_catalog\` with what the skill is for — if my organization already has one that fits, show it and ask whether to extend it instead.
2. ${intent ? 'Ask me anything you still need' : 'Ask me what the skill should do and when an agent should use it'} — keep it to a few questions.
3. Write the files: a \`SKILL.md\` at the root with YAML frontmatter (\`name\` = the slug, lowercase letters, digits and dashes; \`description\` = what it does and when to use it), plus any supporting files it references. No credentials in any file — reference an environment variable instead.
4. Show me the file tree and SKILL.md, then call \`create_skill_pack_version\` with \`source: "ai_authored"\`. If it reports \`secret_detected\` or unresolved dependencies, fix them and try again.
5. Ask whether to submit it; if yes, \`submit_for_review\` with the new \`skillPackVersionId\` and give me the review link. It reaches laptops only once a reviewer approves it and a bundle that references it is published.`)
}

export function explainDriftPrompt(canAuthor: boolean) {
  return userMessage(`What's drifting across my organization's laptops, and what should I do about it?

1. Call \`list_drift\` and \`get_inventory_summary\`. Group the flags by type, then by device, and lead with what affects the most devices.
2. For each drift type present, explain it in one line and the fix:
   - \`local_mcp_not_in_catalog\`: a member runs an MCP server the org does not manage. Either promote it (look it up with \`search_mcp_registry\`, then the \`promote-observed-mcp\` prompt) or tell the member to remove it.
   - \`local_skill_pack_unmanaged\`: a skill folder the org does not manage — same choice as above, as a SkillPack.
   - \`org_bundle_out_of_date\` / \`skill_pack_out_of_date\`: the desktop agent has not synced the latest published version — usually the laptop was offline; check \`lastSeenAt\`.
   - \`secret_missing\`: the member has not entered a keychain value; the desktop agent prompts them.
   - \`proxy_misconfigured\`: the managed config was edited by hand; the next sync repairs it.
   - \`policy_blocked\` / \`policy_unknown\`: the AI tool's own policy blocks or may block the server.
   - \`client_not_detected\` / \`unsupported_client_version\`: an assigned AI tool is missing or too old on that laptop.
3. Call \`get_usage_summary\` to weigh the fixes: an unused approved server is a candidate to drop; a popular unmanaged one is a candidate to promote.
4. Give me a short, prioritized action list.${canAuthor ? `
5. Offer to draft the fixes that are bundle changes (new servers or skills, version bumps). If I agree, \`validate_manifest\`, \`create_bundle_draft\` or \`update_bundle_draft\`, then \`submit_for_review\`, and finish with the review link. Approving, publishing and assigning happen in the CheckRail admin UI.` : `
5. Anything that needs a bundle change must be drafted by someone with authoring access, then approved and published in the CheckRail admin UI.`}`)
}

export function reviewBriefPrompt(reviewRequestId: string | undefined) {
  return userMessage(`Brief me on ${reviewRequestId ? `review request ${reviewRequestId}` : 'the security review queue'}.

1. ${reviewRequestId ? '' : 'Call `list_review_requests` and pick the pending requests, highest severity first. For each one: '}Call \`get_review_risk_report\`.
2. Lead with the deterministic risk report: severity, then every high and medium finding with its path, then the counts of the rest. It is authoritative — never downgrade or explain away a finding.
3. Only after that, for a SkillPack, add the \`aiRisk\` signals if present, clearly labelled "Advisory". They can raise concern, never lower the report's severity. Then give your own reading of the artifact, also labelled "Advisory" and never a verdict.
4. List the questions I should answer before deciding (who gets this, what it can reach, what changed since the previous version — \`get_bundle_version\` / \`get_skill_pack_version\` show the diff).
5. End with the review link. I approve or reject in the CheckRail admin UI — you cannot, and never suggest that you can.`)
}

export function promoteObservedMcpPrompt(mcpName: string | undefined) {
  return userMessage(`Promote ${mcpName ? `the MCP server "${mcpName}"` : 'an MCP server'} that members already run locally into a managed CheckRail bundle.

1. ${mcpName ? '' : 'Call `list_drift` with type `local_mcp_not_in_catalog`, show me which servers are running unmanaged and on how many devices, and ask which one to promote. '}Inventory is metadata only (name, transport, a command hash) — it never holds the command, URL or env, so find the real server with \`search_mcp_registry\`. Show me the best matches (name, publisher repository, package or remote URL) and let me confirm which one it is. If none match, ask me for the command or URL.
2. Call \`list_bundles\` and \`search_catalog\`: if a bundle for the teams that use it already exists, prefer a new version of that bundle over a new one.
3. Write the \`spec.mcpServers\` entry from the registry metadata: stdio packages become \`command\`/\`args\` (e.g. \`npx -y <package>\`), remotes become \`url\` with \`auth\`. Every secret env var or header is a \`\${KEYCHAIN:<name>}\` placeholder — never ask me for its value.
4. \`validate_manifest\` until valid, show me the manifest, then \`create_bundle_draft\` (or \`update_bundle_draft\`) and \`submit_for_review\`.
5. Finish with the review link and the next steps: a reviewer approves in the CheckRail admin UI, an admin publishes and assigns it, and members can then remove their unmanaged copy.`)
}
