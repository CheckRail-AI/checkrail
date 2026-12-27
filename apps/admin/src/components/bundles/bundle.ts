import type { Audience } from '@/components/audience-picker'
import type { TeamRef } from '@/components/connectors/types'
import { apiFetch } from '@/lib/api'

/** Bundle shapes as `/v1/bundles` returns them, and the small manifest edits the composer makes. */

export type ServerEntry =
  | { connectorRef: string; displayName?: string; clientTargets?: string[] }
  | {
      id: string
      displayName?: string
      transport: string
      command?: string
      args?: string[]
      url?: string
      env?: Record<string, string>
      proxy?: boolean
      auth?: { type?: string }
    }
export interface SkillRef {
  skillPackId: string
  version: number
  clientTargets?: string[]
}
export interface Manifest {
  apiVersion: string
  kind: string
  metadata: { name: string; displayName?: string; description?: string }
  spec: { clientTargets: string[]; mcpServers?: ServerEntry[]; skillPackRefs?: SkillRef[] }
}

export interface ManifestIssue {
  code: string
  path: string
  message: string
  dependency?: string
}

export interface PackRow {
  id: string
  slug: string
  displayName: string
  description: string | null
  latestVersion: { id: string; version: number; status: string } | null
  latestPublishedVersion: number | null
}

/** Who has the bundle (`live`), or who it is planned for. */
export interface Rollout {
  audience: Audience
  teams: TeamRef[]
  memberCount: number
  live: boolean
}
export interface AudienceOptions {
  teams: TeamRef[]
  members: number
}

export const CLIENTS: Record<string, { name: string; file: string; skills: string }> = {
  cursor: { name: 'Cursor', file: '~/.cursor/mcp.json', skills: '~/.cursor/skills/' },
  'claude-code': { name: 'Claude Code', file: '~/.claude.json  (mcpServers only — the rest is left alone)', skills: '~/.claude/skills/' },
  vscode: { name: 'VS Code', file: 'VS Code user mcp.json', skills: '~/.copilot/skills/' },
  antigravity: { name: 'Antigravity', file: '~/.gemini/config/mcp_config.json', skills: '~/.gemini/config/skills/' },
  'copilot-cli': { name: 'Copilot CLI', file: '~/.copilot/mcp-config.json', skills: '~/.copilot/skills/' },
  codex: { name: 'Codex', file: '~/.codex/config.toml', skills: '~/.agents/skills/' },
  opencode: { name: 'OpenCode', file: '~/.config/opencode/opencode.json', skills: '~/.config/opencode/skills/' },
  'gemini-cli': { name: 'Gemini CLI (deprecated)', file: '~/.gemini/settings.json', skills: '~/.gemini/skills/' },
}

export const entryId = (e: ServerEntry) => ('connectorRef' in e ? e.connectorRef : e.id)

export const emptyManifest = (): Manifest => ({
  apiVersion: 'checkrail/v1',
  kind: 'Bundle',
  metadata: { name: 'bundle' },
  spec: { clientTargets: ['cursor', 'claude-code', 'vscode', 'antigravity'], mcpServers: [], skillPackRefs: [] },
})

/** "Engineering baseline!" → `engineering-baseline`; people never have to think of an id. */
export const slugify = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 58)
    .replace(/-+$/, '') || 'bundle'

export const withServers = (m: Manifest, mcpServers: ServerEntry[]): Manifest => ({ ...m, spec: { ...m.spec, mcpServers } })
export const withSkills = (m: Manifest, skillPackRefs: SkillRef[]): Manifest => ({ ...m, spec: { ...m.spec, skillPackRefs } })

/** The version a pack is added at: what is published, else its newest one unless that is in someone else's review. */
export function addableVersion(p: PackRow): number | null {
  if (p.latestPublishedVersion) return p.latestPublishedVersion
  return p.latestVersion && p.latestVersion.status !== 'pending_security' ? p.latestVersion.version : null
}

export interface VersionRow {
  id: string
  version: number
  status: string
  manifest?: unknown
}

export type BundlePhase = 'archived' | 'draft' | 'sent_back' | 'in_review' | 'ready' | 'unassigned' | 'live'

/**
 * Where a bundle is, in one word. `live` wins while people have it, whatever newer version is on its
 * way; `unassigned` is a published version nobody gets.
 */
