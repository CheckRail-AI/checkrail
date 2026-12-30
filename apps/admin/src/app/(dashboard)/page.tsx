'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { SlidersHorizontal } from 'lucide-react'
import { AiToolRequestCard, groupRequests, type AiToolRequest } from '@/components/ai-tool-requests'
import { activeSteps, progress, skipStep, useHomeSections, useOnboarding, type Onboarding } from '@/components/get-started'
import { LiveMap, type HomeData } from '@/components/home/live-map'
import { Welcome } from '@/components/home/welcome'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { OutcomeBadge } from '@/components/usage/outcomes'
import { apiFetch } from '@/lib/api'
import { useSession } from '@/lib/session'
import { UpdateDialog } from '@/components/update-dialog'
import { useUpdates } from '@/lib/updates'

/** Connectors with tool changes listed under Needs you before the rest fold. */
const MAX_TOOL_CHANGES = 4

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

function NeedsLink({ href, title, sub, cta }: { href: string; title: string; sub: string; cta: string }) {
  return (
    <Link href={href} className="flex justify-between gap-3 rounded-[10px] border border-border p-3.5 text-foreground no-underline hover:border-allowed-line">
      <span className="flex flex-col gap-0.5">
        <b>{title}</b>
        <span className="text-muted-foreground">{sub}</span>
      </span>
      <span className="whitespace-nowrap text-allowed">{cta} →</span>
    </Link>
  )
}

/** Get started, summarised on Home until setup is done or this admin hides it. */
function SetupBanner({ data, onHide, attempt }: { data: Onboarding; onHide: () => void; attempt: (action: Promise<void>) => void }) {
  const steps = activeSteps(data)
  const { done, total, next } = progress(data)
  if (!next) return null
  return (
    <section className="card flex flex-col gap-4 border-allowed-line px-6 py-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-[1_1_360px] flex-col gap-1">
          <span className="kicker">Get started · {done} of {total} done</span>
          <b className="text-lg leading-[26px]">Next: {next.title.charAt(0).toLowerCase() + next.title.slice(1)}</b>
          <span className="text-muted-foreground">
            {next.summary}. About {next.minutes} minutes.
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link className="btn btn-primary" href={next.href}>
            {next.cta}
          </Link>
          <Link className="btn" href="/get-started">
            See all steps
          </Link>
          {next.optional ? (
            <button type="button" className="btn btn-ghost" onClick={() => attempt(skipStep(next.key, true))}>
              Skip this step
            </button>
          ) : null}
          <button type="button" className="btn btn-ghost" onClick={onHide}>
            Hide guide
          </button>
        </div>
      </div>
      <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} aria-label="Setup progress">
        <div style={{ width: `${(done / total) * 100}%` }} />
      </div>
      <ol className="m-0 flex list-none flex-wrap gap-2 p-0">
        {steps.map((s, i) => (
          <li
            key={s.key}
            className={data.steps[s.key]?.done ? 'badge b-allow' : s === next ? 'badge border-primary text-foreground' : 'badge b-pend'}
          >
            {i + 1} · {s.short}
            {data.steps[s.key]?.skipped && !data.steps[s.key]?.done ? ' (skipped)' : ''}
          </li>
        ))}
      </ol>
    </section>
  )
}

