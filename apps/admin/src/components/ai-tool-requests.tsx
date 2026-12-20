'use client'

import Link from 'next/link'
import { useState } from 'react'
import { aiToolIcon, VendorLogo } from '@/components/connectors/vendor-logo'
import { apiFetch, ApiError } from '@/lib/api'

export interface AiToolRequest {
  id: string
  status: 'open' | 'decided'
  decision: 'approved' | 'approved_for_teams' | 'blocked' | null
  reason: string | null
  createdAt: string
  member: { id: string; name: string | null; email: string | null; teams: { id: string; name: string }[] }
  entry: { id: string; kind: string; label: string | null; value: string }
}

/** Open requests grouped by the AI tool they ask for: one decision answers them all. */
export interface RequestGroup {
  entry: AiToolRequest['entry']
  requests: AiToolRequest[]
  since: string
}

export function groupRequests(requests: AiToolRequest[]): RequestGroup[] {
  const groups = new Map<string, RequestGroup>()
  for (const r of requests.filter((x) => x.status === 'open')) {
    const g = groups.get(r.entry.id) ?? { entry: r.entry, requests: [], since: r.createdAt }
    g.requests.push(r)
    if (r.createdAt < g.since) g.since = r.createdAt
    groups.set(r.entry.id, g)
  }
  return [...groups.values()]
}

export const nameOf = (m: { name: string | null; email: string | null }) => m.name ?? m.email ?? 'A member'

export function ago(iso: string) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

const KIND_LABEL: Record<string, string> = { client_id: 'Client ID', redirect_uri: 'Redirect', client_target: 'Client' }

/**
 * "Raycast AI wants access": who tried, why, and Approve for all
 * members / for Teams / Block. Reasons are the Members' own text, rendered as text.
 * `full` adds the AI tools page's "What it says it is" and Team chips; Home links there instead.
 */
export function AiToolRequestCard({
  group,
  teams,
  full,
  onDecided,
}: {
  group: RequestGroup
  teams: { id: string; name: string }[]
  full?: boolean
  onDecided: () => void
}) {
  const [picking, setPicking] = useState(false)
  const [chosen, setChosen] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ cls: string; badge: string; msg: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const name = group.entry.label ?? group.entry.value
  const [first, ...rest] = group.requests
  const withReason = group.requests.find((r) => r.reason)

  async function decide(action: 'approve' | 'block', teamIds: string[] = []) {
    setBusy(true)
    setError(null)
    try {
      await apiFetch(`/v1/agent-client-allowlist/entries/${group.entry.id}/${action}`, {
        method: 'POST',
        body: JSON.stringify(action === 'approve' && teamIds.length ? { teamIds } : {}),
      })
      const who = group.requests.length === 1 ? nameOf(first!.member) : `${nameOf(first!.member)} and ${rest.length} other${rest.length === 1 ? '' : 's'}`
      const teamNames = teams.filter((t) => teamIds.includes(t.id)).map((t) => t.name).join(', ')
      setDone(
        action === 'block'
          ? { cls: 'badge b-deny', badge: 'blocked', msg: `${name} is blocked. Members who try it see that it isn’t allowed.` }
          : teamIds.length
            ? { cls: 'badge b-allow', badge: 'approved', msg: `${name} approved for ${teamNames}. Members there can finish connecting.` }
            : { cls: 'badge b-allow', badge: 'approved', msg: `${name} approved for all members. ${who} can finish connecting.` },
      )
      onDecided()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Request failed')
    } finally {
      setBusy(false)
    }
  }

  if (done) {
    return (
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card px-[18px] py-3.5">
        <span className={done.cls}>{done.badge}</span>
        <span className="flex-[1_1_300px]">{done.msg}</span>
      </div>
    )
  }

  const tried =
    rest.length === 0 ? `${nameOf(first!.member)} tried to connect it.` : `${nameOf(first!.member)} and ${rest.length} other${rest.length === 1 ? '' : 's'} tried to connect it.`
  const buttons = (
    <div className="flex flex-wrap gap-2">
      <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void decide('approve')}>
        Approve for all members
      </button>
      {full ? (
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy || (picking && chosen.length === 0)}
          onClick={() => (picking ? void decide('approve', chosen) : setPicking(true))}
        >
          {picking ? 'Approve for selected Teams' : 'Approve for Teams…'}
        </button>
      ) : (
        <Link className="btn btn-sm" href="/ai-tools">
          Approve for Teams…
        </Link>
      )}
      <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => void decide('block')}>
        Block
      </button>
    </div>
  )

  if (!full) {
    return (
      <div className="flex flex-col gap-2.5 rounded-[10px] border border-dashed border-input p-3.5">
        <div className="flex flex-wrap justify-between gap-3">
          <b>{name} wants access</b>
          <span className="text-xs text-muted-foreground">AI tools · {ago(group.since)}</span>
        </div>
        <span className="text-muted-foreground">
          {tried}
          {withReason ? (
            <>
              {' '}
              {nameOf(withReason.member)} wrote: <i className="whitespace-pre-wrap">“{withReason.reason}”</i>
            </>
          ) : null}
        </span>
        {buttons}
        {error ? <span className="text-[13px] text-denied">{error}</span> : null}
      </div>
    )
  }

  return (
    <section
      aria-label={`Pending request: ${name}`}
      className="flex flex-col gap-3.5 rounded-xl border border-dashed border-input bg-card px-6 py-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <VendorLogo name={name} icon={aiToolIcon(name)} className="logo" />
          <div className="flex flex-col">
            <b>{name} wants access</b>
            <span className="text-[13px] text-muted-foreground">First tried {ago(group.since)} · not on your list yet</span>
          </div>
        </div>
        <span className="badge b-pend">needs approval</span>
      </div>
      <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr))]">
        <div className="flex flex-col gap-2">
          <span className="kicker">Who tried</span>
          <div className="flex flex-col gap-1.5">
            {group.requests.map((r) => (
              <span key={r.id}>
                <b className="font-medium">{nameOf(r.member)}</b>{' '}
                <span className="text-muted-foreground">
                  {r.member.teams.length ? `· ${r.member.teams.map((t) => t.name).join(', ')} ` : ''}
                  {r.reason ? '·' : '· no reason given'}
                </span>{' '}
                {r.reason ? <i className="whitespace-pre-wrap text-muted-foreground">“{r.reason}”</i> : null}
              </span>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <span className="kicker">What it says it is</span>
          <div className="kv py-1.5">
            <span className="text-muted-foreground">Name</span>
            <span>{name}</span>
          </div>
          <div className="kv py-1.5">
            <span className="text-muted-foreground">{KIND_LABEL[group.entry.kind] ?? group.entry.kind}</span>
            <span className="mono text-xs break-all">{group.entry.value}</span>
          </div>
        </div>
      </div>
      {picking ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Approve for Teams">
          <span className="text-muted-foreground">Approve for</span>
          {teams.length === 0 ? <span className="text-muted-foreground">— no Teams yet</span> : null}
          {teams.map((t) => {
            const on = chosen.includes(t.id)
            return (
              <button
                key={t.id}
                type="button"
                aria-pressed={on}
                className={on ? 'chip chip-on' : 'chip'}
                onClick={() => setChosen(on ? chosen.filter((x) => x !== t.id) : [...chosen, t.id])}
              >
                {t.name}
              </button>
            )
          })}
        </div>
      ) : null}
      {buttons}
      {error ? <span className="text-[13px] text-denied">{error}</span> : null}
    </section>
  )
}
