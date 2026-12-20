'use client'

import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { useSession } from '@/lib/session'
import { ArchiveActions } from '@/components/archive-actions'
import { ArchiveBlockersList } from '@/components/archive-blockers-list'
import { monogram, type Connector } from '@/components/connectors/types'
import { VendorLogo } from '@/components/connectors/vendor-logo'
import type { ArchiveBlocker, CatalogUsageItem } from '@/lib/catalog-types'

interface BundleVersion {
  id: string
  version: number
  status: string
  manifest: unknown
  publishedAt: string | null
  createdAt: string
}

interface BundleDetail {
  id: string
  slug: string
  displayName: string
  description: string | null
  archivedAt: string | null
  assignments: CatalogUsageItem[]
  assignmentCount: number
  archiveBlockers: ArchiveBlocker[]
  versions: BundleVersion[]
}

type Entry =
  | { connectorRef: string; displayName?: string }
  | { id: string; displayName?: string; transport: string; command?: string; args?: string[]; url?: string; env?: Record<string, string>; proxy?: boolean; auth?: { type?: string } }
interface Spec {
  clientTargets?: string[]
  mcpServers?: Entry[]
  skillPackRefs?: { skillPackId: string; version: number }[]
}

const CLIENTS: Record<string, { name: string; file: string; skills: string }> = {
  cursor: { name: 'Cursor', file: '~/.cursor/mcp.json', skills: '~/.cursor/skills/' },
  'claude-code': { name: 'Claude Code', file: '~/.claude.json  (mcpServers only — the rest is left alone)', skills: '~/.claude/skills/' },
  vscode: { name: 'VS Code', file: 'VS Code user mcp.json', skills: '~/.copilot/skills/' },
  antigravity: { name: 'Antigravity', file: '~/.gemini/config/mcp_config.json', skills: '~/.gemini/config/skills/' },
  'gemini-cli': { name: 'Gemini CLI (deprecated)', file: '~/.gemini/settings.json', skills: '~/.gemini/skills/' },
  'copilot-cli': { name: 'Copilot CLI', file: '~/.copilot/mcp-config.json', skills: '~/.copilot/skills/' },
  codex: { name: 'Codex', file: '~/.codex/config.toml', skills: '~/.agents/skills/' },
  opencode: { name: 'OpenCode', file: '~/.config/opencode/opencode.json', skills: '~/.config/opencode/skills/' },
}

const VERSION_BADGE: Record<string, string> = {
  published: 'badge b-allow',
  approved: 'badge b-allow',
  pending_security: 'badge b-pend',
  draft: 'badge b-pend',
  rejected: 'badge b-deny',
}

const idOf = (e: Entry) => ('connectorRef' in e ? e.connectorRef : e.id)
const laptopSecret = (e: Entry) => !('connectorRef' in e) && (Object.values(e.env ?? {}).some((v) => v.startsWith('${KEYCHAIN:')) || e.auth?.type === 'static_headers')

/**
 * What the agent writes into one app: every server points at CheckRail Agent on
 * the laptop, never at the upstream (ADR-0001/0005). Placeholders stand for the
 * per-laptop port and Device id the agent fills in.
 */
function preview(client: string, ids: string[], direct: Map<string, string>) {
  const url = (id: string) => direct.get(id) ?? `http://127.0.0.1:<agent-port>/mcp/<device>/${client}/${id}`
  if (client === 'codex') return ids.map((id) => `[mcp_servers.${id}]\nurl = "${url(id)}"`).join('\n\n')
  if (client === 'opencode') {
    const servers = Object.fromEntries(ids.map((id) => [id, { type: 'remote', url: url(id) }]))
    return JSON.stringify({ mcp: { servers } }, null, 2)
  }
  const key = client === 'vscode' ? 'servers' : 'mcpServers'
  const typed = client === 'vscode' || client === 'claude-code'
  const urlKey = client === 'antigravity' ? 'serverUrl' : 'url'
  const body = ids.map((id) => `    "${id}": {\n${typed ? '      "type": "http",\n' : ''}      "${urlKey}": "${url(id)}"\n    }`).join(',\n')
  return `{\n  "${key}": {\n${body}\n  }\n}`
}

