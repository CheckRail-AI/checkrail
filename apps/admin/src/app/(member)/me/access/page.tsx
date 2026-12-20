'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { ApiKeysPointer } from '@/components/api-keys'
import { CheckRailMark, VendorLogo, aiToolIcon } from '@/components/connectors/vendor-logo'
import { OUTCOMES, type Outcome } from '@/components/usage/outcomes'
import { apiFetch, ApiError } from '@/lib/api'

interface Access {
  member: { name: string | null; email: string; teams: string[] }
  orgName: string
  orgEndpoint: string | null
  connectors: { slug: string; name: string; icon?: string | null; summary: string; signIn: 'none' | 'linked' | 'not_linked' | 'not_configured' }[]
  aiTools: { grantId: string; name: string; kind: string; connectedAt: string; lastCallAt: string | null }[]
  approvedAiTools: string[]
  recent: { at: string; outcome: Outcome; aiTool: string | null; mcpServerId: string | null; toolName: string | null }[]
}

interface Request {
  id: string
  aiTool: string
  reason: string | null
  status: 'open' | 'approved' | 'approved_for_teams' | 'blocked'
  createdAt: string
}

const when = (iso: string) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short' })
const callStamp = (iso: string) => {
  const d = new Date(iso)
  const sameDay = d.toDateString() === new Date().toDateString()
  return sameDay
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}
function ago(iso: string | null) {
  if (!iso) return 'no calls yet'
  const min = (Date.now() - new Date(iso).getTime()) / 60000
  if (min < 2) return 'last call just now'
  if (min < 60) return `last call ${Math.floor(min)} min ago`
  if (min < 1440) return `last call ${Math.floor(min / 60)} h ago`
  return `last call ${when(iso)}`
}

function CopyUrl({ id, url }: { id: string; url: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex gap-2">
      <label htmlFor={id} className="sr-only">
        Connector URL
      </label>
      <input id={id} className="input mono text-[13px]" readOnly value={url} />
      <button type="button" className="btn" onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true))}>
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

/**
 * My access, any Member: what my AI tools can reach and may do, my linked
 * accounts, how to connect another approved AI tool, my requests and my recent calls.
 */
