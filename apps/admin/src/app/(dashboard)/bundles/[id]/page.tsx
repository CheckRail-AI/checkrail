'use client'

import Link from 'next/link'
import { useParams, useRouter, useSearchParams } from 'next/navigation'
import { useCallback, useEffect, useState } from 'react'
import { whoText } from '@/components/audience-picker'
import { CLIENTS, editPath, entryId, liveVersionOf, openDraft, phaseOf, phaseOfStatus, PHASE, type Manifest, type Rollout, type ServerEntry } from '@/components/bundles/bundle'
import { capital, Notice } from '@/components/bundles/composer'
import { GoLiveDialog } from '@/components/bundles/go-live-dialog'
import { apiFetch } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { useSession } from '@/lib/session'
import { ArchiveActions } from '@/components/archive-actions'
import { monogram, STATUS_LABEL, type Connector } from '@/components/connectors/types'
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
  assignments: (CatalogUsageItem & { bundleVersionId: string; bundleVersion: number })[]
  archiveBlockers: ArchiveBlocker[]
  rollout: Rollout
  pendingReviewId: string | null
  versions: BundleVersion[]
}

const laptopSecret = (e: ServerEntry) => !('connectorRef' in e) && (Object.values(e.env ?? {}).some((v) => v.startsWith('${KEYCHAIN:')) || e.auth?.type === 'static_headers')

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