/** A Bundle (CheckRail Agent): what lands on a laptop, built from connectors, laptop-only servers and skills. */
export default function BundleDetailPage() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const { hasRole } = useSession()
  const [bundle, setBundle] = useState<BundleDetail | null>(null)
  const [connectors, setConnectors] = useState<Connector[]>([])
  const [packs, setPacks] = useState<{ id: string; slug: string; displayName: string }[]>([])
  const [client, setClient] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  const load = useCallback(async () => {
    const [{ bundle: b }, c, p] = await Promise.all([
      apiFetch<{ bundle: BundleDetail }>(`/v1/bundles/${id}`),
      apiFetch<{ connectors: Connector[] }>('/v1/connectors').catch(() => ({ connectors: [] as Connector[] })),
      apiFetch<{ skillPacks: { id: string; slug: string; displayName: string }[] }>('/v1/skill-packs').catch(() => ({ skillPacks: [] })),
    ])
    setBundle(b)
    setConnectors(c.connectors)
    setPacks(p.skillPacks)
  }, [id])

  useEffect(() => {
    if (!hasRole('editor')) {
      router.replace('/')
      return
    }
    load().catch((e) => setError(formatApiError(e)))
  }, [hasRole, router, load])

  const latest = bundle?.versions[0] ?? null
  const live = useMemo(() => bundle?.versions.find((v) => v.status === 'published') ?? null, [bundle])
  const openDraft = useMemo(() => bundle?.versions.find((v) => v.status === 'draft' || v.status === 'rejected') ?? null, [bundle])
  const shown = live ?? latest
  const spec = ((shown?.manifest as { spec?: Spec } | undefined)?.spec ?? {}) as Spec
  const targets = spec.clientTargets ?? []
  const current = client && targets.includes(client) ? client : (targets[0] ?? null)

  async function createNewVersion() {
    if (!bundle || latest?.status !== 'published') return
    setCreating(true)
    setError(null)
    try {
      const { bundleVersion } = await apiFetch<{ bundleVersion: { id: string } }>(`/v1/bundles/${id}/versions`, {
        method: 'POST',
        body: JSON.stringify({ manifest: (live ?? latest).manifest }),
      })
      router.push(`/bundles/${id}/versions/${bundleVersion.id}`)
    } catch (e) {
      setError(formatApiError(e))
    } finally {
      setCreating(false)
    }
  }

  if (!bundle) return <p className="text-muted-foreground">{error ?? 'Loading…'}</p>

  const servers = spec.mcpServers ?? []
  const fromConnectors = servers.filter((e) => 'connectorRef' in e)
  const laptopOnly = servers.filter((e) => !('connectorRef' in e))
  const direct = new Map(laptopOnly.flatMap((e) => (!('connectorRef' in e) && e.proxy === false && e.url ? [[e.id, e.url] as const] : [])))
  const connectorOf = (slug: string) => connectors.find((c) => c.slug === slug)

  return (
    <>
      <span className="text-[13px] text-muted-foreground">
        CheckRail Agent › <Link href="/bundles">Bundles</Link>
      </span>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex max-w-[720px] flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="m-0 text-[28px] leading-9 font-semibold">{bundle.displayName}</h1>
            {shown ? (
              <span className={VERSION_BADGE[shown.status] ?? 'badge'}>
                v{shown.version} · {shown.status.replace('_', ' ')}
              </span>
            ) : null}
          </div>
          <p className="m-0 text-muted-foreground">
            {bundle.description ??
              'A Bundle is what CheckRail Agent puts on a laptop. It’s built from connectors you’ve already approved, plus anything that can only run locally, plus skills.'}
          </p>
        </div>
        <div className="flex gap-2">
          {openDraft ? (
            <Link className="btn btn-primary" href={`/bundles/${id}/versions/${openDraft.id}`}>
              Edit v{openDraft.version} draft
            </Link>
          ) : latest?.status === 'published' && !bundle.archivedAt ? (
            <button type="button" className="btn" disabled={creating} onClick={() => void createNewVersion()}>
              {creating ? 'Creating…' : 'New version'}
            </button>
          ) : null}
        </div>
      </div>
      {error ? <p className="m-0 text-denied">{error}</p> : null}
      {bundle.archivedAt ? <p className="m-0 text-muted-foreground">This bundle is archived and hidden from the catalog. Restore it to assign it again.</p> : null}
      {latest && latest.status !== 'published' && !openDraft ? (
        <p className="m-0 text-muted-foreground">
          v{latest.version} is {latest.status.replace('_', ' ')} — finish review and publish before starting another version.
        </p>
      ) : null}

      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(170px,100%),1fr))]">
        <div className="card px-4 py-3.5">
          <div className="text-[13px] text-muted-foreground">Assigned to</div>
          <div className="text-lg font-semibold">{bundle.assignments.length ? bundle.assignments.map((a) => a.label).join(', ') : 'Nobody yet'}</div>
        </div>
        <div className="card px-4 py-3.5">
          <div className="text-[13px] text-muted-foreground">Live version</div>
          <div className="text-lg font-semibold">{live ? `v${live.version}` : 'Not published'}</div>
        </div>
        <div className="card px-4 py-3.5">
          <div className="text-[13px] text-muted-foreground">Apps it configures</div>
          <div className="text-lg font-semibold">{targets.map((t) => CLIENTS[t]?.name ?? t).join(', ') || '—'}</div>
        </div>
      </div>

      <div className="flex flex-wrap items-start gap-5">
        <div className="flex min-w-0 flex-[1_1_420px] flex-col gap-4">
          <section className="card flex flex-col px-5 py-[18px]">
            <div className="flex items-baseline justify-between">
              <span className="kicker">From Connectors</span>
              <span className="text-xs text-muted-foreground">already reviewed · same policies</span>
            </div>
            {fromConnectors.length === 0 ? <span className="py-3 text-muted-foreground">None.</span> : null}
            {fromConnectors.map((e) => {
              const c = connectorOf(idOf(e))
              return (
                <div key={idOf(e)} className="ds-list-item">
                  <VendorLogo name={c?.name ?? idOf(e)} icon={c?.icon} className="logo" />
                  <span className="flex-1">
                    <Link href={`/connectors/${idOf(e)}`} className="font-medium text-foreground no-underline hover:text-allowed">
                      {c?.name ?? idOf(e)}
                    </Link>
                    <br />
                    <span className="text-[13px] text-muted-foreground">
                      {c?.policy ?? 'Everything allowed'}
                      {c?.auth.type === 'oauth' ? ' · member signs in with own account' : ''}
                    </span>
                  </span>
                  <span className={c?.status === 'enabled' ? 'badge b-allow' : 'badge b-pend'}>{c?.status === 'enabled' ? 'via CheckRail' : (c?.status ?? 'missing')}</span>
                </div>
              )
            })}
          </section>

          <section className="card flex flex-col px-5 py-[18px]">
            <div className="flex items-baseline justify-between">
              <span className="kicker">Laptop only</span>
              <span className="text-xs text-muted-foreground">can’t run in the cloud</span>
            </div>
            {laptopOnly.length === 0 ? <span className="py-3 text-muted-foreground">None.</span> : null}
            {laptopOnly.map((e) =>
              'connectorRef' in e ? null : (
                <div key={e.id} className="ds-list-item">
                  <span className="logo">{monogram(e.displayName ?? e.id)}</span>
                  <span className="min-w-0 flex-1">
                    <b className="mono text-[13px] font-medium">{e.id}</b>
                    <br />
                    <span className="mono text-xs break-all text-muted-foreground">
                      {e.transport} · {e.transport === 'stdio' ? [e.command, ...(e.args ?? [])].join(' ') : e.url}
                    </span>
                  </span>
                  {laptopSecret(e) ? (
                    <span className="badge b-key">secret in each laptop’s keychain</span>
                  ) : e.proxy === false ? (
                    <span className="badge b-deny">direct · bypasses CheckRail</span>
                  ) : (
                    <span className="badge b-allow">via CheckRail</span>
                  )}
                </div>
              ),
            )}
            {laptopOnly.length ? (
              <span className="pt-2 text-[13px] text-muted-foreground">Calls still go through CheckRail, so Policies and Activity cover them. Secrets never leave the laptop.</span>
            ) : null}
          </section>

          <section className="card flex flex-col px-5 py-[18px]">
            <div className="flex items-baseline justify-between">
              <span className="kicker">Skill packs</span>
              {spec.skillPackRefs?.length ? <span className="badge b-allow">dependencies checked on publish</span> : null}
            </div>
            {(spec.skillPackRefs ?? []).length === 0 ? <span className="py-3 text-muted-foreground">None.</span> : null}
            {(spec.skillPackRefs ?? []).map((r) => {
              const p = packs.find((x) => x.id === r.skillPackId)
              return (
                <div key={r.skillPackId} className="ds-list-item">
                  <span className="logo">SK</span>
                  <span className="flex-1">
                    <b className="mono text-[13px] font-medium">{p?.slug ?? r.skillPackId}</b> <span className="text-[13px] text-muted-foreground">v{r.version}</span>
                    {p ? (
                      <>
                        <br />
                        <span className="text-[13px] text-muted-foreground">{p.displayName}</span>
                      </>
                    ) : null}
                  </span>
                </div>
              )
            })}
          </section>

          <section className="card flex flex-col px-5 py-[18px]">
            <span className="kicker pb-1">Versions</span>
            {bundle.versions.map((v) => (
              <div key={v.id} className="ds-list-item">
                <span className="flex-1">
                  <Link href={`/bundles/${id}/versions/${v.id}`} className="font-medium text-foreground no-underline hover:text-allowed">
                    v{v.version}
                  </Link>{' '}
                  <span className="text-muted-foreground">· {new Date(v.createdAt).toLocaleDateString([], { day: 'numeric', month: 'short' })}</span>
                </span>
                <span className={v.id === live?.id ? 'badge b-allow' : v.status === 'published' ? 'badge' : (VERSION_BADGE[v.status] ?? 'badge')}>
                  {v.status === 'published'
                    ? v.id === live?.id
                      ? `published ${v.publishedAt ? new Date(v.publishedAt).toLocaleDateString([], { day: 'numeric', month: 'short' }) : ''}`
                      : 'superseded'
                    : v.status.replace('_', ' ')}
                </span>
              </div>
            ))}
          </section>

          {bundle.assignments.length ? (
            <section className="card flex flex-col px-5 py-[18px]">
              <span className="kicker pb-1">Assignments</span>
              {bundle.assignments.map((a) => (
                <div key={`${a.href}-${a.label}`} className="ds-list-item justify-between">
                  <span>{a.label}</span>
                  <Link href={a.href} className="text-[13px]">
                    Manage
                  </Link>
                </div>
              ))}
            </section>
          ) : null}
          {!bundle.archivedAt && bundle.archiveBlockers.length > 0 ? <ArchiveBlockersList blockers={bundle.archiveBlockers} kind="bundle" /> : null}
          <ArchiveActions
            kind="bundle"
            id={bundle.id}
            displayName={bundle.displayName}
            archivedAt={bundle.archivedAt}
            hasPublishedVersions={Boolean(live)}
            archiveBlockers={bundle.archiveBlockers}
            onChanged={() => void load().catch((e) => setError(formatApiError(e)))}
          />
        </div>

        <section className="card flex min-w-0 flex-[1_1_460px] flex-col gap-3.5 px-5 py-[18px]">
          <div className="flex flex-col gap-1">
            <span className="kicker">What lands on a laptop</span>
            <span className="text-muted-foreground">
              CheckRail Agent writes this into each app’s own config. Every server points at the agent on the laptop — never straight at the service.
            </span>
          </div>
          {current ? (
            <>
              <div className="seg self-start" role="group" aria-label="App">
                {targets.map((t) => (
                  <button key={t} type="button" className={t === current ? 'on' : ''} aria-pressed={t === current} onClick={() => setClient(t)}>
                    {CLIENTS[t]?.name ?? t}
                  </button>
                ))}
              </div>
              <span className="mono text-xs text-muted-foreground">{CLIENTS[current]?.file}</span>
              <pre className="mono m-0 overflow-x-auto rounded-[10px] border border-border bg-background p-4 text-xs leading-[19px] whitespace-pre">
                {preview(current, servers.map(idOf), direct)}
              </pre>
              <div className="flex flex-col gap-1.5 text-[13px] text-muted-foreground">
                <span>
                  <span className="mono text-allowed">127.0.0.1:&lt;agent-port&gt;</span> is CheckRail Agent on the laptop. It adds the member’s identity and forwards to CheckRail.
                </span>
                {spec.skillPackRefs?.length ? (
                  <span>
                    Skills go to <span className="mono">{CLIENTS[current]?.skills}</span>
                  </span>
                ) : null}
              </div>
            </>
          ) : (
            <span className="text-muted-foreground">This version names no apps (clientTargets).</span>
          )}
        </section>
      </div>
    </>
  )
}
