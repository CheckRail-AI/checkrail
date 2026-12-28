'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { AiToolRequestCard, groupRequests, type AiToolRequest } from '@/components/ai-tool-requests'
import { OrgApiKeys } from '@/components/api-keys'
import { CheckRailMark, VendorLogo, aiToolIcon } from '@/components/connectors/vendor-logo'
import { Switch } from '@/components/ui/switch'
import { apiFetch, ApiError } from '@/lib/api'
import { useSession } from '@/lib/session'

type Kind = 'client_target' | 'redirect_uri' | 'client_id'

interface Entry {
  id: string
  kind: Kind
  value: string
  status: 'allowed' | 'pending' | 'blocked'
  teamIds: string[]
  label: string | null
  redirectUris?: string[]
}

interface Grant {
  id: string
  clientId: string
  clientName: string | null
  kind: 'device_loopback' | 'control_plane' | 'gateway'
  clientTarget: string | null
  redirectUri: string | null
  memberName: string | null
  memberEmail: string | null
  deviceName: string | null
  lastCallAt: string | null
  active: boolean
  createdAt: string
}

interface Endpoint {
  url: string | null
  authorizationEndpoint: string
  tokenEndpoint: string
}

interface Vendor {
  key: string
  name: string
  kind: string
  match: RegExp
  steps: (url: string, org: string) => string[]
  note?: string
  /** Hosted AI tools that cannot register themselves: a client ID and secret made here. */
  callback?: string | null
  cli?: (url: string, org: string) => string
}

const LOCK = 'Turn off its built-in GitHub, Jira and Slack connectors, so calls can’t go around CheckRail.'
const desktop = (name: string) => () => [
  `In ${name}, add your CheckRail connector URL as a remote (HTTP) MCP server.`,
  'The first tool call opens the browser to sign in with your company account.',
]

/** Per-vendor setup, from each vendor's docs. Menu names move between vendor releases. */
const VENDORS: Vendor[] = [
  {
    key: 'claude',
    name: 'Claude',
    kind: 'Hosted · claude.ai Team and Enterprise',
    match: /claude\.(ai|com)/i,
    steps: (_, org) => [
      'In Claude, open Organization settings › Connectors › Add custom connector.',
      `Paste your CheckRail connector URL and name it “${org}”.`,
      LOCK,
      'Members click Connect and sign in with your company account. They link their accounts on the same screen.',
    ],
  },
  {
    key: 'chatgpt',
    name: 'ChatGPT',
    kind: 'Hosted · ChatGPT Business and Enterprise',
    match: /chatgpt|openai/i,
    steps: () => [
      'In ChatGPT, open Workspace settings › Connectors › Create.',
      'Paste your CheckRail connector URL. Authentication: OAuth. Scan the tools, test it as a draft, then publish it to the workspace.',
      LOCK,
      'Members connect from a new chat and sign in with your company account.',
    ],
    note: 'ChatGPT keeps its own copy of the tool list. After you change a connector or a policy, refresh the connector in ChatGPT’s settings.',
  },
  {
    key: 'claude-code',
    name: 'Claude Code',
    kind: 'Desktop · no CheckRail Agent needed',
    match: /claude-code|claude code/i,
    steps: () => ['Members run the command below once.', 'The first tool call opens the browser to sign in with your company account.'],
    cli: (url, org) => `claude mcp add --transport http ${org.toLowerCase().replace(/[^a-z0-9]+/g, '-')} \\\n  ${url}`,
  },
  {
    key: 'cursor',
    name: 'Cursor',
    kind: 'Desktop · no CheckRail Agent needed',
    match: /cursor/i,
    steps: () => [
      'In Cursor, open Settings › MCP › Add new MCP server, choose Streamable HTTP and paste your CheckRail connector URL.',
      'The first tool call opens the browser to sign in with your company account.',
    ],
  },
  {
    // Two default entries: the built-in Client Target and its hosted callback.
    key: 'antigravity',
    name: 'Antigravity',
    kind: 'Desktop · no CheckRail Agent needed',
    match: /antigravity/i,
    steps: desktop('Antigravity'),
  },
  {
    key: 'gemini',
    name: 'Gemini Enterprise',
    kind: 'Hosted · needs client credentials',
    match: /vertexaisearch|gemini enterprise/i,
    callback: 'https://vertexaisearch.cloud.google.com/oauth-redirect',
    steps: () => [
      'An Organization Policy Administrator allows custom_mcp (the custom MCP data store constraint).',
      'Create a Custom MCP Server data store with the connector URL, the client ID and secret, and the authorization and token URLs below.',
      LOCK,
    ],
    note: 'Gemini allows at most 100 tools per connector. Reload actions in Gemini whenever connectors change.',
  },
  {
    key: 'copilot',
    name: 'Copilot Studio',
    kind: 'Hosted · needs client credentials',
    match: /teams\.microsoft|copilot studio|microsoft 365 copilot/i,
    callback: null,
    steps: () => [
      'In Copilot Studio, add a tool › Model Context Protocol, with Manual OAuth.',
      'Paste the connector URL, client ID and secret. Copilot Studio shows its callback after that: add it to the client here.',
      'Block makers from adding their own credentials to MCP tools, so every person signs in as themselves.',
    ],
    note: 'Copilot Studio allows at most 128 tools per agent and drops tools whose schema uses $ref.',
  },
]

