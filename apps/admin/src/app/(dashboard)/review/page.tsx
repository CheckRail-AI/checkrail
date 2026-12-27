'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { Bot } from 'lucide-react'
import { presetOf } from '@checkrail-ai/mcp-governance/policy'
import type { ApiRule } from '@/components/connectors/policy-editor'
import type { Connector, TeamRef } from '@/components/connectors/types'
import { isNobody, reach, whoShort, whoText } from '@/components/audience-picker'
import { goLive, type Manifest, type Rollout } from '@/components/bundles/bundle'
import { capital } from '@/components/bundles/composer'
import { apiFetch, ApiError } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { useSession } from '@/lib/session'
import { useRbacGuard } from '@/lib/use-rbac-guard'

type Severity = 'high' | 'medium' | 'low' | 'info'

interface ReviewRow {
  id: string
  status: string
  severity: Severity | null
  artifactType: string
  bundleVersionId?: string | null
  createdAt: string
  bundle: { displayName: string; slug: string } | null
  bundleVersion: { version: number; status: string } | null
  skillPack: { displayName: string; slug: string } | null
  skillPackVersion: { id: string; version: number; status: string } | null
  connector?: { slug: string; name: string; status: string; createdByActorType: string } | null
  submittedBy: { email: string; name: string } | null
}

interface Finding {
  severity: Severity
  code: string
  title: string
  detail?: string
}

const RISK: Record<Severity, { cls: string; text: string }> = {
  high: { cls: 'badge b-deny', text: 'high risk' },
  medium: { cls: 'badge b-key', text: 'medium risk' },
  low: { cls: 'badge b-allow', text: 'low risk' },
  info: { cls: 'badge b-allow', text: 'low risk' },
}
const LEVEL: Record<Severity, string> = { high: 'badge b-deny', medium: 'badge b-key', low: 'badge b-pend', info: 'badge b-allow' }

const titleOf = (r: ReviewRow) =>
  r.connector?.name ?? (r.bundle ? `${r.bundle.displayName} · v${r.bundleVersion?.version}` : r.skillPack ? `${r.skillPack.displayName} · v${r.skillPackVersion?.version}` : 'Submission')
const kindOf = (r: ReviewRow) =>
  r.artifactType === 'connector'
    ? r.connector?.createdByActorType === 'agent'
      ? 'Connector · AI-drafted'
      : 'Connector'
    : r.artifactType === 'bundle'
      ? 'Bundle'
      : 'Skill pack'
const ago = (iso: string) => {
  const h = (Date.now() - new Date(iso).getTime()) / 3_600_000
  return h < 1 ? 'just now' : h < 24 ? `${Math.floor(h)} hour${Math.floor(h) === 1 ? '' : 's'} ago` : h < 48 ? 'yesterday' : `${Math.floor(h / 24)} days ago`
}

/**
 * Review: an inbox, not a destination. What someone without the
 * security role submitted, and what an AI tool drafted (ADR-0014). Bundles and
 * Skill packs share it when the org is licensed.
 */