export default function MyAccessPage() {
  const [access, setAccess] = useState<Access | null>(null)
  const [requests, setRequests] = useState<Request[]>([])
  const [how, setHow] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function load() {
    const [a, r] = await Promise.all([
      apiFetch<Access>('/v1/me/access'),
      apiFetch<{ requests: Request[] }>('/v1/me/agent-client-requests').catch(() => ({ requests: [] })),
    ])
    setAccess(a)
    setRequests(r.requests)
  }

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [])

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true)
    setError(null)
    try {
      await action()
      setMessage(done)
      await load()
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Request failed')
    } finally {
      setBusy(false)
    }
  }

  if (!access) return error ? <p className="text-denied">{error}</p> : <div className="card h-48 animate-pulse" aria-label="Loading" />

  const who = access.member.name || access.member.email
  const connected = new Set(access.aiTools.map((t) => t.name))
  const approved = access.approvedAiTools.filter((n) => !connected.has(n))
  const pending = requests.filter((r) => r.status === 'open' || r.status === 'blocked')
  const connectedPick = how?.startsWith('g:') ? access.aiTools.find((t) => `g:${t.grantId}` === how) : undefined
  const approvedPick = how?.startsWith('a:') && approved.includes(how.slice(2)) ? how.slice(2) : null

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <h1 className="m-0 text-[30px] leading-[38px] font-bold tracking-[-0.01em]">My access</h1>
        <p className="m-0 text-muted-foreground">
          {who}
          {access.member.teams.length ? ` · ${access.member.teams.join(', ')} team` : ''}. What your AI tools can reach at {access.orgName}, and what they may do there.
        </p>
      </div>
      {message ? <p className="m-0 text-allowed">{message}</p> : null}
      {error ? <p className="m-0 text-denied">{error}</p> : null}

      <section className="card flex flex-col gap-2.5 p-6" aria-labelledby="url">
        <div className="flex items-center gap-3">
          <CheckRailMark className="logo logo-sm" />
          <h2 id="url" className="kicker m-0 font-normal">
            1 · Your connector URL
          </h2>
        </div>
        {access.orgEndpoint ? (
          <CopyUrl id="my-url" url={access.orgEndpoint} />
        ) : (
          <p className="m-0 text-muted-foreground">Not set up yet. Ask your admins.</p>
        )}
        <span className="text-[13px] text-muted-foreground">
          The same URL for every AI tool. Add it once in each, then sign in with your company account. Your linked accounts carry over.
        </span>
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="ai">
        <h2 id="ai" className="kicker m-0 font-normal">
          2 · Pick your AI tool
        </h2>
        <div className="grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(min(200px,100%),1fr))]">
          {access.aiTools.map((t) => (
            <button
              key={t.grantId}
              type="button"
              className={how === `g:${t.grantId}` ? 'pick pick-on' : 'pick'}
              aria-pressed={how === `g:${t.grantId}`}
              onClick={() => setHow(how === `g:${t.grantId}` ? null : `g:${t.grantId}`)}
            >
              <VendorLogo name={t.name} icon={aiToolIcon(t.name)} className="logo logo-sm" />
              <span className="flex min-w-0 flex-col">
                <b className="truncate">{t.name}</b>
                <span className="truncate text-xs text-allowed">connected · {ago(t.lastCallAt)}</span>
              </span>
            </button>
          ))}
          {approved.map((n) => (
            <button key={n} type="button" className={how === `a:${n}` ? 'pick pick-on' : 'pick'} aria-pressed={how === `a:${n}`} onClick={() => setHow(how === `a:${n}` ? null : `a:${n}`)}>
              <VendorLogo name={n} icon={aiToolIcon(n)} className="logo logo-sm" />
              <span className="flex min-w-0 flex-col">
                <b className="truncate">{n}</b>
                <span className="truncate text-xs text-muted-foreground">approved · not connected</span>
              </span>
            </button>
          ))}
          {pending.map((r) => (
            <div key={r.id} className="pick card-dashed cursor-default" title={r.status === 'blocked' ? `${access.orgName} has blocked it.` : `You asked ${when(r.createdAt)}.`}>
              <VendorLogo name={r.aiTool} icon={aiToolIcon(r.aiTool)} className="logo logo-sm" />
              <span className="flex min-w-0 flex-col">
                <b className="truncate">{r.aiTool}</b>
                <span className={r.status === 'blocked' ? 'truncate text-xs text-denied' : 'truncate text-xs text-muted-foreground'}>
                  {r.status === 'blocked' ? 'blocked' : 'requested · waiting for your admins'}
                </span>
              </span>
            </div>
          ))}
        </div>
        {access.aiTools.length + approved.length + pending.length === 0 ? (
          <p className="m-0 text-muted-foreground">No AI tools yet. Ask your admins which ones are approved.</p>
        ) : null}
        {connectedPick ? (
          <div className="card flex flex-col gap-2.5 px-5 py-[18px]">
            <div className="flex items-center gap-3">
              <VendorLogo name={connectedPick.name} icon={aiToolIcon(connectedPick.name)} className="logo logo-sm" />
              <span className="kicker">{connectedPick.name}</span>
            </div>
            <span className="text-muted-foreground">
              Connected since {when(connectedPick.connectedAt)} · {ago(connectedPick.lastCallAt)}.
            </span>
            <button
              type="button"
              className="btn btn-sm self-start"
              disabled={busy}
              onClick={() =>
                void run(() => apiFetch(`/v1/me/mcp-grants/${connectedPick.grantId}/revoke`, { method: 'POST', body: '{}' }), `${connectedPick.name} disconnected.`).then(() =>
                  setHow(null),
                )
              }
            >
              Disconnect
            </button>
          </div>
        ) : approvedPick ? (
          <div className="card flex flex-col gap-3 px-5 py-[18px]">
            <div className="flex items-center gap-3">
              <VendorLogo name={approvedPick} icon={aiToolIcon(approvedPick)} className="logo logo-sm" />
              <span className="kicker">3 · Connect {approvedPick}</span>
            </div>
            <ol className="steps">
              <li>
                <span>
                  In {approvedPick}, open its connectors (or MCP servers) settings. If your admins already added <b>{access.orgName}</b>, choose it.
                </span>
              </li>
              <li>
                <span className="flex min-w-0 flex-1 flex-col gap-2">
                  Otherwise add a custom connector with your connector URL.
                  {access.orgEndpoint ? <CopyUrl id="my-url-steps" url={access.orgEndpoint} /> : null}
                </span>
              </li>
              <li>
                <span>Sign in with your company account when asked. Your linked accounts carry over.</span>
              </li>
            </ol>
          </div>
        ) : approved.length ? (
          <p className="m-0 text-[13px] text-muted-foreground">Pick an approved AI tool to see how to connect it.</p>
        ) : null}
        <ApiKeysPointer />
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="conn">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h2 id="conn" className="kicker m-0 font-normal">
            Your connectors
          </h2>
          <span className="text-[13px] text-muted-foreground">Accounts are kept encrypted by CheckRail. AI tools never see them.</span>
        </div>
        {access.connectors.length === 0 ? <p className="m-0 text-muted-foreground">No connectors are shared with you yet.</p> : null}
        <div className="flex flex-col gap-2.5">
          {access.connectors.map((c) => (
            <div key={c.slug} className="card flex flex-wrap items-center gap-3.5 px-[18px] py-4">
              {c.slug === 'checkrail' ? <CheckRailMark /> : <VendorLogo name={c.name} icon={c.icon} />}
              <div className="flex min-w-0 flex-[1_1_360px] flex-col gap-0.5">
                <b>{c.name}</b>
                <span className="text-[13px] text-muted-foreground">{c.summary}</span>
              </div>
              {c.slug === 'checkrail' ? <span className="badge">with your role</span> : null}
              {c.signIn === 'linked' ? (
                <>
                  <span className="badge b-key">linked</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={busy}
                    onClick={() => void run(() => apiFetch(`/v1/me/linked-accounts/${encodeURIComponent(c.slug)}`, { method: 'DELETE' }), `${c.name} unlinked and revoked at the service.`)}
                  >
                    Unlink
                  </button>
                </>
              ) : c.signIn === 'not_linked' ? (
                <Link className="btn btn-sm btn-key" href={`/link/${c.slug}`}>
                  Link {c.name}
                </Link>
              ) : c.signIn === 'not_configured' ? (
                <span className="text-[13px] text-muted-foreground">Sign-in not set up yet</span>
              ) : null}
            </div>
          ))}
        </div>
      </section>

      <section className="card flex flex-col px-[22px] py-[18px]" aria-labelledby="recent">
        <div className="flex flex-wrap items-baseline justify-between gap-2 pb-1.5">
          <div className="flex flex-wrap items-baseline gap-3">
            <h2 id="recent" className="kicker m-0 font-normal">
              Your recent activity
            </h2>
            <span className="text-[13px] text-muted-foreground">Your admins see this too — never what you asked</span>
          </div>
          <Link href="/me/activity" className="text-[13px] text-allowed">
            View all activity →
          </Link>
        </div>
        {access.recent.length === 0 ? <p className="m-0 py-2 text-muted-foreground">No calls in the last 7 days.</p> : null}
        {access.recent.slice(0, 5).map((r, i) => (
          <div key={`${r.at}-${i}`} className="row grid-cols-[112px_minmax(0,1fr)_auto]">
            <span className="mono text-xs text-muted-foreground">{callStamp(r.at)}</span>
            <span className="min-w-0 truncate">
              <span className="text-muted-foreground">
                {r.aiTool ?? 'AI tool'}
                {r.mcpServerId ? ' ·' : ''}
              </span>{' '}
              {r.mcpServerId ? (
                <span className="mono text-[13px]">
                  {r.mcpServerId} · {r.toolName}
                </span>
              ) : null}
            </span>
            <span className={OUTCOMES[r.outcome].className}>{r.outcome === 'not_approved' ? 'not approved' : OUTCOMES[r.outcome].label}</span>
          </div>
        ))}
      </section>
    </>
  )
}