const entryText = (e: Entry) => `${e.label ?? ''} ${e.value} ${(e.redirectUris ?? []).join(' ')}`
/** Names one entry of an AI tool that has several; the exact value when they share a label. */
const entryName = (e: Entry, all: Entry[]) => (e.label && !all.some((o) => o !== e && o.label === e.label) ? e.label : e.value)
const grantText = (g: Grant) => `${g.clientName ?? ''} ${g.clientId} ${g.redirectUri ?? ''} ${g.clientTarget ?? ''}`
/** ADR-0019 §4: exact matches only, the same rule as the verdict. */
const grantOf = (e: Entry, g: Grant) =>
  (e.kind === 'client_id' && g.clientId === e.value) ||
  (e.kind === 'redirect_uri' && g.redirectUri === e.value) ||
  (e.kind === 'client_target' && g.clientTarget === e.value)
/** Served by the API's icon route, like Marketplace connectors; unknown AI tools keep the monogram. */
const icon = (i: Item) => aiToolIcon(i.name)
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short' }) : 'never')

interface Item {
  key: string
  name: string
  kind: string
  vendor: Vendor | null
  entries: Entry[]
  grants: Grant[]
  badge: { cls: string; text: string }
}

function CopyRow({ id, label, value, hint }: { id: string; label: string; value: string; hint?: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="kicker">
        {label}
      </label>
      <div className="flex gap-2">
        <input id={id} className="input mono text-[13px]" readOnly value={value} />
        <button type="button" className="btn" onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      {hint ? <span className="text-[13px] text-muted-foreground">{hint}</span> : null}
    </div>
  )
}

/**
 * AI tools: the allowlist, how to connect each AI tool with the
 * CheckRail connector URL (the Org endpoint), and who has connected. Requests
 * from Members for unknown AI tools come first.
 */