export default function ReviewPage() {
  const { allowed } = useRbacGuard('security')
  const { me, hasRole } = useSession()
  const params = useSearchParams()
  const licensed = me?.entitlements?.checkrailAgent ?? true
  const [rows, setRows] = useState<ReviewRow[] | null>(null)
  const [selected, setSelected] = useState<string | null>(params.get('id'))
  const [findings, setFindings] = useState<Finding[] | null>(null)
  const [facts, setFacts] = useState<[string, string][]>([])
  const [signInReady, setSignInReady] = useState(true)
  /** The selected bundle and who it is for. */
  const [bundle, setBundle] = useState<{ id: string; rollout: Rollout } | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [decided, setDecided] = useState<Record<string, { word: string; cls: string; msg: string; href?: string }>>({})

  const load = useCallback(async () => {
    const d = await apiFetch<{ reviewRequests: ReviewRow[] }>('/v1/review-requests')
    setRows(d.reviewRequests.filter((r) => r.status === 'pending' && (licensed || r.artifactType === 'connector')))
  }, [licensed])

  useEffect(() => {
    if (!allowed) return
    load().catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [allowed, load])

  const sel = rows?.find((r) => r.id === selected) ?? rows?.[0] ?? null

  useEffect(() => {
    if (!sel) return
    let stale = false
    setFindings(null)
    setFacts([])
    setNote('')
    setSignInReady(true)
    setBundle(null)
    apiFetch<{ riskReport: { findings: Finding[] } }>(`/v1/review-requests/${sel.id}/risk-report`)
      .then((r) => !stale && setFindings(r.riskReport.findings))
      .catch(() => !stale && setFindings([]))
    if (sel.bundleVersionId) {
      apiFetch<{ bundleVersion: { bundleId: string; manifest: Manifest }; rollout: Rollout }>(`/v1/bundle-versions/${sel.bundleVersionId}`)
        .then(({ bundleVersion, rollout }) => {
          if (stale) return
          const { audience, teams, memberCount } = rollout
          const list = (xs: string[]) => xs.join(', ') || 'None'
          setBundle({ id: bundleVersion.bundleId, rollout })
          setFacts([
            [rollout.live ? 'Who has it now' : 'Who gets it', isNobody(audience) ? 'Not chosen yet' : `${capital(whoText(audience, teams))} · ${reach(audience, teams, memberCount).text}`],
            ['Skills', list((bundleVersion.manifest.spec.skillPackRefs ?? []).map((r) => `${r.skillPackId} v${r.version}`))],
            ['Connectors', list((bundleVersion.manifest.spec.mcpServers ?? []).map((e) => ('connectorRef' in e ? e.connectorRef : `${e.id} (laptop only)`)))],
          ])
        })
        .catch(() => undefined)
    }
    if (sel.connector) {
      const slug = encodeURIComponent(sel.connector.slug)
      Promise.all([
        apiFetch<{ connector: Connector & { members: number } }>(`/v1/connectors/${slug}`),
        apiFetch<{ rules: ApiRule[] }>(`/v1/tool-policy/rules?mcpServerId=${slug}`),
        apiFetch<{ tools: unknown[] }>(`/v1/mcp-servers/${slug}/tool-catalog`),
        apiFetch<{ teams: TeamRef[]; agentClients: { label: string | null; value: string }[] }>('/v1/tool-policy/subjects'),
      ])
        .then(([c, r, t, s]) => {
          if (stale) return
          const preset = presetOf(r.rules, c.connector.slug)
          const access = c.connector.access
          const who = access?.allMembers
            ? `All members · ${c.connector.members}`
            : access?.teamIds.length
              ? s.teams
                  .filter((x) => access.teamIds.includes(x.id))
                  .map((x) => `${x.name} · ${x.memberCount ?? 0} members`)
                  .join(', ')
              : 'Nobody yet'
          setFacts([
            ['What it may do', preset === 'read_only' ? 'Read-only' : preset === 'block_destructive' ? 'Block destructive' : r.rules.length ? 'Custom rules' : 'Everything'],
            ['Who', who],
            ['AI tools', s.agentClients.map((a) => a.label ?? a.value).join(', ') || '—'],
            ['Tools', t.tools.length ? `${t.tools.length} captured` : 'not captured yet'],
          ])
          setSignInReady(c.connector.auth.type !== 'oauth' || Boolean(c.connector.signIn?.configured))
        })
        .catch(() => undefined)
    }
    return () => {
      stale = true
    }
  }, [sel])

  async function decide(action: 'approve' | 'reject', { sendBack = false, live = false } = {}) {
    if (!sel) return
    setBusy(true)
    setError(null)
    try {
      await apiFetch(`/v1/review-requests/${sel.id}/${action}`, {
        method: 'POST',
        body: JSON.stringify({ ...(note.trim() ? { note: note.trim() } : {}), ...(sendBack ? { sendBack: true } : {}) }),
      })
      const who = sel.submittedBy?.name?.split(' ')[0] ?? 'The submitter'
      const name = titleOf(sel)
      const href = bundle && hasRole('editor') ? `/bundles/${bundle.id}` : undefined
      // The approval stands even when going live is refused; the bundle page offers it again.
      const goingLive = live && bundle ? await goLive(sel.bundleVersionId!, bundle.rollout.audience).then(() => 'live', (e) => formatApiError(e)) : null
      if (goingLive) {
        const msg = goingLive === 'live' ? `${name} is live for ${whoText(bundle!.rollout.audience, bundle!.rollout.teams)}.` : `${name} is approved, but not live yet: ${goingLive}`
        setDecided({ ...decided, [sel.id]: { word: goingLive === 'live' ? 'live' : 'approved', cls: goingLive === 'live' ? 'badge b-allow' : 'badge b-key', msg, href } })
        return
      }
      setDecided({
        ...decided,
        [sel.id]:
          action === 'approve'
            ? { word: sel.connector ? 'enabled' : 'approved', cls: 'badge b-allow', msg: `${name} is ${sel.connector ? 'live' : 'approved'}. ${bundle ? 'An admin puts it live from the bundle page.' : `${who} sees the decision in the console.`}`, href }
            : sendBack
              ? { word: 'sent back', cls: 'badge', msg: `Sent back to ${who} with your note.` }
              : { word: 'rejected', cls: 'badge b-deny', msg: `${name} was rejected. ${who} sees why.` },
      })
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { detail?: string } | undefined) : undefined
      setError(body?.detail ?? (err instanceof Error ? err.message : 'Request failed'))
    } finally {
      setBusy(false)
    }
  }

  if (!allowed) return null
  const waiting = rows?.filter((r) => !decided[r.id]).length ?? 0
  const done = sel ? decided[sel.id] : undefined
  const submitter = sel?.submittedBy?.name?.split(' ')[0] ?? 'the submitter'
  // Publishing and assigning stay an admin's call; an admin who reviews can make both at once.
  const canGoLive = hasRole('admin') && bundle !== null && !isNobody(bundle.rollout.audience)
  const accessNames = facts.find(([k]) => k === 'Who')?.[1]

  return (
    <>
      <div className="flex max-w-[680px] flex-col gap-1">
        <h1 className="m-0 text-[28px] leading-9 font-semibold">Review</h1>
        <p className="m-0 text-muted-foreground">
          Things someone without the security role submitted, and drafts an AI tool made through the CheckRail MCP Server. Nothing here
          reaches members until you enable it.
        </p>
      </div>
      {error ? <p className="m-0 text-denied">{error}</p> : null}
      {rows === null ? <div className="card h-40 animate-pulse" aria-label="Loading reviews" /> : null}
      {rows && rows.length === 0 ? (
        <div className="card card-dashed p-10 text-center text-muted-foreground">
          Nothing waiting. Connectors someone without the security role submits, and drafts from AI tools, land here.
        </div>
      ) : null}

      {rows && sel ? (
        <div className="flex flex-wrap items-start gap-6">
          <nav aria-label="Waiting for review" className="card flex max-w-[380px] flex-[1_1_300px] flex-col gap-0.5 p-2">
            <span className="kicker px-2.5 py-2">Waiting · {waiting}</span>
            {rows.map((r) => {
              const d = decided[r.id]
              const risk = RISK[r.severity ?? 'info']
              return (
                <button
                  key={r.id}
                  type="button"
                  className={`list-btn list-btn-stack ${r === sel ? 'list-btn-on' : ''}`}
                  aria-current={r === sel ? 'true' : undefined}
                  onClick={() => setSelected(r.id)}
                >
                  <span className="flex w-full justify-between gap-2">
                    <b className="font-semibold">{titleOf(r)}</b>
                    <span className={d ? d.cls : risk.cls}>{d ? d.word : risk.text}</span>
                  </span>
                  <span className="text-[13px] text-muted-foreground">
                    {r.connector?.createdByActorType === 'agent' ? 'Drafted by an AI tool for ' : 'Submitted by '}
                    {r.submittedBy?.name ?? r.submittedBy?.email ?? 'someone'}
                  </span>
                </button>
              )
            })}
          </nav>

          <section className="card flex min-w-0 flex-[999_1_520px] flex-col gap-5 p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex flex-col gap-1">
                <span className="kicker">{kindOf(sel)}</span>
                <h2 className="m-0 text-[22px] font-semibold">{titleOf(sel)}</h2>
                <span className="text-muted-foreground">
                  {sel.connector?.createdByActorType === 'agent' ? 'Drafted by an AI tool for ' : 'Submitted by '}
                  {sel.submittedBy?.name ?? sel.submittedBy?.email ?? 'someone'} · {ago(sel.createdAt)}
                </span>
              </div>
              <span className={signInReady ? RISK[sel.severity ?? 'info'].cls : 'badge b-pend'}>{signInReady ? RISK[sel.severity ?? 'info'].text : 'not ready'}</span>
            </div>

            {sel.connector?.createdByActorType === 'agent' ? (
              <div className="flex gap-3 rounded-[10px] border border-dashed border-input px-4 py-3.5">
                <Bot className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span>
                  <b>Drafted by an AI tool.</b>{' '}
                  <span className="text-muted-foreground">
                    It drafted this for {sel.submittedBy?.name ?? 'a member'}. AI tools can draft and submit — only a person with the security role can enable.
                  </span>
                </span>
              </div>
            ) : null}

            <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr))]">
              <div className="flex flex-col">
                <span className="kicker pb-1.5">Findings</span>
                {findings === null ? <span className="text-muted-foreground">Loading the risk report…</span> : null}
                {findings?.map((f) => (
                  <div key={`${f.code}-${f.title}`} className="flex gap-2.5 py-2">
                    <span className={`${LEVEL[f.severity]} flex-none`}>{f.severity === 'info' ? 'ok' : f.severity}</span>
                    <span>
                      {f.title}
                      {f.detail ? <span className="block text-[13px] text-muted-foreground">{f.detail}</span> : null}
                    </span>
                  </div>
                ))}
              </div>
              <div className="flex flex-col">
                <span className="kicker pb-1.5">What would change</span>
                {facts.map(([k, v]) => (
                  <div key={k} className="kv">
                    <span className="flex-none text-muted-foreground">{k}</span>
                    <span className="text-right">{v}</span>
                  </div>
                ))}
                {sel.connector ? null : (
                  <Link href={`/review/${sel.id}`} className="py-2">
                    Open the full review: changes, dependencies and risk signals →
                  </Link>
                )}
              </div>
            </div>

            {done ? (
              <div className="flex flex-wrap items-center gap-3 rounded-[10px] border border-border px-4 py-3.5">
                <span className={done.cls}>{done.word}</span>
                <span className="flex-[1_1_300px]">{done.msg}</span>
                {done.href ? (
                  <Link className="btn btn-sm" href={done.href}>
                    Open the bundle
                  </Link>
                ) : null}
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-2">
                  <label htmlFor="note" className="text-[13px] font-medium">
                    Note to {submitter} (needed to reject or send back)
                  </label>
                  <textarea id="note" rows={2} className="input" value={note} onChange={(e) => setNote(e.target.value)} />
                </div>
                <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
                  <button type="button" className="btn btn-danger" disabled={busy || !note.trim()} onClick={() => void decide('reject')}>
                    Reject
                  </button>
                  <button type="button" className="btn" disabled={busy || !note.trim()} onClick={() => void decide('reject', { sendBack: true })}>
                    Send back
                  </button>
                  <button type="button" className={canGoLive ? 'btn' : 'btn btn-primary'} disabled={busy || !signInReady} onClick={() => void decide('approve')}>
                    {sel.connector ? `Enable for ${accessNames?.split(' · ')[0] ?? 'members'}` : canGoLive ? 'Approve only' : `Approve v${sel.bundleVersion?.version ?? sel.skillPackVersion?.version ?? ''}`}
                  </button>
                  {canGoLive ? (
                    <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void decide('approve', { live: true })}>
                      Approve & go live for {whoShort(bundle!.rollout.audience, bundle!.rollout.teams)}
                    </button>
                  ) : null}
                </div>
                {!signInReady && sel.connector ? (
                  <span className="text-right text-[13px] text-muted-foreground">
                    Add the {sel.connector.name} OAuth app first — <Link href={`/connectors/${sel.connector.slug}?tab=signin`}>set up sign-in</Link>.
                  </span>
                ) : null}
              </>
            )}
          </section>
        </div>
      ) : null}
    </>
  )
}
