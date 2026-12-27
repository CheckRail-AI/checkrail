import { createHash } from 'node:crypto'
import {
  entryId,
  isConnectorRef,
  looksLikeRawSecret,
  type ConnectorRef,
  type McpServer,
  type SkillPackRef,
  type StoredBundleManifest,
} from '@checkrail-ai/manifest-schema'
import { parse as parseYaml } from 'yaml'
import type { ZipFileInfo } from '../skill-pack-ingest/archive.js'

/**
 * Deterministic review risk report (task 16). No model, no clock, no randomness:
 * the same inputs always produce byte-identical JSON. This is the load-bearing
 * layer — TypeSafe risk signals are advisory only and never feed back into it.
 */

export const RISK_REPORT_VERSION = 1

export type RiskSeverity = 'high' | 'medium' | 'low' | 'info'

export interface RiskFinding {
  severity: RiskSeverity
  code: string
  title: string
  /** Where in the artifact, e.g. `spec.mcpServers[github].command` or a file path. */
  path: string
  detail?: string
}

export interface BlastRadius {
  assignmentCount: number
  memberCount: number
  deviceCount: number
}

export interface RiskReport {
  reportVersion: typeof RISK_REPORT_VERSION
  artifactType: 'bundle' | 'skill_pack' | 'connector'
  contentHash: string
  previous: { version: number; contentHash: string } | null
  severity: RiskSeverity
  counts: Record<RiskSeverity, number>
  findings: RiskFinding[]
  stats: Record<string, number>
}

const SEVERITY_RANK: Record<RiskSeverity, number> = { high: 0, medium: 1, low: 2, info: 3 }

export function compareSeverity(a: RiskSeverity, b: RiskSeverity): number {
  return SEVERITY_RANK[a] - SEVERITY_RANK[b]
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function finalize(
  base: Pick<RiskReport, 'artifactType' | 'contentHash' | 'previous' | 'stats'>,
  findings: RiskFinding[],
): RiskReport {
  const sorted = [...findings].sort(
    (a, b) =>
      compareSeverity(a.severity, b.severity) || cmp(a.path, b.path) || cmp(a.code, b.code),
  )
  const counts: Record<RiskSeverity, number> = { high: 0, medium: 0, low: 0, info: 0 }
  for (const f of sorted) counts[f.severity]++
  const severity: RiskSeverity =
    counts.high > 0 ? 'high' : counts.medium > 0 ? 'medium' : counts.low > 0 ? 'low' : 'info'
  return {
    reportVersion: RISK_REPORT_VERSION,
    artifactType: base.artifactType,
    contentHash: base.contentHash,
    previous: base.previous,
    severity,
    counts,
    findings: sorted,
    stats: base.stats,
  }
}

/** JSON with recursively sorted object keys — stable across jsonb round-trips. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}

export function manifestContentHash(manifest: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(manifest)).digest('hex')}`
}

// ---------------------------------------------------------------------------
// Bundle versions
// ---------------------------------------------------------------------------

function hostOf(url: string | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).host
  } catch {
    return null
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null)
}

/** Never echo a credential into a finding — the raw_secret finding points at the path instead. */
function mask(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return looksLikeRawSecret(value) ? '[secret]' : value
}

function commandLine(s: McpServer): string {
  return [s.command ?? '', ...(s.args ?? [])].map((part) => mask(part)).join(' ').trim()
}

function addedItems<T>(prev: T[], next: T[]): T[] {
  const before = new Set(prev)
  return next.filter((x) => !before.has(x))
}

function scanRawSecrets(value: unknown, path: string, out: RiskFinding[]): void {
  if (typeof value === 'string') {
    if (looksLikeRawSecret(value)) {
      out.push({
        severity: 'high',
        code: 'raw_secret',
        title: 'Value looks like a raw credential',
        path,
        detail: 'Secrets must be ${KEYCHAIN:key_id} references (ADR-0003). Value not shown.',
      })
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => scanRawSecrets(item, `${path}[${i}]`, out))
  } else if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value).sort()) {
      scanRawSecrets((value as Record<string, unknown>)[key], path ? `${path}.${key}` : key, out)
    }
  }
}

