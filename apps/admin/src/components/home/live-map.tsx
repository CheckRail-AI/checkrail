'use client'

import Link from 'next/link'
import { Lock } from 'lucide-react'
import type { Outcome } from '@/components/usage/outcomes'

export interface HomeData {
  since: string
  totals: { calls: number; allowed: number; errors: number; denied: number; notLinked: number; notApproved: number }
  /** The last 7 days. Absent from older APIs. */
  week?: { calls: number; denied: number; people: number }
  members: { active: number; sso: string | null }
  aiTools: { client: string; name: string; calls: number; members: number }[]
  allowedAiTools: number
  requested: { entryId: string; name: string; tried: number }[]
  laptop: { calls: number; clients: string[] }
  policy: { rules: number }
  linkedAccounts: number
  lastCall: ActivityRow | null
  connectors: {
    slug: string
    name: string
    status: string | null
    calls: number
    denied: number
    linked: number
    policy: string
    submittedBy: string | null
  }[]
  needsYou: {
    aiToolRequests: number
    reviews: { id: string; title: string; submittedBy: string }[]
    otherReviews: number
    /** `firstSeen`: tools in the first listing, when that is all there is to decide. */
    toolChanges: { slug: string; name: string; decisions: number; firstSeen: number }[]
    unannotated: { slug: string; name: string; count: number }[]
  }
  recent: ActivityRow[]
}

export interface ActivityRow {
  at: string
  outcome: Outcome
  member: { id: string; name: string | null; email: string | null }
  aiTool: string | null
  mcpServerId: string | null
  toolName: string | null
}

const n = (x: number) => x.toLocaleString()
const plural = (x: number, one: string, many = `${one}s`) => `${n(x)} ${x === 1 ? one : many}`

/** A horizontal arrow at a row of the map (rows are 100px apart, nodes 76px tall). */
function Arrow({ left, top, length = 115, tone = 'plain', dashed }: { left: number; top: number; length?: number; tone?: 'plain' | 'key' | 'core'; dashed?: boolean }) {
  const stroke = tone === 'key' ? 'var(--credential)' : tone === 'core' ? 'var(--allowed-line)' : 'var(--input)'
  return (
    <svg
      aria-hidden
      width={119}
      height={8}
      className="absolute overflow-visible"
      style={{ left, top, fill: 'none', stroke, strokeWidth: 2, strokeLinecap: 'round', strokeDasharray: dashed ? '6 6' : undefined }}
    >
      <path d={`M 0 4 L ${length} 4`} />
      {dashed ? null : <path d={`M ${length - 4} 0 L ${length + 2} 4 L ${length - 4} 8 Z`} style={{ fill: stroke, stroke: 'none' }} />}
    </svg>
  )
}

const rowTop = (i: number) => 48 + i * 100

/**
 * Home, the live map: AI tools → CheckRail's checks → connectors, the sales
 * diagram with the last 24 hours in it. Empty columns are the setup steps; the
 * right column collapses past four; an unlicensed org sees a ghost Laptops node.
 */
