'use client'

import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowRight } from 'lucide-react'
import { apiFetch, ApiError } from '@/lib/api'
import type { HomeSection } from '@/lib/rbac'
import { useSession } from '@/lib/session'
import { DnsTxtRecord, DOMAIN_VERIFY_ERRORS } from '@/components/domain-record'

/** `/v1/me/onboarding`: steps the API ticks from what it sees; the UI never ticks one, only skips. */
export interface Onboarding {
  orgEndpoint: string | null
  mcpUrl: string
  domainRecord?: { domain: string; host: string; value: string } | null
  domainRecords?: { id: string; domain: string; host: string; value: string }[]
  steps: Partial<Record<StepKey, { done: boolean; skipped?: boolean; note: string | null }>>
}

type StepKey = 'domain' | 'sso' | 'connector' | 'aitool' | 'firstcall' | 'team'

export const STEPS: {
  key: StepKey
  title: string
  short: string
  summary: string
  minutes: number
  href: string
  cta: string
  why: string
  doneWhen: string
  /** The org can do without it, so an admin may skip it (the API accepts only these). */
  optional?: boolean
}[] = [
  {
    key: 'domain',
    title: 'Verify your company domain',
    short: 'Company domain',
    summary: 'One DNS TXT record',
    minutes: 5,
    href: '/settings/domains',
    cta: 'Open domain settings',
    why: 'Proves your organization owns its domain so nobody else can start a second organization for it, and unlocks SSO. Unverified domains lapse after your 30-day trial.',
    doneWhen: 'Ticks when the DNS TXT record is verified.',
  },
  {
    key: 'sso',
    title: 'Sign your people in with company SSO',
    short: 'Company SSO',
    summary: 'Okta, Entra or Google',
    minutes: 10,
    href: '/settings/sso',
    cta: 'Open SSO settings',
    why: 'Every call through CheckRail is tied to a real person. On Google Workspace? Verify your company domain, sign in with Google, and this is done. To require Okta, Entra or Google for everyone on your domain, set up SSO.',
    doneWhen: 'Ticks when a member signs in through SSO, or with Google Workspace on your verified domain.',
    optional: true,
  },
  {
    key: 'connector',
    title: 'Add your first connector',
    short: 'First connector',
    summary: 'GitHub is the usual first',
    minutes: 10,
    href: '/connectors/new',
    cta: 'Add connector',
    why: 'Pick the service your team asks AI about most. You’ll register an OAuth app your organization owns, test it with your own account, and choose what AI tools may do there.',
    doneWhen: 'Ticks when a connector is enabled.',
  },
  {
    key: 'aitool',
    title: 'Connect your AI tool',
    short: 'Connect an AI tool',
    summary: 'Claude, ChatGPT, Gemini or Copilot',
    minutes: 5,
    href: '/ai-tools',
    cta: 'Step-by-step for each AI tool',
    why: 'Add CheckRail as a single connector in your AI tool’s organization settings. Every connector you enable appears there, behind CheckRail’s checks, and so do CheckRail’s own tools for you and the other admins. Turn off the AI tool’s own GitHub connector while you’re there.',
    doneWhen: 'Ticks when someone signs in from that AI tool.',
  },
  {
    key: 'firstcall',
    title: 'Try it yourself',
    short: 'Try it yourself',
    summary: 'One question in Claude',
    minutes: 2,
    href: '/activity',
    cta: 'Open Activity',
    why: 'Your AI tool asks you to link your account once, then answers. Your call shows up in Activity within seconds — who asked, from which AI tool, which tool ran.',
    doneWhen: 'Ticks when your first call reaches a connector.',
  },
  {
    key: 'team',
    title: 'Tell your team',
    short: 'Tell your team',
    summary: 'Members never need this console',
    minutes: 2,
    href: '/people/members',
    cta: 'See who has connected',
    why: 'Send your team a short message. They connect from inside their AI tool and link their own accounts on the way in. Working on your own for now? Skip this and invite people whenever you like.',
    doneWhen: 'Ticks when three members have connected, or both of you in a team of two.',
    optional: true,
  },
]