/** A Bundle: the next step for the version on its way, who has it, what's in it, and what lands on a laptop. */
export default function BundleDetailPage() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const params = useSearchParams()
  const { hasRole } = useSession()
  const isAdmin = hasRole('admin')
  const [bundle, setBundle] = useState<BundleDetail | null>(null)
  const [connectors, setConnectors] = useState<Connector[]>([])
  const [packs, setPacks] = useState<{ id: string; slug: string; displayName: string }[]>([])
  const [client, setClient] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  /** The version the "go live" dialog is open for. */
  const [goingLive, setGoingLive] = useState<{ id: string; version: number } | null>(null)
  const [confirmOffline, setConfirmOffline] = useState(false)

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
    // A connector enabled in another tab, or a review decided meanwhile, shows when you come back.
    const refresh = () => void load().catch(() => undefined)
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [hasRole, router, load])

  const latest = bundle?.versions[0] ?? null
  const live = bundle ? liveVersionOf(bundle) : null
  const shown = live ?? latest
  const spec: Partial<Manifest['spec']> = (shown?.manifest as Manifest | undefined)?.spec ?? {}
  const targets = spec.clientTargets ?? []
  const current = client && targets.includes(client) ? client : (targets[0] ?? null)

  // "Go live" in the list lands here with the dialog open.
  const wantsGoLive = params.get('golive') === '1'
  useEffect(() => {
    if (!wantsGoLive || !isAdmin || !latest || (latest.status !== 'approved' && latest.status !== 'published')) return
    setGoingLive({ id: latest.id, version: latest.version })
    window.history.replaceState(null, '', window.location.pathname)
  }, [wantsGoLive, isAdmin, latest])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await action()
    } catch (e) {
      setError(formatApiError(e))
    } finally {
      setBusy(false)
    }
  }
  const edit = () =>
    run(async () => {
      const href = await openDraft(id)
      if (href) router.push(href)
    })
  const takeOffline = () =>
    run(async () => {
      await apiFetch(`/v1/bundles/${id}/take-offline`, { method: 'POST', body: '{}' })
      setConfirmOffline(false)
      await load()
      setMessage('Nobody gets this bundle any more. Laptops drop it at their next sync.')
    })

  if (!bundle) return <p className="text-muted-foreground">{error ?? 'Loading…'}</p>

  const phase = phaseOf({ archived: Boolean(bundle.archivedAt), live: Boolean(live), latestStatus: latest?.status ?? null })
  const who = whoText(bundle.rollout.audience, bundle.rollout.teams)
  const upcoming = latest && live && latest.version > live.version ? latest : null
  // The version whose next step the panel is about.
  const moving = upcoming ?? (live ? null : latest)

  const servers = spec.mcpServers ?? []
  const fromConnectors = servers.filter((e) => 'connectorRef' in e)
  const laptopOnly = servers.filter((e) => !('connectorRef' in e))
  const direct = new Map(laptopOnly.flatMap((e) => (!('connectorRef' in e) && e.proxy === false && e.url ? [[e.id, e.url] as const] : [])))
  const connectorOf = (slug: string) => connectors.find((c) => c.slug === slug)
  // Going live is refused until these are enabled, so say it now and not on the button.
  const notEnabled = ((moving?.manifest as Manifest | undefined)?.spec.mcpServers ?? []).flatMap((e) => {
    const c = 'connectorRef' in e ? connectorOf(e.connectorRef) : undefined
    return c && c.status !== 'enabled' ? [c] : []
  })

  return (
    <>
      <span className="text-[13px] text-muted-foreground">
        <Link href="/bundles">← Bundles</Link>
      </span>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex max-w-[720px] flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="m-0 text-[28px] leading-9 font-semibold">{bundle.displayName}</h1>
            <span className={PHASE[phase].cls}>
              {PHASE[phase].label}
              {live ? ` · v${live.version}` : ''}
            </span>
          </div>
          {bundle.description ? <p className="m-0 text-muted-foreground">{bundle.description}</p> : null}
        </div>
        {!bundle.archivedAt && (!latest || latest.status === 'published' || latest.status === 'approved') ? (
          <button type="button" className="btn" disabled={busy} onClick={() => void edit()}>
            {latest ? 'Change what’s in it' : 'Add skills and connectors'}
          </button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="m-0 text-denied">
          {error}
        </p>
      ) : null}
      {message ? (
        <p role="status" className="m-0 rounded-[10px] border border-allowed-line bg-allowed-soft px-4 py-3">
          {message}
        </p>
      ) : null}
      {bundle.archivedAt ? <p className="m-0 text-muted-foreground">This bundle is archived and hidden from the catalog. Restore it to use it again.</p> : null}
      {moving && !bundle.archivedAt ? (
        <NextStep
          version={moving}
          who={who}
          nobodyChosen={who === 'nobody yet'}
          replaces={live?.version ?? null}
          bundleId={id}
          reviewId={hasRole('security') ? bundle.pendingReviewId : null}
          isAdmin={isAdmin}
          blocked={notEnabled.length > 0}
          onGoLive={() => setGoingLive(moving)}
        />
      ) : null}
      {moving && !bundle.archivedAt
        ? notEnabled.map((c) => (
            <Notice key={c.slug} link={{ label: `Open ${c.name}`, href: `/connectors/${encodeURIComponent(c.slug)}` }}>
              <b>{c.name}</b> isn’t enabled yet ({STATUS_LABEL[c.status].toLowerCase()}). v{moving.version} can go live once it is.
            </Notice>
          ))
        : null}
      {goingLive ? (
        <GoLiveDialog
          bundleName={bundle.displayName}
          version={goingLive}
          rollout={bundle.rollout}
          liveVersion={live?.version ?? null}
          onClose={() => setGoingLive(null)}
          onDone={(text) => {
            setGoingLive(null)
            setMessage(text)
            load().catch((e) => setError(formatApiError(e)))
          }}
        />
      ) : null}

      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(170px,100%),1fr))]">
        <div className="card px-4 py-3.5">
          <div className="flex items-center justify-between gap-2 text-[13px] text-muted-foreground">
            {live ? 'Who has it' : 'Who it’s for'}
            {live && isAdmin && !bundle.archivedAt ? (
              <button type="button" className="btn btn-sm -my-1" onClick={() => setGoingLive(live)}>
                Change
              </button>
            ) : null}
          </div>
          <div className="text-lg font-semibold">{capital(who)}</div>
        </div>
        <div className="card px-4 py-3.5">
          <div className="text-[13px] text-muted-foreground">Live version</div>
          <div className="text-lg font-semibold">{live ? `v${live.version}` : 'None'}</div>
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
              <span className="text-xs text-muted-foreground">your policies apply</span>
            </div>
            {fromConnectors.length === 0 ? <span className="py-3 text-muted-foreground">None.</span> : null}
            {fromConnectors.map((e) => {
              const c = connectorOf(entryId(e))
              return (
                <div key={entryId(e)} className="ds-list-item">
                  <VendorLogo name={c?.name ?? entryId(e)} icon={c?.icon} className="logo" />
                  <span className="flex-1">
                    <Link href={`/connectors/${entryId(e)}`} className="font-medium text-foreground no-underline hover:text-allowed">
                      {c?.name ?? entryId(e)}
                    </Link>
                    <br />
                    <span className="text-[13px] text-muted-foreground">
                      {c?.policy ?? 'Everything allowed'}
                      {c?.auth.type === 'oauth' ? ' · member signs in with own account' : ''}
                    </span>
                  </span>
                  <span className={c?.status === 'enabled' ? 'badge b-allow' : 'badge b-pend'}>{c?.status === 'enabled' ? 'via CheckRail' : c ? STATUS_LABEL[c.status] : 'missing'}</span>
                </div>
              )
            })}
          </section>

          {laptopOnly.length ? (
            <section className="card flex flex-col px-5 py-[18px]">
              <div className="flex items-baseline justify-between">
                <span className="kicker">Laptop only</span>
                <span className="text-xs text-muted-foreground">can’t run in the cloud</span>
              </div>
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
              <span className="pt-2 text-[13px] text-muted-foreground">Calls still go through CheckRail, so Policies and Activity cover them. Secrets never leave the laptop.</span>
            </section>
          ) : null}

          <section className="card flex flex-col px-5 py-[18px]">
            <div className="flex items-baseline justify-between">
              <span className="kicker">Skill packs</span>
              {spec.skillPackRefs?.length ? <span className="badge b-allow">dependencies checked on publish</span> : null}
            </div>
            {(spec.skillPackRefs ?? []).length === 0 ? <span className="py-3 text-muted-foreground">None.</span> : null}
            {(spec.skillPackRefs ?? []).map((r) => {
              const p = packs.find((x) => x.id === r.skillPackId || x.slug === r.skillPackId)
              return (
                <div key={r.skillPackId} className="ds-list-item">
                  <span className="logo">SK</span>
                  <span className="flex-1">
                    <b className="mono text-[13px] font-medium">{p?.slug ?? r.skillPackId}</b> <span className="text-[13px] text-muted-foreground">v{r.version}</span>
                    {p && p.displayName !== p.slug ? (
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
                <span className={v.id === live?.id ? 'badge b-allow' : v.status === 'published' ? 'badge' : PHASE[phaseOfStatus(v.status)].cls}>
                  {v.id === live?.id ? 'live' : v.status === 'published' ? 'not live' : PHASE[phaseOfStatus(v.status)].label.toLowerCase()}
                </span>
                {isAdmin && !bundle.archivedAt && v.status === 'published' && v.id !== live?.id && v.id !== moving?.id ? (
                  <button type="button" className="btn btn-sm" onClick={() => setGoingLive(v)}>
                    {live && v.version > live.version ? 'Use' : 'Go back to'} v{v.version}
                  </button>
                ) : null}
              </div>
            ))}
          </section>

          {isAdmin && bundle.assignments.length ? (
            <section className="card flex flex-wrap items-center justify-between gap-3 px-5 py-[18px]">
              <span className="flex-[1_1_260px] text-muted-foreground">
                {confirmOffline ? `${capital(who)} will lose everything in this bundle at their next sync.` : 'Take it away from everyone. You can put it back later, and it has to be offline before you archive it.'}
              </span>
              <span className="flex gap-2">
                {confirmOffline ? (
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setConfirmOffline(false)}>
                    Keep it live
                  </button>
                ) : null}
                <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => (confirmOffline ? void takeOffline() : setConfirmOffline(true))}>
                  {confirmOffline ? 'Yes, take it offline' : 'Take offline'}
                </button>
              </span>
            </section>
          ) : null}
          {bundle.assignments.length === 0 ? (
            <ArchiveActions
              kind="bundle"
              id={bundle.id}
              displayName={bundle.displayName}
              archivedAt={bundle.archivedAt}
              hasPublishedVersions={bundle.versions.some((v) => v.status === 'published')}
              archiveBlockers={bundle.archiveBlockers}
              onChanged={() => void load().catch((e) => setError(formatApiError(e)))}
            />
          ) : null}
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
                {preview(current, servers.map(entryId), direct)}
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

/** The one thing this version is waiting for, and who does it. */
function NextStep({
  version,
  who,
  nobodyChosen,
  replaces,
  bundleId,
  reviewId,
  isAdmin,
  blocked,
  onGoLive,
}: {
  version: { id: string; version: number; status: string }
  who: string
  nobodyChosen: boolean
  replaces: number | null
  bundleId: string
  reviewId: string | null
  isAdmin: boolean
  /** A connector in it isn't enabled yet. */
  blocked: boolean
  onGoLive: () => void
}) {
  const phase = phaseOfStatus(version.status)
  const done = { draft: 0, sent_back: 0, in_review: 1, ready: 2, unassigned: 2 }[phase]
  const v = `v${version.version}`
  const target = nobodyChosen ? 'the people you choose' : who
  const text: Record<typeof phase, string> = {
    draft: `${v} is a draft. Finish it and send it for review.`,
    sent_back: `The reviewer sent ${v} back. Open it to see why, fix it and send it again.`,
    in_review: `${v} is waiting for a security reviewer. Next, an admin puts it live for ${target}.`,
    ready: isAdmin ? `${v} is approved. Put it live for ${target}${replaces ? `, replacing v${replaces}` : ''}.` : `${v} is approved. An admin puts it live for ${target}.`,
    unassigned: replaces ? `${v} is published, but people still have v${replaces}.` : `${v} is published, but nobody gets it.${isAdmin ? ` Put it live for ${target}.` : ' An admin puts it live.'}`,
  }
  return (
    <section className="card flex flex-wrap items-center gap-x-8 gap-y-4 border-allowed-line px-5 py-4" aria-label="Next step">
      <ol className="m-0 flex list-none flex-wrap gap-x-5 gap-y-2 p-0" aria-label={`Progress of ${v}`}>
        {['Put together', 'Reviewed', 'Live'].map((label, i) => (
          <li key={label} className="flex items-center gap-2" aria-current={i === done ? 'step' : undefined}>
            <span className={`num ${i < done ? 'num-done' : i === done ? 'num-next' : ''}`}>{i < done ? '✓' : i + 1}</span>
            <span className={i === done ? 'font-medium' : 'text-muted-foreground'}>{label}</span>
          </li>
        ))}
      </ol>
      <span className="flex-[1_1_300px]">{text[phase]}</span>
      {phase === 'draft' || phase === 'sent_back' ? (
        <Link className="btn btn-primary" href={editPath(bundleId, version.id)}>
          {phase === 'draft' ? 'Continue' : 'Fix & resend'}
        </Link>
      ) : null}
      {phase === 'in_review' && reviewId ? (
        <Link className="btn btn-primary" href={`/review/${reviewId}`}>
          Review it
        </Link>
      ) : null}
      {(phase === 'ready' || phase === 'unassigned') && isAdmin ? (
        <button type="button" className="btn btn-primary" disabled={blocked} onClick={onGoLive}>
          {nobodyChosen ? 'Choose who gets it' : 'Go live'}
        </button>
      ) : null}
    </section>
  )
}