export function LiveMap({ data, licensed }: { data: HomeData; licensed: boolean }) {
  const { totals } = data
  const noTools = data.aiTools.length === 0 && data.requested.length === 0
  const noConnectors = data.connectors.length === 0

  // Left: up to three AI tools (or two plus "+N more"), then a requested one, then laptops.
  const toolSlots = data.requested.length ? 2 : 3
  const shownTools = data.aiTools.length > toolSlots ? data.aiTools.slice(0, toolSlots - 1) : data.aiTools.slice(0, toolSlots)
  const moreTools = data.aiTools.length - shownTools.length
  const requested = data.requested[0]

  // Right: up to four nodes; past four, three and "+N more".
  const live = data.connectors.filter((c) => c.status !== 'in_review' && c.status !== 'draft' && c.status !== 'needs_sign_in_setup')
  const review = data.connectors.find((c) => c.status === 'in_review')
  const scaled = data.connectors.length > 4
  const shownConnectors = scaled ? live.slice(0, 3) : live.slice(0, review ? 3 : 4)
  const keyIndex = shownConnectors.findIndex((c) => c.linked > 0)

  const whichBadge = data.requested.length
    ? { cls: 'badge b-pend', text: `${data.requested.length} to review` }
    : data.allowedAiTools
      ? { cls: 'badge b-allow', text: 'allowed' }
      : { cls: 'badge b-pend', text: 'set up' }
  const what = data.policy.rules
    ? { text: `${plural(data.policy.rules, 'rule')} · ${n(totals.denied)} denied`, cls: totals.denied ? 'badge b-deny' : 'badge b-allow', badge: totals.denied ? `${n(totals.denied)} denied` : 'enforced' }
    : { text: noConnectors ? 'Rules start with a connector' : 'Every tool allowed', cls: 'badge b-pend', badge: 'none' }
  const last = data.lastCall

  return (
    <div className="card overflow-x-auto px-8 py-7">
      <div className="relative mx-auto h-[640px] w-[1080px]">
        <div className="kicker absolute top-0 left-0 w-[260px] text-center">AI tools</div>
        <div className="kicker absolute top-0 left-[380px] w-[320px] text-center">CheckRail</div>
        <div className="kicker absolute top-0 left-[820px] w-[260px] text-center">Connectors</div>

        {/* SSO → CheckRail */}
        <svg aria-hidden width={8} height={49} className="absolute top-[511px] left-[536px] overflow-visible" style={{ fill: 'none', stroke: 'var(--allowed-line)', strokeWidth: 2, strokeLinecap: 'round' }}>
          <path d="M 4 49 L 4 6" />
          <path d="M 0 8 L 4 1 L 8 8 Z" style={{ fill: 'var(--allowed-line)', stroke: 'none' }} />
        </svg>
        <div className="mono absolute top-[527px] left-[556px] w-[190px] text-[13px] leading-4 text-muted-foreground">signs members in once</div>

        {/* Left column */}
        {noTools ? (
          <>
            <Arrow left={260} top={82} dashed />
            <Link className="node ghost" href="/ai-tools" style={{ left: 0, top: 48, width: 260, height: 76 }}>
              <b>+ Connect an AI tool</b>
              <span className="text-[13px] text-muted-foreground">Claude, ChatGPT, Gemini, Copilot</span>
            </Link>
            <div className="absolute top-[160px] left-0 w-[260px] text-center text-[13px] leading-5 text-pretty text-muted-foreground">
              Add CheckRail as one connector in your AI tool. Every call then comes through here.
            </div>
          </>
        ) : null}
        {shownTools.map((t, i) => (
          <span key={t.client}>
            <Arrow left={260} top={rowTop(i) + 34} />
            <Link className="node" href={`/ai-tools?tool=${encodeURIComponent(t.client)}`} style={{ left: 0, top: rowTop(i), width: 260, height: 76 }}>
              <span className="flex justify-between gap-2">
                <b className="truncate">{t.name}</b>
                <span className="mono shrink-0 text-xs text-muted-foreground">{plural(t.calls, 'call')}</span>
              </span>
              <span className="text-[13px] text-muted-foreground">hosted · {plural(t.members, 'member')}</span>
            </Link>
          </span>
        ))}
        {moreTools > 0 ? (
          <>
            <Arrow left={260} top={rowTop(shownTools.length) + 34} />
            <Link className="node bg-secondary" href="/ai-tools" style={{ left: 0, top: rowTop(shownTools.length), width: 260, height: 76 }}>
              <b>+{moreTools} more AI tools</b>
              <span className="text-[13px] text-muted-foreground">{data.aiTools.slice(shownTools.length, shownTools.length + 3).map((t) => t.name).join(', ')}</span>
            </Link>
          </>
        ) : null}
        {requested ? (
          <>
            <Arrow left={260} top={282} length={96} dashed />
            <div className="mono absolute top-[254px] left-[280px] w-20 text-center text-[13px] leading-4 text-muted-foreground">held</div>
            <Link className="node ghost" href="/ai-tools" style={{ left: 0, top: 248, width: 260, height: 76 }}>
              <span className="flex justify-between gap-2">
                <b className="truncate">{requested.name}</b>
                <span className="badge b-pend">requested</span>
              </span>
              <span className="text-[13px] text-muted-foreground">{plural(requested.tried, 'member')} tried · not approved</span>
            </Link>
          </>
        ) : null}
        {!noTools && licensed ? (
          <>
            <Arrow left={260} top={382} />
            <Link className="node" href="/devices" style={{ left: 0, top: 348, width: 260, height: 76 }}>
              <span className="flex justify-between gap-2">
                <b className="truncate">{data.laptop.clients.length ? data.laptop.clients.slice(0, 2).join(', ') : 'Laptops'}</b>
                <span className="mono shrink-0 text-xs text-muted-foreground">{plural(data.laptop.calls, 'call')}</span>
              </span>
              <span className="text-[13px] text-muted-foreground">laptops · via CheckRail Agent</span>
            </Link>
          </>
        ) : null}
        {!noTools && !licensed ? (
          <Link className="node ghost gap-1" href="/checkrail-agent" style={{ left: 0, top: 348, width: 260, height: 112 }}>
            <b className="flex items-center gap-2">
              <Lock className="size-4" aria-hidden />
              Laptops
            </b>
            <span className="text-[13px] leading-[18px] text-muted-foreground">
              Cursor and Claude Code on laptops can call MCP servers directly. CheckRail can’t see those calls.
            </span>
            <span className="text-[13px] text-allowed">See what’s installed →</span>
          </Link>
        ) : null}

        {/* CheckRail: the checks */}
        <div
          className="absolute top-10 left-[380px] box-border flex h-[470px] w-[320px] flex-col gap-2 rounded-2xl border-2 border-primary p-4"
          style={{ background: 'var(--core)' }}
        >
          <div className="flex items-baseline justify-between px-1 pb-1">
            <span className="text-[22px] leading-7 font-bold text-allowed">CheckRail</span>
            <span className="mono text-xs text-muted-foreground">checks every call</span>
          </div>
          <Link className="check" href="/people/members">
            <span className="flex min-w-0 flex-col">
              <span className="text-xs text-muted-foreground">Who is asking?</span>
              <b className="truncate">
                {plural(data.members.active, 'member')} via {data.members.sso ?? 'sign-in'}
              </b>
            </span>
            <span className="badge b-allow">active</span>
          </Link>
          <Link className="check" href="/ai-tools">
            <span className="flex min-w-0 flex-col">
              <span className="text-xs text-muted-foreground">Which AI tool?</span>
              <b className="truncate">
                {data.allowedAiTools || data.requested.length
                  ? `${n(data.allowedAiTools)} allowed${data.requested.length ? ` · ${n(data.requested.length)} requested` : ''}`
                  : 'No AI tools yet'}
              </b>
            </span>
            <span className={whichBadge.cls}>{whichBadge.text}</span>
          </Link>
          <Link className="check" href="/policies">
            <span className="flex min-w-0 flex-col">
              <span className="text-xs text-muted-foreground">What may it do?</span>
              <b className="truncate">{what.text}</b>
            </span>
            <span className={what.cls}>{what.badge}</span>
          </Link>
          <Link className="check check-key" href="/connectors">
            <span className="flex min-w-0 flex-col">
              <span className="text-xs text-muted-foreground">Whose key?</span>
              <b className="truncate">{data.linkedAccounts ? plural(data.linkedAccounts, 'linked account') : 'No linked accounts yet'}</b>
            </span>
            <span className="badge b-key">encrypted</span>
          </Link>
          <Link className="check h-[72px] border-dashed bg-transparent" href="/activity">
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">
                Usage log · {totals.calls ? `${n(totals.calls)} calls, 24h` : 'waiting for the first call'}
              </span>
              <span className="mono truncate text-[13px]">
                {last
                  ? `${last.member.name ?? last.member.email ?? 'someone'} · ${last.aiTool ?? 'AI tool'} · ${last.mcpServerId}__${last.toolName}`
                  : '—'}
              </span>
            </span>
          </Link>
        </div>

        {/* Right column */}
        {noConnectors ? (
          <>
            <Arrow left={700} top={82} dashed />
            <Link className="node ghost" href="/connectors/new" style={{ left: 820, top: 48, width: 260, height: 76 }}>
              <b>+ Add a connector</b>
              <span className="text-[13px] text-muted-foreground">GitHub, Jira, Slack, Linear…</span>
            </Link>
            <div className="absolute top-[160px] left-[820px] w-[260px] text-center text-[13px] leading-5 text-pretty text-muted-foreground">
              The services your AI tools reach — each member signs in with their own account.
            </div>
          </>
        ) : null}
        {shownConnectors.map((c, i) => (
          <span key={c.slug}>
            <Arrow left={700} top={rowTop(i) + 34} tone={i === keyIndex ? 'key' : 'plain'} />
            {i === keyIndex ? (
              <div className="mono absolute w-[104px] text-center text-xs leading-4 text-credential" style={{ left: 708, top: rowTop(i) + 6 }}>
                member’s token
              </div>
            ) : null}
            <Link
              className="node"
              href={`/connectors/${c.slug}`}
              style={{ left: 820, top: rowTop(i), width: 260, height: 76, borderColor: i === keyIndex ? 'var(--credential-line)' : undefined }}
            >
              <span className="flex justify-between gap-2">
                <b className="truncate">{c.name}</b>
                <span className="mono shrink-0 text-xs text-muted-foreground">{plural(c.calls, 'call')}</span>
              </span>
              <span className="truncate text-[13px] text-muted-foreground">
                {n(c.linked)} linked · {c.policy}
              </span>
            </Link>
          </span>
        ))}
        {scaled ? (
          <>
            <Arrow left={700} top={382} />
            <Link className="node bg-secondary" href="/connectors" style={{ left: 820, top: 348, width: 260, height: 76 }}>
              <b>+{data.connectors.length - shownConnectors.length} more connectors</b>
              <span className="truncate text-[13px] text-muted-foreground">
                {data.connectors.filter((c) => !shownConnectors.includes(c)).slice(0, 4).map((c) => c.name).join(', ')}
              </span>
            </Link>
          </>
        ) : review ? (
          <>
            <Arrow left={700} top={rowTop(shownConnectors.length) + 34} dashed />
            <Link className="node ghost" href="/review" style={{ left: 820, top: rowTop(shownConnectors.length), width: 260, height: 76 }}>
              <span className="flex justify-between gap-2">
                <b className="truncate">{review.name}</b>
                <span className="badge b-pend">in review</span>
              </span>
              <span className="text-[13px] text-muted-foreground">submitted by {review.submittedBy ?? 'someone'}</span>
            </Link>
          </>
        ) : null}

        <Link className="node items-center text-center" href="/settings/sso" style={{ left: 420, top: 560, width: 240, height: 64 }}>
          <b>Company SSO</b>
          <span className="text-[13px] text-muted-foreground">{data.members.sso ?? 'Not set up'} · Settings › SSO</span>
        </Link>
      </div>
    </div>
  )
}