export function phaseOf(b: { archived: boolean; live: boolean; latestStatus: string | null }): BundlePhase {
  if (b.archived) return 'archived'
  if (b.live) return 'live'
  return phaseOfStatus(b.latestStatus)
}
export function phaseOfStatus(status: string | null): Exclude<BundlePhase, 'archived' | 'live'> {
  if (status === 'pending_security') return 'in_review'
  if (status === 'approved') return 'ready'
  if (status === 'published') return 'unassigned'
  return status === 'rejected' ? 'sent_back' : 'draft'
}
export const PHASE: Record<BundlePhase, { label: string; cls: string }> = {
  archived: { label: 'Archived', cls: 'badge' },
  draft: { label: 'Draft', cls: 'badge b-pend' },
  sent_back: { label: 'Sent back', cls: 'badge b-deny' },
  in_review: { label: 'In review', cls: 'badge b-pend' },
  ready: { label: 'Ready to go live', cls: 'badge b-key' },
  unassigned: { label: 'Nobody gets it', cls: 'badge b-key' },
  live: { label: 'Live', cls: 'badge b-allow' },
}

export const editPath = (bundleId: string, versionId: string) => `/bundles/${bundleId}/versions/${versionId}`

/** The version people have: the newest assigned one. Null when nobody has the Bundle. */
export function liveVersionOf<V extends VersionRow>(bundle: { versions: V[]; assignments: { bundleVersionId: string }[] }): V | null {
  const assigned = new Set(bundle.assignments.map((a) => a.bundleVersionId))
  return bundle.versions.find((v) => assigned.has(v.id)) ?? null
}

/**
 * Where to edit a bundle: its open draft, or a new draft that starts from what people have now.
 * An approved version that is not live yet is replaced by the new draft, which needs its own review.
 * Null while a version is in review: the reviewer decides, or sends it back.
 */
export async function openDraft(bundleId: string): Promise<string | null> {
  const { bundle } = await apiFetch<{ bundle: { versions: VersionRow[]; assignments: { bundleVersionId: string }[] } }>(`/v1/bundles/${bundleId}`)
  const latest = bundle.versions[0]
  if (latest?.status === 'draft' || latest?.status === 'rejected') return editPath(bundleId, latest.id)
  if (latest?.status === 'pending_security') return null
  const from = latest?.status === 'approved' ? latest : (liveVersionOf(bundle) ?? latest)
  const { bundleVersion } = await newVersion(bundleId, from?.manifest ?? emptyManifest())
  return editPath(bundleId, bundleVersion.id)
}
const newVersion = (bundleId: string, manifest: unknown) =>
  apiFetch<{ bundleVersion: { id: string } }>(`/v1/bundles/${bundleId}/versions`, { method: 'POST', body: JSON.stringify({ manifest }) })

export interface ManifestChange {
  kind: 'added' | 'removed' | 'changed'
  what: string
}

/** What a version changes, in words, against the one people have now. */
export function manifestChanges(before: Manifest, after: Manifest, nameOf: (id: string) => string = (id) => id): ManifestChange[] {
  const out: ManifestChange[] = []
  const compare = <T,>(a: T[], b: T[], key: (x: T) => string, label: (x: T, old?: T) => string) => {
    const old = new Map(a.map((x) => [key(x), x]))
    const now = new Map(b.map((x) => [key(x), x]))
    for (const [k, x] of now) {
      const was = old.get(k)
      if (!was) out.push({ kind: 'added', what: label(x) })
      else if (JSON.stringify(was) !== JSON.stringify(x)) out.push({ kind: 'changed', what: label(x, was) })
    }
    for (const [k, x] of old) if (!now.has(k)) out.push({ kind: 'removed', what: label(x) })
  }
  compare(before.spec.skillPackRefs ?? [], after.spec.skillPackRefs ?? [], (r) => r.skillPackId, (r, was) =>
    was && was.version !== r.version ? `${nameOf(r.skillPackId)} v${was.version} → v${r.version}` : `${nameOf(r.skillPackId)} v${r.version}`,
  )
  compare(before.spec.mcpServers ?? [], after.spec.mcpServers ?? [], entryId, (e) => e.displayName ?? nameOf(entryId(e)))
  compare(before.spec.clientTargets, after.spec.clientTargets, (t) => t, (t) => `${CLIENTS[t]?.name ?? t} (app)`)
  return out
}

/** Publish (when approved) and assign in one step (ADR-0033). */
export const goLive = (versionId: string, audience: Audience) =>
  apiFetch(`/v1/bundle-versions/${versionId}/go-live`, { method: 'POST', body: JSON.stringify({ audience }) })