export function useOnboarding(enabled = true) {
  const [data, setData] = useState<Onboarding | null>(null)
  const [error, setError] = useState<string | null>(null)
  const refresh = useCallback(() => {
    apiFetch<Onboarding>('/v1/me/onboarding')
      .then(setData)
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [])
  useEffect(() => {
    if (!enabled) return
    refresh()
    window.addEventListener('checkrail:onboarding-changed', refresh)
    return () => window.removeEventListener('checkrail:onboarding-changed', refresh)
  }, [enabled, refresh])
  return { data, error }
}

export function activeSteps(data: Onboarding) {
  return STEPS.filter((s) => s.key in data.steps)
}

/** Progress over the steps that count: a skipped step drops out, unless it got done anyway. */
export function progress(data: Pick<Onboarding, 'steps'>) {
  const counted = STEPS.filter((s) => {
    const state = data.steps[s.key]
    return state && (state.done || !state.skipped)
  })
  const open = counted.filter((s) => !data.steps[s.key]?.done)
  return { done: counted.length - open.length, total: counted.length, open, next: open[0] }
}

/** Skip an optional step for the whole org, or bring it back. */
export async function skipStep(key: StepKey, skipped: boolean) {
  await apiFetch(`/v1/me/onboarding/steps/${key}`, { method: 'PUT', body: JSON.stringify({ skipped }) })
  window.dispatchEvent(new Event('checkrail:onboarding-changed'))
}

/** What the signed-in Member hid on Home, and a way to change it. Theirs alone, on every browser. */
export function useHomeSections() {
  const { me, refresh } = useSession()
  const hidden = me?.homeHidden ?? []
  // A second toggle before the first is saved builds on it, and is sent after it.
  const latest = useRef<HomeSection[] | null>(null)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  return {
    isHidden: (section: HomeSection) => hidden.includes(section),
    setHidden: async (section: HomeSection, hide: boolean) => {
      const next = [...(latest.current ?? hidden).filter((s) => s !== section), ...(hide ? [section] : [])]
      latest.current = next
      const save = queue.current.then(() => apiFetch('/v1/me/home', { method: 'PUT', body: JSON.stringify({ hidden: next }) }))
      queue.current = save.catch(() => undefined)
      try {
        await save
        await refresh()
      } finally {
        if (latest.current === next) latest.current = null
      }
    },
  }
}

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="btn"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => setCopied(true))
      }}
    >
      {copied ? 'Copied' : label}
    </button>
  )
}