export function buildBundleRiskReport(input: {
  manifest: StoredBundleManifest
  previous: { version: number; manifest: StoredBundleManifest } | null
  blastRadius: BlastRadius
  /** A referenced connector's status, shown next to the reference (ADR-0022 §5). */
  connectorStatus?: Record<string, string>
}): RiskReport {
  const { manifest, previous, blastRadius } = input
  const findings: RiskFinding[] = []
  const spec = manifest.spec
  const prevSpec = previous?.manifest.spec

  if (!previous) {
    findings.push({
      severity: 'info',
      code: 'bundle.no_published_baseline',
      title: 'No previously published version — everything below is new',
      path: 'bundle',
    })
  }

  const bundleTargetsAdded = prevSpec ? addedItems(prevSpec.clientTargets ?? [], spec.clientTargets ?? []) : []
  if (bundleTargetsAdded.length > 0) {
    findings.push({
      severity: 'medium',
      code: 'client_targets.widened',
      title: 'Bundle reaches additional clients',
      path: 'spec.clientTargets',
      detail: `added: ${bundleTargetsAdded.join(', ')}`,
    })
  }

  const inline = (entries: StoredBundleManifest['spec']['mcpServers']) =>
    (entries ?? []).filter((e): e is McpServer => !isConnectorRef(e))
  const refs = (entries: StoredBundleManifest['spec']['mcpServers']) =>
    (entries ?? []).filter((e): e is ConnectorRef => isConnectorRef(e))
  const prevServers = new Map(inline(prevSpec?.mcpServers).map((s) => [s.id, s]))
  const prevRefs = new Set(refs(prevSpec?.mcpServers).map((r) => r.connectorRef))
  // Every id the version still reaches, inline or by reference: moving an inline
  // server to a connectorRef is not a removal.
  const nextServers = new Set((spec.mcpServers ?? []).map(entryId))

  // A connector was reviewed when it was enabled; the Bundle review shows the
  // reference and its status, and does not re-review the definition (ADR-0022 §5).
  for (const r of refs(spec.mcpServers)) {
    if (prevRefs.has(r.connectorRef)) continue
    const status = input.connectorStatus?.[r.connectorRef] ?? 'unknown'
    findings.push({
      severity: 'info',
      code: prevServers.has(r.connectorRef) ? 'mcp_server.now_connector_ref' : 'connector_ref.added',
      title: prevServers.has(r.connectorRef)
        ? `"${r.connectorRef}" now references the org connector`
        : `References connector "${r.connectorRef}"`,
      path: `spec.mcpServers[${r.connectorRef}]`,
      detail:
        status === 'enabled'
          ? 'connector status: enabled — reviewed when it was enabled'
          : `connector status: ${status} — reviewed on its own; publishing needs it enabled`,
    })
  }

  for (const s of inline(spec.mcpServers)) {
    const path = `spec.mcpServers[${s.id}]`
    const p = prevServers.get(s.id)

    if (!p) {
      if (s.transport === 'stdio' || s.command) {
        findings.push({
          severity: 'high',
          code: 'mcp_server.added_local_command',
          title: `New local command server "${s.id}"`,
          path,
          detail: commandLine(s) || '(no command)',
        })
      } else {
        findings.push({
          severity: 'medium',
          code: 'mcp_server.added_remote',
          title: `New remote server "${s.id}"`,
          path,
          detail: `host: ${hostOf(s.url) ?? mask(s.url) ?? '(none)'}`,
        })
      }
    } else {
      if (p.command !== s.command || !sameJson(p.args ?? [], s.args ?? [])) {
        findings.push({
          severity: 'high',
          code: 'mcp_server.command_changed',
          title: `Command or args changed for "${s.id}"`,
          path: `${path}.command`,
          detail: `${commandLine(p) || '(none)'} → ${commandLine(s) || '(none)'}`,
        })
      }
      if (p.url !== s.url) {
        const hostChanged = hostOf(p.url) !== hostOf(s.url)
        findings.push({
          severity: hostChanged ? 'high' : 'medium',
          code: hostChanged ? 'mcp_server.host_changed' : 'mcp_server.url_changed',
          title: hostChanged ? `Remote host changed for "${s.id}"` : `URL path changed for "${s.id}"`,
          path: `${path}.url`,
          detail: `${mask(p.url) ?? '(none)'} → ${mask(s.url) ?? '(none)'}`,
        })
      }
      if (p.transport !== s.transport) {
        findings.push({
          severity: 'medium',
          code: 'mcp_server.transport_changed',
          title: `Transport changed for "${s.id}"`,
          path: `${path}.transport`,
          detail: `${p.transport} → ${s.transport}`,
        })
      }
      const prevAuth = p.auth?.type ?? 'none'
      const nextAuth = s.auth?.type ?? 'none'
      if (prevAuth !== nextAuth) {
        findings.push({
          severity: 'medium',
          code: 'mcp_server.auth_changed',
          title: `Upstream auth changed for "${s.id}"`,
          path: `${path}.auth.type`,
          detail: `${prevAuth} → ${nextAuth}`,
        })
      }
      if (prevSpec) {
        const widened = addedItems(
          p.clientTargets ?? prevSpec.clientTargets ?? [],
          s.clientTargets ?? spec.clientTargets ?? [],
        )
        if (widened.length > 0) {
          findings.push({
            severity: 'medium',
            code: 'client_targets.widened',
            title: `"${s.id}" reaches additional clients`,
            path: `${path}.clientTargets`,
            detail: `added: ${widened.join(', ')}`,
          })
        }
      }
    }

    // Every version, not only on change: the reviewer re-approves the bypass each time.
    if (s.proxy === false) {
      findings.push({
        severity: 'high',
        code: 'mcp_server.proxy_bypassed',
        title: `"${s.id}" bypasses the CheckRail gateway`,
        path: `${path}.proxy`,
        detail: `proxy: false — usage and policy are not enforced for this server (direct to ${hostOf(s.url) ?? '(none)'})`,
      })
    }

    const prevEnvKeys = Object.keys(p?.env ?? {})
    const nextEnvKeys = Object.keys(s.env ?? {})
    const envAdded = addedItems(prevEnvKeys, nextEnvKeys).sort()
    const envRemoved = addedItems(nextEnvKeys, prevEnvKeys).sort()
    if (envAdded.length > 0) {
      findings.push({
        severity: 'medium',
        code: 'mcp_server.env_added',
        title: `Environment keys added for "${s.id}"`,
        path: `${path}.env`,
        detail: envAdded.join(', '),
      })
    }
    if (envRemoved.length > 0) {
      findings.push({
        severity: 'info',
        code: 'mcp_server.env_removed',
        title: `Environment keys removed for "${s.id}"`,
        path: `${path}.env`,
        detail: envRemoved.join(', '),
      })
    }
  }

  for (const id of [...new Set([...prevServers.keys(), ...prevRefs])].sort()) {
    if (!nextServers.has(id)) {
      findings.push({
        severity: 'info',
        code: 'mcp_server.removed',
        title: `Server "${id}" removed`,
        path: `spec.mcpServers[${id}]`,
      })
    }
  }

  const prevPackRefs = new Map<string, SkillPackRef>(
    (prevSpec?.skillPackRefs ?? []).map((r) => [r.skillPackId, r]),
  )
  const nextRefIds = new Set((spec.skillPackRefs ?? []).map((r) => r.skillPackId))
  for (const r of spec.skillPackRefs ?? []) {
    const path = `spec.skillPackRefs[${r.skillPackId}]`
    const p = prevPackRefs.get(r.skillPackId)
    if (!p) {
      findings.push({
        severity: 'medium',
        code: 'skill_pack_ref.added',
        title: `SkillPack "${r.skillPackId}" added`,
        path,
        detail: `v${r.version}`,
      })
      continue
    }
    if (p.version !== r.version) {
      findings.push({
        severity: 'low',
        code: 'skill_pack_ref.version_changed',
        title: `SkillPack "${r.skillPackId}" version changed`,
        path: `${path}.version`,
        detail: `v${p.version} → v${r.version}`,
      })
    }
    if (prevSpec) {
      const widened = addedItems(
        p.clientTargets ?? prevSpec.clientTargets ?? [],
        r.clientTargets ?? spec.clientTargets ?? [],
      )
      if (widened.length > 0) {
        findings.push({
          severity: 'medium',
          code: 'client_targets.widened',
          title: `SkillPack "${r.skillPackId}" reaches additional clients`,
          path: `${path}.clientTargets`,
          detail: `added: ${widened.join(', ')}`,
        })
      }
    }
  }
  for (const id of [...prevPackRefs.keys()].sort()) {
    if (!nextRefIds.has(id)) {
      findings.push({
        severity: 'info',
        code: 'skill_pack_ref.removed',
        title: `SkillPack "${id}" removed`,
        path: `spec.skillPackRefs[${id}]`,
      })
    }
  }

  scanRawSecrets(manifest, '', findings)

  findings.push({
    severity: 'info',
    code: 'blast_radius',
    title:
      blastRadius.assignmentCount === 0
        ? 'Nobody is chosen to get this bundle yet — no devices receive it until it goes live for someone'
        : `Going live reaches ${blastRadius.deviceCount} device(s) across ${blastRadius.memberCount} member(s)`,
    path: 'assignments',
    detail: `${blastRadius.assignmentCount} team or all-members target(s)`,
  })

  return finalize(
    {
      artifactType: 'bundle',
      contentHash: manifestContentHash(manifest),
      previous: previous
        ? { version: previous.version, contentHash: manifestContentHash(previous.manifest) }
        : null,
      stats: {
        mcpServers: spec.mcpServers?.length ?? 0,
        skillPackRefs: spec.skillPackRefs?.length ?? 0,
        assignments: blastRadius.assignmentCount,
        members: blastRadius.memberCount,
        devices: blastRadius.deviceCount,
      },
    },
    findings,
  )
}