export default function HomePage() {
  const router = useRouter()
  const { me, hasRole } = useSession()
  const isAdmin = hasRole('admin')
  const [data, setData] = useState<HomeData | null>(null)
  const [requests, setRequests] = useState<AiToolRequest[]>([])
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([])
  const [error, setError] = useState<string | null>(null)
  const [allChanges, setAllChanges] = useState(false)
  const { isHidden, setHidden } = useHomeSections()
  const { data: onboarding } = useOnboarding(isAdmin)
  const setupLeft = onboarding ? Boolean(progress(onboarding).next) : false
  const [notice, setNotice] = useState<string | null>(null)
  const updates = useUpdates()
  const fixes = updates?.releases.filter((r) => r.security) ?? []
  const [updating, setUpdating] = useState(false)

  // Home is the admin's map; everyone else lands where their work is.
  useEffect(() => {
    if (isAdmin || !me) return
    if (!me.organization && me.isPlatformOperator) router.replace('/operator/organizations')
    else if (hasRole('security') || hasRole('editor')) router.replace('/connectors')
    else router.replace('/me/access')
  }, [isAdmin, me, hasRole, router])

  const load = useCallback(async () => {
    const [home, reqs, t] = await Promise.all([
      apiFetch<HomeData>('/v1/home'),
      apiFetch<{ requests: AiToolRequest[] }>('/v1/agent-client-allowlist/requests').catch(() => ({ requests: [] })),
      apiFetch<{ teams: { id: string; name: string }[] }>('/v1/teams').catch(() => ({ teams: [] })),
    ])
    setData(home)
    setRequests(reqs.requests)
    setTeams(t.teams)
  }, [])

  useEffect(() => {
    if (!isAdmin) return
    load().catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [isAdmin, load])

  if (!isAdmin) return null
  const org = me?.organization?.name ?? 'your organization'
  const groups = groupRequests(requests)
  const needs = data
    ? groups.length + data.needsYou.reviews.length + (data.needsYou.otherReviews ? 1 : 0) + data.needsYou.unannotated.length + data.needsYou.toolChanges.length + (fixes.length ? 1 : 0)
    : 0
  const attempt = (action: Promise<void>, done: string | null = null) => {
    setNotice(null)
    action.then(() => setNotice(done)).catch(() => setNotice('That did not save. Try again.'))
  }
  const hide = (section: 'guide' | 'welcome', what: string) =>
    attempt(setHidden(section, true), `${what} hidden, just for you. Bring it back any time from Customize.`)
  const isNew = data ? data.aiTools.length === 0 && data.connectors.length === 0 : false

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="m-0 text-[28px] leading-9 font-semibold">Home</h1>
          <p className="m-0 text-muted-foreground">What can reach what at {org}, right now.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <span className="badge h-10 rounded-lg px-3.5">Last 24 hours</span>
          <DropdownMenu>
            <DropdownMenuTrigger className="btn">
              <SlidersHorizontal className="size-4" aria-hidden />
              Customize
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuGroup>
                <DropdownMenuLabel>Show on your Home</DropdownMenuLabel>
                <DropdownMenuCheckboxItem checked={!isHidden('welcome')} onCheckedChange={(on) => attempt(setHidden('welcome', !on))}>
                  Welcome and stats
                </DropdownMenuCheckboxItem>
                {/* Setup finished: there is no guide left to show. */}
                {setupLeft ? (
                  <DropdownMenuCheckboxItem checked={!isHidden('guide')} onCheckedChange={(on) => attempt(setHidden('guide', !on))}>
                    Setup guide
                  </DropdownMenuCheckboxItem>
                ) : null}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Link className="btn" href="/ai-tools">
            Connect an AI tool
          </Link>
          <Link className="btn btn-primary" href="/connectors/new">
            Add connector
          </Link>
        </div>
      </div>

      <div role="status" className={notice ? 'text-[13px] text-muted-foreground' : 'sr-only'}>
        {notice}
      </div>
      {data?.week && !isHidden('welcome') ? (
        <Welcome data={data} week={data.week} name={me?.user.name} onHide={() => hide('welcome', 'Welcome')} />
      ) : null}
      {!onboarding || isHidden('guide') ? null : <SetupBanner data={onboarding} attempt={attempt} onHide={() => hide('guide', 'Setup guide')} />}

      {error && !data ? <p className="text-denied">Home did not load: {error}</p> : null}
      {!data && !error ? <div className="card h-[640px] animate-pulse" aria-label="Loading the map" /> : null}
      {data ? <LiveMap data={data} licensed={me?.entitlements?.checkrailAgent ?? true} /> : null}

      {data ? (
        <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(440px,100%),1fr))]">
          <section className="card flex flex-col gap-3 px-6 py-5">
            <div className="flex items-center justify-between">
              <h2 className="m-0 text-base font-semibold">Needs you</h2>
              <span className="mono text-xs text-muted-foreground">{needs === 1 ? '1 item' : `${needs} items`}</span>
            </div>
            {needs === 0 ? (
              <p className="m-0 text-muted-foreground">
                {isNew
                  ? 'Nothing yet. AI-tool requests from members and connectors waiting for review land here.'
                  : 'Nothing needs you right now.'}
              </p>
            ) : null}
            {updates && fixes.length ? (
              <>
                <button
                  type="button"
                  onClick={() => setUpdating(true)}
                  className="flex cursor-pointer justify-between gap-3 rounded-[10px] border border-credential-line bg-credential-soft p-3.5 text-left"
                >
                  <span className="flex flex-col gap-0.5">
                    <b>Security update available</b>
                    <span className="text-muted-foreground">
                      {fixes.map((r) => `v${r.version}`).join(', ')} {fixes.length === 1 ? 'fixes' : 'fix'} a security issue. You run v{updates.current}.
                    </span>
                  </span>
                  <span className="whitespace-nowrap text-credential">See how to update →</span>
                </button>
                <UpdateDialog updates={updates} open={updating} onOpenChange={setUpdating} />
              </>
            ) : null}
            {groups.map((g) => (
              <AiToolRequestCard key={g.entry.id} group={g} teams={teams} onDecided={() => void load()} />
            ))}
            {data.needsYou.reviews.map((r) => (
              <NeedsLink key={r.id} href={`/review?id=${r.id}`} title={r.title} sub={`Submitted by ${r.submittedBy} · needs the security role`} cta="Review" />
            ))}
            {data.needsYou.otherReviews ? (
              <NeedsLink
                href="/review"
                title={`${data.needsYou.otherReviews} Bundle and Skill pack review${data.needsYou.otherReviews === 1 ? '' : 's'} waiting`}
                sub="CheckRail Agent items share the inbox"
                cta="Review"
              />
            ) : null}
            {data.needsYou.unannotated.map((u) => (
              <NeedsLink
                key={u.slug}
                href={`/connectors/${u.slug}?tab=policy`}
                title={`${u.count} ${u.name} tool${u.count === 1 ? ' has' : 's have'} no safety annotation`}
                sub="They’re allowed by the preset. Decide each one."
                cta="Open policy"
              />
            ))}
            {data.needsYou.toolChanges.slice(0, allChanges ? undefined : MAX_TOOL_CHANGES).map((t) => (
              <NeedsLink
                key={`changes:${t.slug}`}
                href={`/connectors/${encodeURIComponent(t.slug)}?tab=changes`}
                title={
                  t.firstSeen
                    ? `${t.name}: ${t.firstSeen} tool${t.firstSeen === 1 ? '' : 's'} seen for the first time`
                    : `${t.name}: ${t.decisions} tool change${t.decisions === 1 ? ' needs' : 's need'} a decision`
                }
                sub={t.firstSeen ? 'Check the list, deny any you don’t want, accept the rest.' : 'See what changed, then keep or deny each tool.'}
                cta="Review"
              />
            ))}
            {data.needsYou.toolChanges.length > MAX_TOOL_CHANGES && !allChanges ? (
              <button type="button" className="btn btn-sm self-start" onClick={() => setAllChanges(true)}>
                Show {data.needsYou.toolChanges.length - MAX_TOOL_CHANGES} more with tool changes
              </button>
            ) : null}
          </section>

          <section className="card flex flex-col gap-1 px-6 py-5">
            <div className="flex items-center justify-between pb-2">
              <h2 className="m-0 text-base font-semibold">Recent activity</h2>
              <Link href="/activity" className="text-[13px] text-allowed">
                Open Activity →
              </Link>
            </div>
            {data.recent.length === 0 ? (
              <p className="m-0 text-muted-foreground">The first call shows up here within seconds of a member using a connector.</p>
            ) : null}
            {data.recent.map((r, i) => (
              <div key={`${r.at}-${i}`} className="row">
                <span className="mono text-xs text-muted-foreground">{time(r.at)}</span>
                <span className="min-w-0 truncate">
                  <b>{r.member.name ?? r.member.email ?? 'Someone'}</b>{' '}
                  <span className="text-muted-foreground">· {r.aiTool ?? 'AI tool'}{r.mcpServerId ? ' ·' : ''}</span>{' '}
                  {r.mcpServerId ? (
                    <span className="mono text-[13px]">
                      {r.mcpServerId} · {r.toolName}
                    </span>
                  ) : null}
                </span>
                <OutcomeBadge outcome={r.outcome} />
              </div>
            ))}
          </section>
        </div>
      ) : null}
    </>
  )
}