export function GetStarted() {
  const { me } = useSession()
  const { data, error } = useOnboarding()
  const { isHidden, setHidden } = useHomeSections()
  const [actionError, setActionError] = useState<string | null>(null)
  const [openKey, setOpenKey] = useState<StepKey | 'none' | null>(null)
  const [verifyingDomain, setVerifyingDomain] = useState(false)
  const [domainError, setDomainError] = useState<string | null>(null)
  const org = me?.organization?.name ?? 'your organization'
  const [message, setMessage] = useState(
    () =>
      `Our AI tools can now work with our company's services through CheckRail. In your AI tool, open Settings › Connectors, click Connect next to ${org} and sign in with your company account. You'll link your own accounts once — it takes about a minute.`,
  )

  async function verifyDomain() {
    setDomainError(null)
    setVerifyingDomain(true)
    try {
      await apiFetch('/v1/organization-domain/verify', { method: 'POST', body: '{}' })
      window.dispatchEvent(new Event('checkrail:onboarding-changed'))
    } catch (err) {
      const code = err instanceof ApiError ? err.message : ''
      setDomainError(DOMAIN_VERIFY_ERRORS[code] ?? 'Could not check the DNS record. Try again.')
    } finally {
      setVerifyingDomain(false)
    }
  }

  if (error) return <p className="text-denied">{error}</p>
  if (!data) return <p className="text-muted-foreground">Loading…</p>

  const steps = activeSteps(data)
  const { done, total, open: openSteps, next } = progress(data)
  const guideHidden = isHidden('guide')
  const open = openKey === 'none' ? null : (openKey ?? next?.key ?? null)
  const minutesLeft = openSteps.reduce((n, s) => n + s.minutes, 0)
  const attempt = (action: Promise<void>) => {
    setActionError(null)
    action.catch(() => setActionError('That did not save. Try again.'))
  }
  const on = (k: StepKey) => (data.steps[k]?.done ? 'mini mini-on' : 'mini')

  const pendingDomainRecords = data.domainRecords?.length
    ? data.domainRecords
    : data.domainRecord
      ? [{ id: 'primary', ...data.domainRecord }]
      : []

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex max-w-[680px] flex-col gap-1.5">
          <h1 className="m-0 text-[28px] leading-9 font-semibold">Get started</h1>
          <p className="m-0 text-muted-foreground">
            A few steps to have {org}’s AI tools reaching your services through CheckRail. Go at your own pace: each step ticks itself when
            CheckRail sees it happen, and you can skip the optional ones.
          </p>
        </div>
        <button type="button" className="btn" onClick={() => attempt(setHidden('guide', !guideHidden))}>
          {guideHidden ? 'Show guide on Home' : 'Hide guide'}
        </button>
      </div>
      {actionError ? <p className="m-0 text-denied" role="alert">{actionError}</p> : null}
      {guideHidden ? (
        <p className="m-0 text-muted-foreground" role="status">
          Hidden from your Home and sidebar. Other admins still see it. You can bring it back here, or from Customize on Home.
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3.5">
        <div
          className="progress min-w-0 flex-[1_1_320px]"
          style={{ height: 8 }}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={done}
          aria-label="Setup progress"
        >
          <div style={{ width: `${(done / total) * 100}%` }} />
        </div>
        <b>{done} of {total} done</b>
        <span className="text-muted-foreground">{done === total ? 'all done' : `about ${minutesLeft} minutes left`}</span>
      </div>

      <div className="flex flex-wrap items-start gap-6">
        <ol className="m-0 flex min-w-0 flex-[999_1_560px] list-none flex-col gap-2.5 p-0">
          {steps.map((step, i) => {
            const state = data.steps[step.key]
            const isDone = Boolean(state?.done)
            const isSkipped = Boolean(state?.skipped) && !isDone
            const isNext = next?.key === step.key
            const expanded = open === step.key
            return (
              <li key={step.key} className={expanded && !isDone ? 'gs-step gs-step-open' : 'gs-step'}>
                <button
                  type="button"
                  className="step-head"
                  aria-expanded={expanded}
                  onClick={() => setOpenKey(expanded ? 'none' : step.key)}
                >
                  <span className={`num num-lg ${isDone ? 'num-done' : isNext ? 'num-next' : ''}`}>
                    {isDone ? '✓' : i + 1}
                    <span className="sr-only">{isDone ? ' done' : ''}</span>
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <b className="text-[15px]">{step.title}</b>
                    <span className="text-[13px] text-muted-foreground">
                      {step.key === 'domain' && pendingDomainRecords.length > 0
                        ? pendingDomainRecords.length === 1
                          ? `${pendingDomainRecords[0]!.domain} · ${step.summary}`
                          : `${pendingDomainRecords.length} domains · DNS TXT records`
                        : step.optional
                          ? `${step.summary} · optional`
                          : step.summary}
                    </span>
                  </span>
                  <span className={isDone ? 'badge b-allow' : isNext ? 'badge b-pend' : 'badge'}>
                    {isDone ? 'done' : isSkipped ? 'skipped' : isNext ? 'next' : `${step.minutes} minutes`}
                  </span>
                </button>
                {expanded && !isDone ? (
                  <div className="flex flex-col gap-3.5 pr-[18px] pb-5 pl-[60px]">
                    <p className="m-0 max-w-[640px] text-muted-foreground">{step.why}</p>
                    {step.key === 'domain' && pendingDomainRecords.length > 0 ? (
                      <div className="flex max-w-[620px] flex-col gap-2.5">
                        {domainError ? <p className="m-0 text-[13px] text-denied" role="alert">{domainError}</p> : null}
                        {pendingDomainRecords.map((rec) => (
                          <div key={rec.domain} className="flex flex-col gap-1">
                            {pendingDomainRecords.length > 1 ? (
                              <strong className="font-mono text-xs text-foreground">{rec.domain}</strong>
                            ) : null}
                            <DnsTxtRecord host={rec.host} value={rec.value} />
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {step.key === 'aitool' ? (
                      <div className="flex max-w-[620px] flex-col gap-1.5">
                        <label htmlFor="gs-url" className="kicker">
                          Your CheckRail connector URL
                        </label>
                        {data.orgEndpoint ? (
                          <div className="flex gap-2">
                            <input id="gs-url" className="input mono text-[13px]" readOnly value={data.orgEndpoint} />
                            <CopyButton text={data.orgEndpoint} />
                          </div>
                        ) : (
                          <p className="m-0 text-[13px] text-muted-foreground">
                            Not available: the API has no GATEWAY_URL set.
                          </p>
                        )}
                      </div>
                    ) : null}
                    {step.key === 'firstcall' ? (
                      <div className="max-w-[620px] rounded-[10px] border border-border bg-background px-4 py-3.5">
                        <span className="kicker">Ask your AI tool</span>
                        <div className="pt-1.5 text-[15px]">“List my open GitHub issues in our main repository.”</div>
                      </div>
                    ) : null}
                    {step.key === 'team' ? (
                      <div className="flex max-w-[620px] flex-col gap-2">
                        <label htmlFor="gs-msg" className="kicker">
                          Message for your team
                        </label>
                        <textarea
                          id="gs-msg"
                          rows={4}
                          className="input"
                          value={message}
                          onChange={(e) => setMessage(e.target.value)}
                        />
                      </div>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-2">
                      {step.key === 'domain' && pendingDomainRecords.length > 0 ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={verifyingDomain}
                            onClick={() => void verifyDomain()}
                          >
                            {verifyingDomain
                              ? 'Checking…'
                              : pendingDomainRecords.length > 1
                                ? 'Verify all DNS records'
                                : 'Check DNS record'}
                          </button>
                          <Link className="btn" href={step.href}>
                            Manage domains
                          </Link>
                        </>
                      ) : (
                        <Link className="btn btn-primary" href={step.href}>
                          {step.cta}
                        </Link>
                      )}
                      {step.key === 'team' ? <CopyButton text={message} label="Copy message" /> : null}
                      {step.optional ? (
                        <button type="button" className="btn btn-ghost" onClick={() => attempt(skipStep(step.key, !isSkipped).then(() => setOpenKey(null)))}>
                          {isSkipped ? 'Bring this step back' : 'Skip this step'}
                        </button>
                      ) : null}
                      <span className="text-[13px] text-muted-foreground">About {step.minutes} minutes</span>
                    </div>
                    <span className="text-[13px] text-muted-foreground">{step.doneWhen}</span>
                  </div>
                ) : null}
                {expanded && isDone && state?.note ? (
                  <div className="pr-[18px] pb-4 pl-[60px] text-[13px] text-muted-foreground">{state.note}</div>
                ) : null}
              </li>
            )
          })}
        </ol>

        <aside className="flex flex-[1_1_300px] flex-col gap-4">
          <div className="card flex flex-col gap-3 p-[18px]">
            <span className="kicker">What you’re building</span>
            <div className="flex items-center gap-1.5">
              <span className={on('aitool')}>AI tool</span>
              <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className={on('sso')}>CheckRail</span>
              <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className={on('connector')}>Connector</span>
            </div>
            <div className="flex gap-1.5">
              <span className={on('firstcall')}>First call</span>
              <span className={on('team')}>Your team</span>
            </div>
            <span className="text-[13px] text-muted-foreground">
              The same picture becomes your <Link href="/">Home</Link> once you’re set up.
            </span>
          </div>

          <div className="card flex flex-col gap-3 p-[18px]">
            <span className="kicker">Go further</span>
            <Link href="/ai-tools#checkrail-mcp" className="flex flex-col gap-0.5 text-foreground no-underline">
              <b className="font-medium">Set up by chatting</b>
              <span className="text-[13px] text-muted-foreground">
                CheckRail’s own tools come with your connector: ask your AI tool to draft connectors and rules — you approve them.
              </span>
            </Link>
            <Link href="/policies" className="flex flex-col gap-0.5 text-foreground no-underline">
              <b className="font-medium">Tighten a policy</b>
              <span className="text-[13px] text-muted-foreground">
                Make ChatGPT read-only, or let one Team merge pull requests.
              </span>
            </Link>
            <Link
              href={me?.entitlements?.checkrailAgent === false ? '/checkrail-agent' : '/devices'}
              className="flex flex-col gap-0.5 text-foreground no-underline"
            >
              <b className="font-medium">Cover laptops too</b>
              <span className="text-[13px] text-muted-foreground">
                Cursor and Claude Code on laptops, with CheckRail Agent.
              </span>
            </Link>
          </div>

          <span className="text-[13px] text-muted-foreground">
            Progress and skipped steps are shared by everyone with the admin role; hiding the guide is just for you. After the last step it
            leaves the sidebar.
          </span>
        </aside>
      </div>

      {done === total ? (
        <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-allowed-line bg-allowed-soft px-6 py-[22px]">
          <div className="flex flex-col gap-1">
            <b className="text-lg">{org} is set up</b>
            <span className="text-muted-foreground">
              Calls are coming through CheckRail. From here, Home shows what can reach what.
            </span>
          </div>
          <Link className="btn btn-primary" href="/">
            Go to Home
          </Link>
        </section>
      ) : null}
    </>
  )
}