export default function AiToolsPage() {
  const { hasRole, me, loading: sessionLoading } = useSession()
  const router = useRouter()
  const params = useSearchParams()
  const [allowlist, setAllowlist] = useState<{ enabled: boolean; entries: Entry[]; defaults: { kind: Kind; value: string; label: string }[] } | null>(null)
  const [grants, setGrants] = useState<Grant[]>([])
  const [endpoint, setEndpoint] = useState<Endpoint | null>(null)
  const [requests, setRequests] = useState<AiToolRequest[]>([])
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([])
  const [mcpUrl, setMcpUrl] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(params.get('tool'))
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [revealed, setRevealed] = useState<{ clientId: string; clientSecret: string } | null>(null)
  const [callback, setCallback] = useState('')
  const [addKind, setAddKind] = useState<Kind>('redirect_uri')
  const [addValue, setAddValue] = useState('')

  const load = useCallback(async () => {
    const [a, g, e, r, t, o] = await Promise.all([
      apiFetch<{ enabled: boolean; entries: Entry[]; defaults: { kind: Kind; value: string; label: string }[] }>('/v1/agent-client-allowlist'),
      apiFetch<{ grants: Grant[] }>('/v1/mcp-client-grants'),
      apiFetch<Endpoint>('/v1/org-endpoint'),
      apiFetch<{ requests: AiToolRequest[] }>('/v1/agent-client-allowlist/requests'),
      apiFetch<{ teams: { id: string; name: string }[] }>('/v1/teams'),
      apiFetch<{ mcpUrl: string }>('/v1/me/onboarding').catch(() => null),
    ])
    setAllowlist(a)
    setGrants(g.grants)
    setEndpoint(e)
    setRequests(r.requests)
    setTeams(t.teams)
    setMcpUrl(o?.mcpUrl ?? null)
  }, [])

  useEffect(() => {
    if (sessionLoading) return
    if (!hasRole('admin')) {
      router.replace('/')
      return
    }
    load().catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [hasRole, load, router, sessionLoading])

  async function run(action: () => Promise<string | void>) {
    setError(null)
    setMessage(null)
    setBusy(true)
    try {
      const done = await action()
      await load()
      if (done) setMessage(done)
    } catch (err) {
      const detail = err instanceof ApiError ? (err.body as { detail?: string } | undefined)?.detail : undefined
      setError(detail ?? (err instanceof Error ? err.message : 'Request failed'))
    } finally {
      setBusy(false)
    }
  }

  if (!allowlist || !endpoint) {
    return error ? <p className="text-denied">{error}</p> : <div className="card h-40 animate-pulse" aria-label="Loading AI tools" />
  }

  const org = me?.organization?.name ?? 'CheckRail'
  const url = endpoint.url ?? ''
  const live = grants.filter((g) => g.kind !== 'control_plane')
  const entries = allowlist.entries.filter((e) => e.status !== 'pending')
  const badgeFor = (es: Entry[], gs: Grant[]) => {
    if (es.some((e) => e.status === 'allowed')) {
      const teamsOnly = es.find((e) => e.status === 'allowed' && e.teamIds.length)
      return teamsOnly && !es.some((e) => e.status === 'allowed' && !e.teamIds.length)
        ? { cls: 'badge b-allow', text: 'allowed · Teams' }
        : { cls: 'badge b-allow', text: 'allowed' }
    }
    if (es.some((e) => e.status === 'blocked')) return { cls: 'badge b-deny', text: 'blocked' }
    if (!allowlist.enabled && gs.length) return { cls: 'badge b-allow', text: 'allowed' }
    return { cls: 'badge b-pend', text: allowlist.enabled ? 'not allowed' : 'not set up' }
  }
  const claimed = new Set<string>()
  const items: Item[] = VENDORS.map((v) => {
    const es = entries.filter((e) => v.match.test(entryText(e)))
    es.forEach((e) => claimed.add(e.id))
    const gs = live.filter((g) => v.match.test(grantText(g)) || es.some((e) => grantOf(e, g)))
    return { key: v.key, name: v.name, kind: v.kind, vendor: v, entries: es, grants: gs, badge: badgeFor(es, gs) }
  })
  for (const e of entries.filter((x) => !claimed.has(x.id))) {
    const gs = live.filter((g) => grantOf(e, g))
    items.push({ key: e.id, name: e.label ?? e.value, kind: e.kind === 'client_target' ? 'Desktop' : e.kind === 'redirect_uri' ? 'Hosted' : 'Registered client', vendor: null, entries: [e], grants: gs, badge: badgeFor([e], gs) })
  }
  const shownGrants = new Set(items.flatMap((i) => i.grants.map((g) => g.id)))
  const loose = new Map<string, Grant[]>()
  for (const g of live.filter((x) => !shownGrants.has(x.id))) loose.set(g.clientId, [...(loose.get(g.clientId) ?? []), g])
  for (const [clientId, gs] of loose) {
    items.push({ key: clientId, name: gs[0]!.clientName ?? clientId, kind: 'Connected while the allowlist was off', vendor: null, entries: [], grants: gs, badge: badgeFor([], gs) })
  }
  const members = (i: Item) => new Set(i.grants.filter((g) => g.active).map((g) => g.memberEmail)).size
  const pick = selected && items.find((i) => i.key === selected || i.grants.some((g) => g.clientId === selected || g.clientTarget === selected))
  // No default pick: the page reads as a flow (URL → AI tool → steps), not a list to scan.
  const sel = pick || null
  const v = sel?.vendor ?? null
  const steps = sel ? (v ? v.steps(url, org) : desktop(sel.name)()) : []
  const activeGrants = sel?.grants.filter((g) => g.active) ?? []
  const defaultsFor = v ? allowlist.defaults.filter((d) => v.match.test(`${d.label} ${d.value}`)) : []
  const groups = groupRequests(requests)
  const chatting = grants.filter((g) => g.kind === 'control_plane' && g.active)

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex max-w-[680px] flex-col gap-1">
          <h1 className="m-0 text-[28px] leading-9 font-semibold">AI tools</h1>
          <p className="m-0 text-muted-foreground">
            The AI tools {org} members may use with CheckRail. Each one gets a single connector — your CheckRail connector URL — and acts as the
            member who signed in.
          </p>
        </div>
      </div>
      {message ? <p className="m-0 text-allowed">{message}</p> : null}
      {error ? <p className="m-0 text-denied">{error}</p> : null}

      {groups.map((g) => (
        <AiToolRequestCard key={g.entry.id} group={g} teams={teams} full onDecided={() => void load()} />
      ))}

      <section className="card flex items-start gap-4 p-6">
        <CheckRailMark className="logo logo-lg mt-6 max-sm:hidden" />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          {url ? (
            <CopyRow
              id="org-url"
              label="1 · Your CheckRail connector URL"
              value={url}
              hint="One URL for every AI tool and every connector a member can use. Add it once per AI tool."
            />
          ) : (
            <>
              <span className="kicker">1 · Your CheckRail connector URL</span>
              <p className="m-0 text-muted-foreground">
                Not configured on this deployment: set <code>GATEWAY_URL</code> on the API to the gateway’s public HTTPS address.
              </p>
            </>
          )}
        </div>
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="pick-tool">
        <h2 id="pick-tool" className="kicker m-0 font-normal">
          2 · Pick the AI tool
        </h2>
        <div className="grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(min(210px,100%),1fr))]">
          {items.map((i) => (
            <button
              key={i.key}
              type="button"
              className={i === sel ? 'pick pick-on' : 'pick'}
              aria-pressed={i === sel}
              onClick={() => {
                setSelected(i === sel ? null : i.key)
                setRevealed(null)
              }}
            >
              <VendorLogo name={i.name} icon={icon(i)} className="logo logo-sm" />
              <span className="flex min-w-0 flex-1 flex-col">
                <b className="truncate font-medium">{i.name}</b>
                <span className="truncate text-xs text-muted-foreground">
                  <span className={i.badge.text === 'blocked' ? 'text-denied' : i.badge.text.startsWith('allowed') ? 'text-allowed' : ''}>{i.badge.text}</span>
                  {' · '}
                  {members(i) ? `${members(i)} member${members(i) === 1 ? '' : 's'}` : 'not connected'}
                </span>
              </span>
            </button>
          ))}
        </div>
      </section>

      {sel ? (
        <section className="card flex min-w-0 flex-col gap-[22px] p-6" aria-labelledby="setup-tool">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <VendorLogo name={sel.name} icon={aiToolIcon(sel.name)} className="logo size-11" />
              <div className="flex flex-col">
                <span className="kicker">3 · Set up</span>
                <h2 id="setup-tool" className="m-0 text-xl font-semibold">
                  {sel.name}
                </h2>
                <span className="text-[13px] text-muted-foreground">{sel.kind}</span>
              </div>
            </div>
            <span className={sel.badge.cls}>{sel.badge.text}</span>
          </div>

          {/* Repeated on purpose: the URL stays in view next to the steps that paste it. */}
          {url ? <CopyRow id="org-url-setup" label="Connector URL" value={url} /> : null}

          {v && v.callback !== undefined ? (
            <div className="flex flex-col gap-2.5 rounded-[10px] border border-credential-line bg-credential-soft p-4">
              <b className="text-credential">{sel.name} needs its own client credentials</b>
              {revealed ? (
                <>
                  <span className="text-muted-foreground">Paste both into {sel.name}. The secret is shown once.</span>
                  <CopyRow id="client-id" label="Client ID" value={revealed.clientId} />
                  <CopyRow id="client-secret" label="Client secret" value={revealed.clientSecret} />
                </>
              ) : (
                <>
                  <span className="text-muted-foreground">
                    Generate them here and paste both into {sel.name}’s connector settings. The secret is shown once.
                  </span>
                  {v.callback === null ? (
                    <div>
                      <label className="label" htmlFor="callback">
                        {sel.name} callback URL
                      </label>
                      <input id="callback" className="input mono text-[13px]" value={callback} onChange={(e) => setCallback(e.target.value)} placeholder="https://…" />
                    </div>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-sm btn-key self-start"
                    disabled={busy || (v.callback === null && !callback.trim())}
                    onClick={() =>
                      void run(async () => {
                        const created = await apiFetch<{ client: { clientId: string }; clientSecret: string }>('/v1/mcp-oauth-clients', {
                          method: 'POST',
                          body: JSON.stringify({ clientName: sel.name, redirectUris: [v.callback ?? callback.trim()] }),
                        })
                        setRevealed({ clientId: created.client.clientId, clientSecret: created.clientSecret })
                      })
                    }
                  >
                    Generate client ID and secret
                  </button>
                </>
              )}
              <details className="text-[13px] text-muted-foreground">
                <summary className="cursor-pointer">Authorization and token URLs</summary>
                <div className="mt-3 flex flex-col gap-3">
                  <CopyRow id="authz-url" label="Authorization URL" value={endpoint.authorizationEndpoint} />
                  <CopyRow id="token-url" label="Token URL" value={endpoint.tokenEndpoint} />
                  <span>
                    Scope: <code>mcp</code>. Client authentication: HTTP Basic or client secret in the body.
                  </span>
                </div>
              </details>
            </div>
          ) : null}

          <div className="flex flex-col gap-3">
            <span className="kicker">Set up in {sel.name}</span>
            <ol className="steps">
              {steps.map((s) => (
                <li key={s}>
                  <span>{s}</span>
                </li>
              ))}
            </ol>
            {v?.cli && url ? (
              <pre className="mono m-0 overflow-x-auto rounded-[10px] border border-border bg-background px-4 py-3.5 text-[13px]">{v.cli(url, org)}</pre>
            ) : null}
            {v?.note ? <div className="rounded-[10px] border border-dashed border-input px-3.5 py-3 text-muted-foreground">{v.note}</div> : null}
          </div>

          {activeGrants.length ? (
            <div className="flex flex-col">
              <div className="flex items-center justify-between pb-1.5">
                <span className="kicker">Connected members · {members(sel)}</span>
              </div>
              {activeGrants.map((g) => (
                <div key={g.id} className="kv items-center">
                  <span>
                    <b className="font-medium">{g.memberName ?? g.memberEmail}</b>{' '}
                    <span className="text-muted-foreground">
                      · connected {when(g.createdAt)} · last call {when(g.lastCallAt)}
                      {g.deviceName ? ` · ${g.deviceName}` : ''}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={busy}
                    onClick={() => void run(async () => {
                      await apiFetch(`/v1/mcp-client-grants/${g.id}/revoke`, { method: 'POST', body: '{}' })
                      return `${g.memberName ?? g.memberEmail}’s ${sel.name} connection revoked.`
                    })}
                  >
                    Revoke
                  </button>
                </div>
              ))}
              <Link href="/people/members" className="pt-2.5 text-[13px]">
                All members →
              </Link>
            </div>
          ) : sel.badge.text !== 'blocked' ? (
            <div className="flex items-center gap-3 rounded-[10px] border border-dashed border-input px-4 py-3.5">
              <span className="badge b-pend">waiting</span>
              <span className="text-muted-foreground">This turns green when the first member signs in from {sel.name}.</span>
            </div>
          ) : (
            <p className="m-0 text-muted-foreground">Sign-ins from this AI tool are refused. Members see that it is blocked.</p>
          )}

          <div className="flex flex-wrap gap-2 border-t border-border pt-4">
            {allowlist.enabled && !sel.entries.some((e) => e.status === 'allowed') && defaultsFor.length ? (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    for (const d of defaultsFor) {
                      await apiFetch('/v1/agent-client-allowlist/entries', { method: 'POST', body: JSON.stringify(d) })
                    }
                    return `${sel.name} allowed.`
                  })
                }
              >
                Allow {sel.name}
              </button>
            ) : null}
            {sel.entries
              .filter((e) => e.status === 'allowed')
              .map((e) => (
                <button
                  key={`block-${e.id}`}
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const r = await apiFetch<{ revokedGrants: number }>(`/v1/agent-client-allowlist/entries/${e.id}/block`, { method: 'POST' })
                      return `${sel.name} blocked.${r.revokedGrants ? ` ${r.revokedGrants} connection(s) revoked.` : ''}`
                    })
                  }
                >
                  Block{sel.entries.length > 1 ? ` ${entryName(e, sel.entries)}` : ''}
                </button>
              ))}
            {sel.entries.map((e) => (
              <button
                key={`remove-${e.id}`}
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await apiFetch(`/v1/agent-client-allowlist/entries/${e.id}`, { method: 'DELETE' })
                    return e.status === 'blocked' ? 'Unblocked: the next sign-in shows as a new request.' : 'Removed from the list.'
                  })
                }
              >
                {e.status === 'blocked' ? 'Unblock' : 'Remove from the list'}
                {sel.entries.length > 1 ? ` (${entryName(e, sel.entries)})` : ''}
              </button>
            ))}
          </div>
        </section>
      ) : (
        <p className="m-0 rounded-[10px] border border-dashed border-input px-4 py-3.5 text-muted-foreground">
          Pick an AI tool to see how to add the URL to it, who has connected, and whether it is allowed.
        </p>
      )}

      <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(420px,100%),1fr))]">
        <section className="card flex flex-col gap-3 p-5">
          <div className="flex items-start justify-between gap-4">
            <div className="flex flex-col gap-1">
              <b>Only allow listed AI tools</b>
              <span className="text-[13px] text-muted-foreground">
                On: an AI tool that is not listed cannot sign in for a member; they can ask for it, and the request lands here. Blocking or
                removing one revokes its connections at once. Off: any AI tool a member signs in with is allowed.
              </span>
            </div>
            <Switch
              aria-label="Only allow listed AI tools"
              checked={allowlist.enabled}
              disabled={busy}
              onCheckedChange={(checked) =>
                void run(async () => {
                  const r = await apiFetch<{ revokedGrants: number }>('/v1/agent-client-allowlist', { method: 'PATCH', body: JSON.stringify({ enabled: checked }) })
                  return checked ? `Allowlist on.${r.revokedGrants ? ` ${r.revokedGrants} connection(s) revoked.` : ''}` : 'Allowlist off.'
                })
              }
            />
          </div>
          <div className="grid gap-2 sm:grid-cols-[180px_1fr_auto] sm:items-end">
            <div>
              <label className="label" htmlFor="entry-kind">
                Add an AI tool by
              </label>
              <select id="entry-kind" className="select" value={addKind} onChange={(e) => setAddKind(e.target.value as Kind)}>
                <option value="redirect_uri">Exact callback</option>
                <option value="client_id">Client ID</option>
                <option value="client_target">Built-in client</option>
              </select>
            </div>
            <div>
              <label className="label" htmlFor="entry-value">
                Value
              </label>
              <input
                id="entry-value"
                className="input mono text-[13px]"
                value={addValue}
                onChange={(e) => setAddValue(e.target.value)}
                placeholder={addKind === 'redirect_uri' ? 'https://claude.ai/api/mcp/auth_callback' : addKind === 'client_id' ? 'mcp_…' : 'cursor, claude-code, vscode…'}
              />
            </div>
            <button
              type="button"
              className="btn"
              disabled={busy || !addValue.trim()}
              onClick={() =>
                void run(async () => {
                  await apiFetch('/v1/agent-client-allowlist/entries', { method: 'POST', body: JSON.stringify({ kind: addKind, value: addValue.trim() }) })
                  setAddValue('')
                  return 'AI tool allowed.'
                })
              }
            >
              Allow
            </button>
          </div>
          <span className="text-[13px] text-muted-foreground">Callbacks match exactly; there are no wildcards or prefixes.</span>
        </section>

        <OrgApiKeys />

        <section id="checkrail-mcp" className="card flex flex-col gap-3 p-5">
          <div className="flex items-center gap-3">
            <CheckRailMark className="logo logo-sm" />
            <b>Set up by chatting</b>
          </div>
          <span className="text-[13px] text-muted-foreground">
            CheckRail’s own tools come with your CheckRail connector: once you connect an AI tool to it, ask it to draft connectors and rules
            for you and submit them for review — you approve them here. It can never approve, publish or enable anything. Owners, admins,
            editors and security reviewers get them automatically; deny <b className="font-medium">CheckRail (admin tools)</b> on Policies to
            keep them out of one AI tool.
          </span>
          <span className="text-[13px] text-muted-foreground">
            For an AI tool on a laptop without CheckRail Agent, or to keep them in a connector of their own, use this URL instead:
          </span>
          {mcpUrl ? <CopyRow id="checkrail-mcp-url" label="CheckRail MCP Server URL" value={mcpUrl} /> : null}
          {chatting.length ? (
            <div className="flex flex-col">
              {chatting.map((g) => (
                <div key={g.id} className="kv items-center">
                  <span>
                    <b className="font-medium">{g.memberName ?? g.memberEmail}</b>{' '}
                    <span className="text-muted-foreground">
                      · {g.clientName ?? 'AI tool'} · connected {when(g.createdAt)}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={busy}
                    onClick={() => void run(async () => {
                      await apiFetch(`/v1/mcp-client-grants/${g.id}/revoke`, { method: 'POST', body: '{}' })
                      return 'Connection revoked.'
                    })}
                  >
                    Revoke
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      </div>
    </>
  )
}