// ---------------------------------------------------------------------------
// SkillPack versions
// ---------------------------------------------------------------------------

const SKILL_MD = 'SKILL.md'
const LIST_LIMIT = 20

/** Patterns that indicate a script reaches the network. Names are shown to reviewers. */
const NETWORK_PATTERNS: { name: string; re: RegExp }[] = [
  { name: 'curl', re: /\bcurl\b/ },
  { name: 'wget', re: /\bwget\b/ },
  { name: 'http(s) URL', re: /\bhttps?:\/\/[^\s'"]+/ },
  { name: 'fetch()', re: /\bfetch\s*\(/ },
  { name: 'python requests', re: /\brequests\.(get|post|put|patch|delete|request)\b/ },
  { name: 'urllib', re: /\burllib\b/ },
  { name: 'axios', re: /\baxios\b/ },
  { name: 'Invoke-WebRequest', re: /\b(Invoke-WebRequest|Invoke-RestMethod|iwr)\b/i },
  { name: 'netcat', re: /\b(nc|ncat|netcat)\s+-?\w/ },
  { name: 'ssh/scp', re: /\b(ssh|scp|sftp|rsync)\s+/ },
  { name: 'raw socket', re: /\bsocket\.(socket|connect)\b|\bnet\.connect\b|\/dev\/tcp\// },
]

/** Files the report inspects by content: SKILL.md, anything under scripts/, and executables. */
export function isScriptLike(file: Pick<ZipFileInfo, 'path' | 'executable'>): boolean {
  return file.executable || file.path.startsWith('scripts/') || file.path.includes('/scripts/')
}

export function networkPatternsIn(text: string): string[] {
  return NETWORK_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.name)
}

function splitFrontmatter(text: string): { frontmatter: Record<string, unknown>; body: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) return { frontmatter: {}, body: text }
  let parsed: unknown
  try {
    parsed = parseYaml(m[1]!)
  } catch {
    parsed = { __unparseable__: m[1] }
  }
  const frontmatter =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  return { frontmatter, body: m[2]! }
}

function listPaths(paths: string[]): string {
  const shown = paths.slice(0, LIST_LIMIT).join(', ')
  return paths.length > LIST_LIMIT ? `${shown} (+${paths.length - LIST_LIMIT} more)` : shown
}

function lineDelta(before: string, after: string): string {
  const prev = new Map<string, number>()
  for (const l of before.split('\n')) prev.set(l, (prev.get(l) ?? 0) + 1)
  let added = 0
  for (const l of after.split('\n')) {
    const n = prev.get(l) ?? 0
    if (n > 0) prev.set(l, n - 1)
    else added++
  }
  const removed = [...prev.values()].reduce((a, b) => a + b, 0)
  return `+${added} / -${removed} lines`
}

function signedBytes(n: number): string {
  return `${n >= 0 ? '+' : ''}${n} bytes`
}

/** How a dependency of the version under review is covered (task 19 / ADR-0016). */
export interface DependencyReviewState {
  /** skill name the version invokes */
  name: string
  slug: string | null
  version: number | null
  state:
    | 'reviewed_together'
    | 'published'
    | 'approved'
    | 'pending_elsewhere'
    | 'unreviewed'
    | 'missing'
    | 'untracked_mention'
  /** Severity of the child review's own risk report, when reviewed together and computed. */
  severity?: RiskSeverity
}

/** Findings for dependency coverage. Exported for tests; folded into the pack report. */
export function dependencyFindings(deps: DependencyReviewState[]): RiskFinding[] {
  const out: RiskFinding[] = []
  for (const d of [...deps].sort((a, b) => cmp(a.name, b.name))) {
    const ref = d.slug ? `${d.slug}${d.version ? `@${d.version}` : ''}` : d.name
    const path = `dependencies.${d.name}`
    switch (d.state) {
      case 'reviewed_together':
        out.push({
          // The group is only as safe as its riskiest member: lift the child's severity.
          severity: d.severity ?? 'medium',
          code: 'dependency.reviewed_together',
          title: `Dependency "${d.name}" (${ref}) is reviewed with this request`,
          path,
          detail: d.severity
            ? `its own risk report is ${d.severity}; approving this request approves it too`
            : 'approving this request approves it too',
        })
        break
      case 'missing':
        out.push({
          severity: 'high',
          code: 'dependency.missing',
          title: `Dependency "${d.name}" is not in the catalog`,
          path,
          detail: 'the skill will call something that is not distributed — import it before publishing',
        })
        break
      case 'pending_elsewhere':
        out.push({
          severity: 'medium',
          code: 'dependency.pending_elsewhere',
          title: `Dependency "${d.name}" (${ref}) is pending in a separate review`,
          path,
        })
        break
      case 'unreviewed':
        out.push({
          severity: 'high',
          code: 'dependency.unreviewed',
          title: `Dependency "${d.name}" (${ref}) is in the catalog but not part of this review`,
          path,
          detail: 'it is a draft or was rejected after this submission — reject and have the editor resubmit so it is reviewed together',
        })
        break
      case 'untracked_mention':
        out.push({
          severity: 'info',
          code: 'dependency.untracked_mention',
          title: `SKILL.md mentions "${d.name}" but it is not tracked as a dependency`,
          path,
          detail: 'either not a real skill, or removed from the dependency list by the editor — confirm it is not load-bearing',
        })
        break
      case 'approved':
      case 'published':
        out.push({
          severity: 'info',
          code: `dependency.${d.state}`,
          title: `Dependency "${d.name}" resolved by ${d.state} ${ref}`,
          path,
        })
        break
    }
  }
  return out
}

export function buildSkillPackRiskReport(input: {
  contentHash: string
  files: ZipFileInfo[]
  /** Text of SKILL.md and script-like files in the current version. */
  texts: Map<string, string>
  previous: {
    version: number
    contentHash: string
    files: ZipFileInfo[]
    texts: Map<string, string>
  } | null
  /** Dependency coverage (task 19). Omit for a pack with no dependencies. */
  dependencies?: DependencyReviewState[]
  /** The Marketplace pin this version matches; absent when it matches none. */
  curated?: { publisher: string; pin: string }
}): RiskReport {
  const { files, texts, previous } = input
  const findings: RiskFinding[] = dependencyFindings(input.dependencies ?? [])
  if (input.curated) findings.push(curatedFinding('skill_pack', input.curated))
  const prevByPath = new Map((previous?.files ?? []).map((f) => [f.path, f]))
  const nextPaths = new Set(files.map((f) => f.path))

  if (!previous) {
    findings.push({
      severity: 'info',
      code: 'skill_pack.no_published_baseline',
      title: 'No previously published version — every file is new',
      path: 'skill_pack',
    })
  }

  const added: string[] = []
  const changed: string[] = []
  let changedBytes = 0

  for (const f of files) {
    const p = prevByPath.get(f.path)
    const isNew = !p
    const contentChanged = !!p && (p.crc32 !== f.crc32 || p.size !== f.size)
    if (isNew) added.push(f.path)
    if (contentChanged) {
      changed.push(f.path)
      changedBytes += f.size - p!.size
    }

    if (f.path === SKILL_MD) continue

    if (f.executable && (isNew || !p!.executable)) {
      findings.push({
        severity: 'high',
        code: 'script.executable_added',
        title: isNew ? 'New executable file' : 'File became executable',
        path: f.path,
      })
    } else if (f.executable && contentChanged) {
      findings.push({
        severity: 'high',
        code: 'script.executable_changed',
        title: 'Executable file content changed',
        path: f.path,
        detail: signedBytes(f.size - p!.size),
      })
    } else if (isScriptLike(f) && (isNew || contentChanged)) {
      findings.push({
        severity: 'medium',
        code: isNew ? 'script.added' : 'script.changed',
        title: isNew ? 'New script' : 'Script content changed',
        path: f.path,
      })
    }

    if (isScriptLike(f) && (isNew || contentChanged)) {
      const patterns = networkPatternsIn(texts.get(f.path) ?? '')
      if (patterns.length > 0) {
        findings.push({
          severity: 'high',
          code: 'script.network_call',
          title: 'Script appears to call the network',
          path: f.path,
          detail: patterns.join(', '),
        })
      }
    }
  }

  const removed = (previous?.files ?? []).map((f) => f.path).filter((p) => !nextPaths.has(p))

  if (previous && added.length > 0) {
    findings.push({
      severity: 'low',
      code: 'files.added',
      title: `${added.length} file(s) added`,
      path: 'files',
      detail: listPaths(added),
    })
  }
  if (changed.length > 0) {
    findings.push({
      severity: 'low',
      code: 'files.changed',
      title: `${changed.length} file(s) changed (${signedBytes(changedBytes)})`,
      path: 'files',
      detail: listPaths(changed),
    })
  }
  if (removed.length > 0) {
    findings.push({
      severity: 'info',
      code: 'files.removed',
      title: `${removed.length} file(s) removed`,
      path: 'files',
      detail: listPaths(removed),
    })
  }

  const skillMd = texts.get(SKILL_MD)
  const prevSkillMd = previous?.texts.get(SKILL_MD)
  if (skillMd !== undefined && prevSkillMd === undefined) {
    findings.push({
      severity: 'medium',
      code: 'skill_md.new_instructions',
      title: 'New agent instructions — read SKILL.md in full',
      path: SKILL_MD,
      detail: `${skillMd.split('\n').length} lines`,
    })
  }
  if (skillMd !== undefined && prevSkillMd !== undefined && skillMd !== prevSkillMd) {
    const cur = splitFrontmatter(skillMd)
    const prev = splitFrontmatter(prevSkillMd)
    const keys = [...new Set([...Object.keys(cur.frontmatter), ...Object.keys(prev.frontmatter)])]
      .filter((k) => !sameJson(cur.frontmatter[k], prev.frontmatter[k]))
      .sort()
    if (keys.length > 0) {
      const toolsChanged = keys.includes('allowed-tools')
      findings.push({
        severity: toolsChanged ? 'high' : 'medium',
        code: toolsChanged ? 'skill_md.allowed_tools_changed' : 'skill_md.frontmatter_changed',
        title: toolsChanged
          ? 'SKILL.md allowed-tools changed'
          : 'SKILL.md frontmatter changed',
        path: `${SKILL_MD}#frontmatter`,
        detail: `keys: ${keys.join(', ')}`,
      })
    }
    if (cur.body !== prev.body) {
      findings.push({
        severity: 'medium',
        code: 'skill_md.instructions_changed',
        title: 'SKILL.md instructions changed (alters agent behavior)',
        path: SKILL_MD,
        detail: lineDelta(prev.body, cur.body),
      })
    }
  }

  const byteSize = files.reduce((n, f) => n + f.size, 0)
  const prevByteSize = (previous?.files ?? []).reduce((n, f) => n + f.size, 0)

  return finalize(
    {
      artifactType: 'skill_pack',
      contentHash: input.contentHash,
      previous: previous ? { version: previous.version, contentHash: previous.contentHash } : null,
      stats: {
        files: files.length,
        bytes: byteSize,
        bytesDelta: previous ? byteSize - prevByteSize : byteSize,
        filesAdded: added.length,
        filesChanged: changed.length,
        filesRemoved: removed.length,
        executables: files.filter((f) => f.executable).length,
        dependencies: (input.dependencies ?? []).length,
        dependenciesReviewedTogether: (input.dependencies ?? []).filter(
          (d) => d.state === 'reviewed_together',
        ).length,
      },
    },
    findings,
  )
}

// ---------------------------------------------------------------------------
// Connectors
// ---------------------------------------------------------------------------

export interface ConnectorReportInput {
  connector: {
    slug: string
    url: string
    transport: string
    authType: 'none' | 'oauth' | 'static_headers' | 'client_credentials'
    scopes: string[]
    headerNames?: string[]
  }
  /** The sign-in app or org-shared credential setup: entered by an admin, or registered dynamically (RFC 7591). Null = none yet. */
  signIn: { source: string } | null
  /** Provider lock-down steps an admin confirmed by hand; absent on older callers. Not hashed. */
  lockdownConfirmed?: string[]
  /** The catalog "Test with your account" captured. Null = never tested. */
  tools: { name: string; readOnlyHint: boolean | null; destructiveHint: boolean | null }[] | null
  /** Who may use it once enabled. */
  access: { allMembers: boolean; teams: string[] }
  /** Tool policy on this connector: the rule count, and the preset the rules match, if any. */
  policy?: { rules: number; preset: string | null } | null
  /** The Org endpoint's tool cap (ADR-0019). */
  cap: number
  /** The Marketplace entry this connector's URL matches; absent when it matches none. */
  curated?: { publisher: string; pin: string }
}

/**
 * Info only: the artifact matches what CheckRail pinned in the Marketplace.
 * It never lowers severity; the reviewer still reads every other finding.
 */
function curatedFinding(path: string, curated: { publisher: string; pin: string }): RiskFinding {
  return {
    severity: 'info',
    code: `${path}.curated`,
    title: `Curated by CheckRail: matches the Marketplace entry from ${curated.publisher}`,
    path,
    detail: curated.pin,
  }
}

/**
 * Deterministic risk report for enabling a connector, frozen when decided.
 * No model: host, sign-in, the tested catalog's counts, policy and access.
 */
export function buildConnectorRiskReport(input: ConnectorReportInput): RiskReport {
  const { connector, signIn, tools, access, policy } = input
  const findings: RiskFinding[] = []
  const host = hostOf(connector.url) ?? '(unparseable URL)'
  if (input.curated) findings.push(curatedFinding('connector', input.curated))
  findings.push({
    severity: 'info',
    code: 'connector.host',
    title: `Calls ${host} over ${connector.transport}`,
    path: 'connector.url',
    detail: connector.url.startsWith('https://') ? undefined : 'not https: only allowed in development',
  })
  if (connector.authType === 'oauth') {
    findings.push({
      severity: 'info',
      code: 'connector.sign_in',
      title: 'Each member signs in with their own account',
      path: 'connector.auth',
      detail: `scopes: ${connector.scopes.length > 0 ? [...connector.scopes].sort().join(', ') : '(provider default)'}; credentials are kept by CheckRail, never by the AI tool`,
    })
    if (!signIn) {
      findings.push({ severity: 'high', code: 'connector.sign_in_missing', title: 'No OAuth app set up yet', path: 'connector.auth' })
    } else if (input.lockdownConfirmed && input.lockdownConfirmed.length === 0) {
      findings.push({
        severity: 'low',
        code: 'connector.lockdown_unconfirmed',
        title: 'Provider lock-down not confirmed',
        path: 'connector.auth',
        detail: 'confirm on the Sign-in tab that the provider only trusts this OAuth app',
      })
    } else if (input.lockdownConfirmed) {
      findings.push({
        severity: 'info',
        code: 'connector.lockdown',
        title: `${input.lockdownConfirmed.length} provider lock-down step(s) confirmed by an admin`,
        path: 'connector.auth',
        detail: [...input.lockdownConfirmed].sort().join('; '),
      })
    }
    if (signIn?.source === 'dcr' || signIn?.source === 'cimd') {
      findings.push({
        severity: 'low',
        code: `connector.sign_in_${signIn.source}`,
        title: signIn.source === 'dcr' ? 'Signs in with a dynamically registered client' : 'Signs in as CheckRail’s published client (client ID metadata document)',
        path: 'connector.auth',
        detail: 'an admin-entered OAuth app can be restricted at the provider; an automatically registered one usually cannot',
      })
    }
  } else if (connector.authType === 'static_headers') {
    const headers = [...(connector.headerNames ?? [])].sort()
    findings.push({
      severity: 'medium',
      code: 'connector.shared_headers',
      title: 'Shared request headers: every allowed member calls the server with one organization credential',
      path: 'connector.auth',
      detail: `headers: ${headers.length > 0 ? headers.join(', ') : '(none)'}; the provider sees one identity — CheckRail still enforces team access, tool policy, and per-member activity logs`,
    })
    if (!signIn) {
      findings.push({ severity: 'high', code: 'connector.sign_in_missing', title: 'No request headers set up yet', path: 'connector.auth' })
    }
  } else if (connector.authType === 'client_credentials') {
    findings.push({
      severity: 'medium',
      code: 'connector.client_credentials',
      title: 'Shared OAuth client credentials: every allowed member calls the server with one organization token',
      path: 'connector.auth',
      detail: `scopes: ${connector.scopes.length > 0 ? [...connector.scopes].sort().join(', ') : '(provider default)'}; the provider sees one identity — CheckRail still enforces team access, tool policy, and per-member activity logs`,
    })
    if (!signIn) {
      findings.push({ severity: 'high', code: 'connector.sign_in_missing', title: 'No OAuth client credentials set up yet', path: 'connector.auth' })
    }
  } else {
    findings.push({
      severity: 'medium',
      code: 'connector.no_sign_in',
      title: 'No sign-in: every member reaches it as the same anonymous caller',
      path: 'connector.auth',
    })
  }

  const destructive = (tools ?? []).filter((t) => t.destructiveHint === true).map((t) => t.name).sort()
  const unannotated = (tools ?? []).filter((t) => t.readOnlyHint === null && t.destructiveHint === null).map((t) => t.name).sort()
  if (!tools) {
    findings.push({
      severity: 'medium',
      code: 'connector.untested',
      title: 'Never tested: no tool catalog to review',
      path: 'connector.tools',
      detail: 'run "Test with your account" to see what it can do',
    })
  } else {
    if (destructive.length > 0) {
      findings.push({
        severity: 'medium',
        code: 'connector.destructive_tools',
        title: `${destructive.length} tool(s) the server marks destructive`,
        path: 'connector.tools',
        detail: destructive.join(', '),
      })
    }
    if (unannotated.length > 0) {
      findings.push({
        severity: 'low',
        code: 'connector.unannotated_tools',
        title: `${unannotated.length} tool(s) with no read-only or destructive hint`,
        path: 'connector.tools',
        detail: 'annotation presets do not cover these; use name rules for anything high-stakes',
      })
    }
    if (tools.length > input.cap) {
      findings.push({
        severity: 'medium',
        code: 'connector.over_cap',
        title: `${tools.length} tools, over the Org endpoint's ${input.cap}`,
        path: 'connector.tools',
        detail: 'tools past the cap are left out of hosted AI tools',
      })
    }
  }

  if (!policy || policy.rules === 0) {
    findings.push({
      severity: destructive.length > 0 ? 'medium' : 'info',
      code: 'connector.no_policy',
      title: 'No tool policy: every tool is allowed',
      path: 'connector.policy',
    })
  } else {
    findings.push({
      severity: 'info',
      code: 'connector.policy',
      title: `${policy.rules} tool policy rule(s)`,
      path: 'connector.policy',
      detail: policy.preset ? `preset: ${policy.preset}` : 'custom rules',
    })
  }

  findings.push({
    severity: access.allMembers ? 'medium' : 'info',
    code: 'connector.access',
    title: access.allMembers
      ? 'Every member can use it'
      : access.teams.length > 0
        ? `Teams: ${[...access.teams].sort().join(', ')}`
        : 'Nobody can use it until access is granted',
    path: 'connector.access',
  })

  return finalize(
    {
      artifactType: 'connector',
      // Order-free: the same connector, catalog and access always hash the same.
      contentHash: manifestContentHash({
        connector: {
          ...connector,
          scopes: [...connector.scopes].sort(),
          ...(connector.headerNames ? { headerNames: [...connector.headerNames].sort() } : {}),
        },
        signIn,
        tools: tools ? [...tools].sort((a, b) => cmp(a.name, b.name)) : null,
        access: { allMembers: access.allMembers, teams: [...access.teams].sort() },
        policy: policy ?? null,
      }),
      previous: null,
      stats: {
        tools: tools?.length ?? 0,
        destructiveTools: destructive.length,
        unannotatedTools: unannotated.length,
        policyRules: policy?.rules ?? 0,
        teams: access.teams.length,
      },
    },
    findings,
  )
}
