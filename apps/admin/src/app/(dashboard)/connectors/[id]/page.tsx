'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { useParams, useRouter, useSearchParams } from 'next/navigation'
import { evaluateToolPolicy, policySummary } from '@checkrail-ai/mcp-governance/policy'
import { AccessEditor, reach } from '@/components/connectors/access-editor'
import { ToolPolicyTable, type AgentClientRef, type ApiRule } from '@/components/connectors/policy-editor'
import { ClientCredentialsSetup, HeadersSetup, LockDownPanel, SetupSteps, SignInReady, SignInSetup, afterRegisterSteps, lockDownItems, type Overview } from '@/components/connectors/sign-in-setup'
import { ConnectorStatusBadge } from '@/components/connectors/status'
import { TestPanel } from '@/components/connectors/test-panel'
import { ToolChanges, useToolChanges } from '@/components/connectors/tool-changes'
import { VendorLogo } from '@/components/connectors/vendor-logo'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { hostOf, type CatalogConnector, type CatalogTool, type Connector, type TeamRef } from '@/components/connectors/types'
import { apiFetch, ApiError } from '@/lib/api'
import { useSession } from '@/lib/session'
import type { UsageSummary } from '@/lib/usage-types'

interface Detail extends Connector {
  members: number
  calls7d: number
  denied7d: number
  enabledBy: { at: string; name: string | null } | null
  policyChanged: { at: string; name: string | null } | null
  signInDetail:
    | { kind?: 'oauth' | 'client_credentials'; clientId: string; scopes: string[]; secretSetAt: string | null; source: string; lockdownConfirmed: string[] }
    | { kind: 'static_headers'; headerNames: string[]; secretSetAt: string | null }
    | null
}

type Tab = 'policy' | 'changes' | 'access' | 'signin' | 'lockdown' | 'linked' | 'usage'
const date = (iso: string) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short' })
const ago = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—')

function Stat({ label, value, sub, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: 'key' }) {
  return (
    <div className={`card p-4 ${tone === 'key' ? 'border-credential-line' : ''}`}>
      <div className="text-[13px] text-muted-foreground">{label}</div>
      <div className={`text-xl font-semibold ${tone === 'key' ? 'text-credential' : ''}`}>
        {value} {sub ? <span className="text-sm font-normal text-muted-foreground">{sub}</span> : null}
      </div>
    </div>
  )
}

const originOf = (url: string) => {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/** What moving to `next` does to this connector's sign-in, in the same terms the API applies them (ADR-0022 §4). */
function moveNotes(connector: Detail, next: string, scopesChanged: boolean): { credential: string | null; notes: string[] } {
  const host = hostOf(next)
  const moved = originOf(next) !== originOf(connector.url)
  const notes = [
    'Access, tool policy and the tool list stay. It takes effect at once and is recorded as a review decided by you.',
    'A policy rule that names a tool stops matching if the new URL renamed that tool, and a tool no rule matches is allowed. Check the Changes tab afterwards.',
  ]
  if (connector.status === 'disabled') notes.push('The connector stays disabled.')
  if (connector.auth.type === 'static_headers') {
    return { credential: `Every call will send your stored ${connector.auth.headerNames.join(', ')} to ${host}. Check this address before you change it.`, notes }
  }
  if (connector.auth.type === 'client_credentials') {
    return { credential: `Every call will send a token from your shared OAuth client to ${host}. Check this address before you change it.`, notes }
  }
  if (connector.auth.type === 'oauth') {
    if (!moved && !scopesChanged) notes.push('Linked accounts stay linked: this is the same server.')
    else {
      notes.push(`${moved ? 'This is a different server' : 'The scopes change'}, so ${connector.linkedAccounts ?? 0} linked account${connector.linkedAccounts === 1 ? ' is' : 's are'} revoked and members link again.`)
      notes.push(
        connector.signIn?.source === 'dcr' || connector.signIn?.source === 'cimd'
          ? 'The self-registered OAuth app is removed too: an admin registers again on the Sign-in tab.'
          : 'Lock-down ticks clear. If the provider moved too, update the OAuth app on the Sign-in tab.',
      )
    }
  }
  return { credential: null, notes }
}

/**
 * "Change URL" (ADR-0022 §4). The Sign-in, Access and Policy of the connector
 * stay. `ponytail:` no test against the new url before the swap, because a test
 * would send credentials there before anyone confirmed it. The test runs right
 * after instead; a wrong url costs an outage until it is changed again. Upgrade
 * path: a pending url the gateway can test without recording a catalog.
 */
function ChangeUrlDialog({ connector, catalogEntry, onClose, onChanged }: { connector: Detail; catalogEntry: CatalogConnector | undefined; onClose: () => void; onChanged: (message: string) => Promise<void> }) {
  const current = connector.auth.type === 'oauth' ? connector.auth.scopes : null
  const [url, setUrl] = useState('')
  const [scopeText, setScopeText] = useState(current?.join(' ') ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const next = url.trim()
  const valid = next !== connector.url && originOf(next) !== null && /^https?:$/.test(new URL(next).protocol)
  const scopes = [...new Set(scopeText.split(/[\s,]+/).filter(Boolean))]
  const scopesChanged = current !== null && [...scopes].sort().join(' ') !== [...new Set(current)].sort().join(' ')
  const impact = valid ? moveNotes(connector, next, scopesChanged) : null
  // The vendor moved to a new version on the same host (Atlassian v1 → v2): offer the Marketplace's URL and scopes.
  const newer = catalogEntry && catalogEntry.url !== connector.url && originOf(catalogEntry.url) === originOf(connector.url) ? catalogEntry : null

  async function save() {
    setBusy(true)
    setError(null)
    try {
      const r = await apiFetch<{ linkedAccountsRevoked: number; oauthAppRemoved: boolean; inlineInBundle: boolean }>(`/v1/connectors/${encodeURIComponent(connector.slug)}/url`, {
        method: 'POST',
        body: JSON.stringify({ url: next, ...(scopesChanged ? { scopes } : {}) }),
      })
      await onChanged(
        [
          `URL changed to ${hostOf(next)}.`,
          r.linkedAccountsRevoked ? `${r.linkedAccountsRevoked} linked account${r.linkedAccountsRevoked === 1 ? '' : 's'} revoked.` : '',
          r.oauthAppRemoved ? 'Set up sign-in again on the Sign-in tab.' : '',
          r.inlineInBundle ? `A published Bundle still defines ${connector.slug} inline: laptops keep calling the old URL until it is republished with a connectorRef.` : '',
        ]
          .filter(Boolean)
          .join(' '),
      )
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { detail?: string } | undefined) : undefined
      setError(body?.detail ?? (err instanceof Error ? err.message : 'Request failed'))
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Change the URL of {connector.name}</DialogTitle>
          <DialogDescription>
            Now: <span className="mono break-all">{connector.url}</span>
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <label className="label m-0" htmlFor="new-url">
            New URL
          </label>
          <input id="new-url" className="input mono" type="url" placeholder="https://mcp.example.com/mcp" autoFocus value={url} onChange={(e) => setUrl(e.target.value)} />
        </div>
        {newer && next !== newer.url ? (
          <button
            type="button"
            className="btn"
            onClick={() => {
              setUrl(newer.url)
              if (current) setScopeText(newer.scopes)
            }}
          >
            Use the Marketplace’s current URL{current ? ' and scopes' : ''}
          </button>
        ) : null}
        {current ? (
          <div className="flex flex-col gap-1.5">
            <label className="label m-0" htmlFor="new-scopes">
              Scopes
            </label>
            <textarea id="new-scopes" className="input mono text-[13px]" rows={3} placeholder="provider default" value={scopeText} onChange={(e) => setScopeText(e.target.value)} />
          </div>
        ) : null}
        {impact?.credential ? <p className="m-0 text-credential">{impact.credential}</p> : null}
        {impact?.notes.map((note) => (
          <p key={note} className="m-0 text-[13px] text-muted-foreground">
            {note}
          </p>
        ))}
        {error ? <p className="m-0 text-denied">{error}</p> : null}
        <DialogFooter>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={!valid || busy} onClick={() => void save()}>
            Change URL
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Connector detail: Policy, Access, Sign-in, Linked accounts and Usage for one connector. */
export default function ConnectorDetailPage() {
  const { id } = useParams<{ id: string }>()
  const params = useSearchParams()
  const { hasRole, loading } = useSession()
  const router = useRouter()
  const isSecurity = hasRole('security')
  const isAdmin = hasRole('admin')
  const [connector, setConnector] = useState<Detail | null>(null)
  const [tools, setTools] = useState<CatalogTool[]>([])
  const [rules, setRules] = useState<ApiRule[]>([])
  const [teams, setTeams] = useState<TeamRef[]>([])
  const [clients, setClients] = useState<AgentClientRef[]>([])
  const [overview, setOverview] = useState<Overview | null>(null)
  const [usage, setUsage] = useState<UsageSummary | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<Tab>((params.get('tab') as Tab) || 'policy')
  const [editAccess, setEditAccess] = useState(false)
  const [editSignIn, setEditSignIn] = useState(false)
  // ?test=1 is the hand-off link from Add connector: open the test panel straight away.
  const [testing, setTesting] = useState(params.get('test') === '1')
  const [changingUrl, setChangingUrl] = useState(false)
  const [confirm, setConfirm] = useState<{ title: string; body: string; action: string; go: () => void } | null>(null)
  const [catalogEntry, setCatalogEntry] = useState<CatalogConnector | undefined>(undefined)
  // A server a Bundle defines has tool changes too, but no connector to open: only the changes show.
  const [bundleServer, setBundleServer] = useState(false)
  const toolChanges = useToolChanges(connector?.slug ?? (bundleServer ? id : undefined), isSecurity)

  const load = useCallback(async () => {
    const r = await apiFetch<{ connector: Detail }>(`/v1/connectors/${encodeURIComponent(id)}`)
    setConnector(r.connector)
    const slug = r.connector.slug
    // The Marketplace entry's credential form; a connector not from the catalog has none.
    apiFetch<{ connectors: CatalogConnector[] }>('/v1/marketplace')
      .then((m) => setCatalogEntry(m.connectors.find((c) => c.slug === slug)))
      .catch(() => undefined)
    const catalog = await apiFetch<{ tools: (Omit<CatalogTool, 'name'> & { toolName: string })[] }>(`/v1/mcp-servers/${encodeURIComponent(slug)}/tool-catalog`)
    setTools(catalog.tools.map((t) => ({ ...t, name: t.toolName })))
    if (isSecurity) {
      const subjects = await apiFetch<{ teams: TeamRef[]; agentClients: AgentClientRef[] }>('/v1/tool-policy/subjects')
      setTeams(subjects.teams)
      setClients(subjects.agentClients)
    }
    if (isAdmin) {
      const [o, u] = await Promise.all([
        r.connector.auth.type === 'oauth' || r.connector.auth.type === 'client_credentials'
          ? apiFetch<Overview>('/v1/upstream-oauth-apps')
          : Promise.resolve(null),
        apiFetch<UsageSummary>(`/v1/analytics/usage/summary?preset=7d&mcpServerId=${encodeURIComponent(slug)}`),
      ])
      setOverview(o)
      setUsage(u)
    }
  }, [id, isAdmin, isSecurity])

  useEffect(() => {
    if (loading) return
    if (!hasRole('editor') && !isSecurity) {
      router.replace('/')
      return
    }
    load().catch((e) => {
      if (isSecurity && e instanceof ApiError && e.status === 404 && params.get('tab') === 'changes') setBundleServer(true)
      else setError(e instanceof Error ? e.message : 'Failed to load')
    })
  }, [hasRole, isSecurity, load, loading, params, router])

  /** `done: null` when the action leaves the page (nothing to reload). */
  async function run(action: () => Promise<unknown>, done: string | null) {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await action()
      if (done === null) return
      setMessage(done)
      await load()
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { detail?: string } | undefined) : undefined
      setError(body?.detail ?? (err instanceof Error ? err.message : 'Request failed'))
    } finally {
      setBusy(false)
    }
  }
  const act = (path: string, done: string) =>
    run(() => apiFetch(`/v1/connectors/${encodeURIComponent(connector!.slug)}/${path}`, { method: 'POST', body: '{}' }), done)

  if (bundleServer) {
    return (
      <>
        <Link href="/connectors" className="text-[13px] no-underline">
          ← Connectors
        </Link>
        <h1 className="m-0 text-[28px] leading-9 font-semibold">{id}</h1>
        <ToolChanges slug={id} name={id} changes={toolChanges.changes} error={toolChanges.error} onReviewed={toolChanges.reload} />
      </>
    )
  }
  if (!connector) {
    return error ? <p className="text-denied">{error}</p> : <div className="card h-40 animate-pulse" aria-label="Loading connector" />
  }

  const slug = connector.slug
  const oauth = connector.auth.type === 'oauth'
  const hasSignIn = connector.auth.type !== 'none'
  const server = overview?.servers.find((s) => s.serverId === slug)
  const accounts = overview?.linkedAccounts.filter((a) => a.serverId === slug) ?? []
  const access = connector.access ?? { allMembers: false, teamIds: [] }
  const reached = reach(access, teams, connector.members)
  const evalTool = (t: CatalogTool) => ({ name: t.name, annotations: { readOnlyHint: t.readOnlyHint ?? undefined, destructiveHint: t.destructiveHint ?? undefined } })
  const allowed = tools.filter((t) => evaluateToolPolicy(rules, slug, evalTool(t), { teamIds: [], agentClientIds: [] }).effect === 'allow').length
  const confirmed = connector.signInDetail && 'lockdownConfirmed' in connector.signInDetail ? connector.signInDetail.lockdownConfirmed : []
  const appSaved = oauth && connector.signInDetail !== null && connector.signInDetail.kind !== 'static_headers'
  const lockItems = lockDownItems(connector.url, slug, connector.name)
  const lockDone = lockItems.filter((i) => confirmed.includes(i.title)).length
  const tabs: [Tab, string][] = [
    ['policy', 'Policy'],
    ...(isSecurity ? ([['changes', toolChanges.decisions ? `Changes · ${toolChanges.decisions}` : 'Changes']] as [Tab, string][]) : []),
    ['access', 'Access'],
    ...(hasSignIn ? ([['signin', 'Sign-in']] as [Tab, string][]) : []),
    ...(isAdmin ? ([['lockdown', appSaved ? `Lock-down · ${lockDone}/${lockItems.length}` : 'Lock-down']] as [Tab, string][]) : []),
    ...(oauth ? ([['linked', `Linked accounts · ${connector.linkedAccounts ?? 0}`]] as [Tab, string][]) : []),
    ...(isAdmin ? ([['usage', 'Usage']] as [Tab, string][]) : []),
  ]
  const lastWeek = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(Date.now() - (6 - i) * 86400000).toISOString().slice(0, 10)
    const p = usage?.dailyTrend.find((x) => x.date === d)
    return { day: new Date(`${d}T12:00:00Z`).toLocaleDateString([], { weekday: 'short' }), count: p?.count ?? 0, denied: p?.denied ?? 0 }
  })
  const peak = Math.max(1, ...lastWeek.map((d) => d.count))

  return (
    <>
      <Link href="/connectors" className="text-[13px] no-underline">
        ← Connectors
      </Link>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-4">
          <VendorLogo name={connector.name} icon={connector.icon} className="logo logo-lg" />
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="m-0 text-[28px] leading-9 font-semibold">{connector.name}</h1>
              <ConnectorStatusBadge status={connector.status} />
            </div>
            <span className="mono text-[13px] break-all text-muted-foreground">
              {hostOf(connector.url)}
              {connector.status === 'enabled' && connector.enabledBy
                ? ` · enabled${connector.enabledBy.name ? ` by ${connector.enabledBy.name}` : ''} on ${date(connector.enabledBy.at)}`
                : ''}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {connector.status === 'draft' && isSecurity ? (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void act('enable', 'Enabled.')}>
              Enable
            </button>
          ) : null}
          {connector.status === 'in_review' && isSecurity ? (
            // Inline enable skips nobody's queue: a submitted connector is decided in the inbox.
            <Link href="/review" className="btn btn-primary">
              Decide in Review
            </Link>
          ) : null}
          {connector.status === 'draft' && !isSecurity ? (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void act('submit', 'Submitted for review.')}>
              Submit for review
            </button>
          ) : null}
          {(connector.status === 'enabled' || connector.status === 'disabled') && isSecurity ? (
            <button type="button" className="btn" disabled={busy} onClick={() => setChangingUrl(true)}>
              Change URL
            </button>
          ) : null}
          {connector.status === 'enabled' && isSecurity ? (
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void act('disable', 'Disabled: no AI tool reaches it any more.')}>
              Disable
            </button>
          ) : null}
          {connector.status === 'draft' || connector.status === 'needs_sign_in_setup' ? (
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() =>
                setConfirm({
                  title: `Delete the ${connector.name} draft?`,
                  body: 'Its sign-in setup, test results and tool policy are deleted with it. This cannot be undone.',
                  action: 'Delete draft',
                  go: () =>
                    void run(async () => {
                      await apiFetch(`/v1/connectors/${encodeURIComponent(slug)}`, { method: 'DELETE' })
                      router.push('/connectors')
                    }, null),
                })
              }
            >
              Delete
            </button>
          ) : null}
          {connector.status === 'disabled' && isSecurity ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void act('reenable', oauth ? 'Enabled again. Members link their accounts again.' : 'Enabled again.')}
            >
              Enable again
            </button>
          ) : null}
        </div>
      </div>
      {message ? <p className="m-0 text-allowed">{message}</p> : null}
      {error ? <p className="m-0 text-denied">{error}</p> : null}

      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(180px,100%),1fr))]">
        <Stat
          label="Who can use it"
          value={access.allMembers ? 'All members' : access.teamIds.length ? `${access.teamIds.length} Team${access.teamIds.length === 1 ? '' : 's'}` : 'Nobody yet'}
          sub={access.allMembers || access.teamIds.length ? String(reached.n || '') : undefined}
        />
        {oauth ? (
          <Stat label="Linked accounts" value={connector.linkedAccounts ?? 0} sub={`of ${connector.members}`} tone="key" />
        ) : connector.auth.type === 'static_headers' ? (
          <Stat
            label="Sign-in"
            value="Shared headers"
            sub={connector.auth.headerNames.join(', ') || 'not set'}
            tone="key"
          />
        ) : connector.auth.type === 'client_credentials' ? (
          <Stat label="Sign-in" value="Client credentials" sub={connector.signIn?.configured ? 'encrypted' : 'not set'} tone="key" />
        ) : (
          <Stat label="Sign-in" value="None" />
        )}
        <Stat label="What it may do" value={tools.length ? allowed : '—'} sub={tools.length ? `of ${tools.length} tools` : 'not tested yet'} />
        <Stat
          label="Calls · 7 days"
          value={connector.calls7d.toLocaleString()}
          sub={connector.denied7d ? <span className="text-denied">· {connector.denied7d} denied</span> : undefined}
        />
      </div>

      <div className="tabs" role="tablist" aria-label={`${connector.name} connector`}>
        {tabs.map(([key, label]) => (
          <button key={key} type="button" role="tab" className={tab === key ? 'tab tab-on' : 'tab'} aria-selected={tab === key} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'policy' ? (
        <>
          <ToolPolicyTable
            slug={slug}
            name={connector.name}
            tools={tools}
            teams={teams}
            clients={clients}
            canEdit={isSecurity}
            changed={connector.policyChanged}
            onRulesChange={setRules}
            hosted={Boolean(catalogEntry?.hosted && catalogEntry.url === connector.url)}
          />
          {connector.status !== 'disabled' ? (
            testing ? (
              <div className="card flex flex-col gap-3 p-5">
                <b>Refresh the tool list</b>
                <TestPanel key={connector.url} slug={slug} name={connector.name} icon={connector.icon} authType={connector.auth.type} onTools={() => void Promise.all([load(), toolChanges.reload()])} />
              </div>
            ) : (
              <button type="button" className="btn btn-sm self-start" onClick={() => setTesting(true)}>
                {tools.length ? 'Refresh the tool list' : oauth ? 'Test with your account' : 'Test connector'}
              </button>
            )
          ) : null}
        </>
      ) : null}

      {tab === 'changes' && isSecurity ? (
        <ToolChanges
          slug={slug}
          name={connector.name}
          changes={toolChanges.changes}
          error={toolChanges.error}
          onReviewed={() => Promise.all([load(), toolChanges.reload()])}
        />
      ) : null}

      {tab === 'access' ? (
        <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(380px,100%),1fr))]">
          <div className="card flex flex-col gap-1 p-5">
            <div className="flex items-center justify-between pb-2">
              <b>Teams</b>
              {isSecurity ? (
                <button type="button" className="btn btn-sm" onClick={() => setEditAccess(!editAccess)}>
                  {editAccess ? 'Done' : 'Change'}
                </button>
              ) : null}
            </div>
            {editAccess ? (
              <AccessEditor slug={slug} teams={teams} members={connector.members} initial={access} onSaved={() => void load()} />
            ) : access.allMembers ? (
              <div className="kv">
                <span>All members</span>
                <span className="mono text-xs text-muted-foreground">{connector.members}</span>
              </div>
            ) : access.teamIds.length ? (
              access.teamIds.map((tid) => {
                const t = teams.find((x) => x.id === tid)
                return (
                  <div key={tid} className="kv">
                    <span>{t?.name ?? 'A Team'}</span>
                    <span className="mono text-xs text-muted-foreground">{t?.memberCount ?? ''}</span>
                  </div>
                )
              })
            ) : (
              <p className="m-0 text-muted-foreground">Nobody can use it yet.</p>
            )}
            {oauth ? (
              <span className="pt-2 text-[13px] text-muted-foreground">
                Removing a team revokes its members’ linked {connector.name} accounts.
              </span>
            ) : null}
          </div>
          <div className="card flex flex-col gap-1 p-5">
            <div className="flex items-center justify-between pb-2">
              <b>AI tools</b>
              {isSecurity ? (
                <Link className="btn btn-sm" href={`/policies?connector=${encodeURIComponent(slug)}`}>
                  Change
                </Link>
              ) : null}
            </div>
            {clients.length === 0 ? <p className="m-0 text-muted-foreground">No AI tools approved yet.</p> : null}
            {clients.map((cl) => {
              const summary = policySummary(rules, slug, { teamIds: [], agentClientIds: [cl.id] }, tools.length ? tools.map(evalTool) : null)
              const badge =
                summary === 'All tools allowed'
                  ? { cls: 'badge b-allow', text: 'allowed' }
                  : summary === 'No tools allowed'
                    ? { cls: 'badge b-deny', text: 'blocked' }
                    : summary === 'Read only'
                      ? { cls: 'badge b-allow', text: 'allowed · read-only' }
                      : { cls: 'badge b-allow', text: 'allowed · limited' }
              return (
                <div key={cl.id} className="kv">
                  <span>{cl.label ?? cl.value}</span>
                  <span className={badge.cls} title={summary}>
                    {badge.text}
                  </span>
                </div>
              )
            })}
            <span className="pt-2 text-[13px] text-muted-foreground">
              Every approved AI tool reaches it, within the connector’s policy. Limit one with a rule in Policies.
            </span>
          </div>
        </div>
      ) : null}

      {tab === 'signin' && hasSignIn ? (
        !isAdmin ? (
          <p className="m-0 text-muted-foreground">An admin manages the credentials for this connector.</p>
        ) : connector.auth.type === 'static_headers' ? (
          <HeadersSetup
            slug={slug}
            displayName={connector.name}
            credential={catalogEntry?.credential}
            existingNames={connector.auth.headerNames}
            frozen={connector.status !== 'draft' && connector.status !== 'needs_sign_in_setup'}
            onSaved={async (text) => {
              setMessage(text)
              await load()
            }}
            onError={setError}
          />
        ) : connector.auth.type === 'client_credentials' ? (
          editSignIn || !connector.signInDetail || connector.signInDetail.kind === 'static_headers' ? (
            server ? (
              <div className="card p-5">
                <ClientCredentialsSetup
                  server={server}
                  onSaved={async (text) => {
                    setMessage(text)
                    setEditSignIn(false)
                    await load()
                  }}
                  onError={setError}
                  onCancel={connector.signInDetail ? () => setEditSignIn(false) : undefined}
                />
              </div>
            ) : (
              <div className="card h-24 animate-pulse" />
            )
          ) : (
            <div className="card flex max-w-[540px] flex-col border-credential-line p-5">
              <div className="flex items-center justify-between pb-2">
                <b className="text-credential">Shared OAuth client credentials</b>
                <span className="badge b-key">encrypted</span>
              </div>
              <div className="kv">
                <span className="text-muted-foreground">Client ID</span>
                <span className="mono text-[13px] break-all">{connector.signInDetail.clientId}</span>
              </div>
              <div className="kv">
                <span className="text-muted-foreground">Client secret</span>
                <span className="flex items-center gap-2.5">
                  <span className="mono text-[13px]">{connector.signInDetail.secretSetAt ? '••••••••' : 'none'}</span>
                  {connector.signInDetail.secretSetAt ? (
                    <span className="text-xs text-muted-foreground">set {date(connector.signInDetail.secretSetAt)}</span>
                  ) : null}
                </span>
              </div>
              <div className="kv">
                <span className="text-muted-foreground">Scopes</span>
                <span className="mono text-[13px]">{connector.signInDetail.scopes.join(', ') || 'provider default'}</span>
              </div>
              <div className="kv">
                <span className="text-muted-foreground">Token endpoint</span>
                <span className="text-[13px]">{server?.app?.tokenEndpoint ? hostOf(server.app.tokenEndpoint) : 'discovered from server'}</span>
              </div>
              <div className="flex gap-2 pt-3">
                <button type="button" className="btn btn-sm btn-key" onClick={() => setEditSignIn(true)}>
                  Rotate credentials
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={busy}
                  onClick={() =>
                    setConfirm({
                      title: 'Remove client credentials?',
                      body: `Calls to ${connector.name} will stop until new client credentials are set up.`,
                      action: 'Remove client credentials',
                      go: () =>
                        void run(
                          () => apiFetch(`/v1/upstream-oauth-apps/${encodeURIComponent(slug)}`, { method: 'DELETE' }),
                          'Client credentials removed.',
                        ),
                    })
                  }
                >
                  Remove
                </button>
              </div>
            </div>
          )
        ) : editSignIn || !connector.signInDetail || connector.signInDetail.kind === 'static_headers' ? (
          server && overview ? (
            <div className="card p-5">
              <SignInSetup
                server={server}
                callbackUrl={overview.callbackUrl}
                onSaved={async (text) => {
                  setMessage(text)
                  setEditSignIn(false)
                  await load()
                }}
                onError={setError}
                onCancel={connector.signInDetail ? () => setEditSignIn(false) : undefined}
              />
            </div>
          ) : (
            <div className="card h-24 animate-pulse" />
          )
        ) : connector.signInDetail.source !== 'admin' ? (
          <div className="card flex max-w-[760px] flex-col gap-4 p-5">
            <SignInReady provider={connector.name} source={connector.signInDetail.source} onChange={() => setEditSignIn(true)} />
            {server && overview && afterRegisterSteps(server, overview.callbackUrl).length ? (
              <div className="flex flex-col gap-3">
                <b>One step left at {connector.name}</b>
                <SetupSteps id={`${slug}-after`} steps={afterRegisterSteps(server, overview.callbackUrl)} />
              </div>
            ) : null}
            <details className="text-[14px]">
              <summary className="cursor-pointer text-muted-foreground">Registration details</summary>
              <div className="flex flex-col pt-2">
                <div className="kv">
                  <span className="text-muted-foreground">Client ID</span>
                  <span className="mono text-[13px] break-all">{connector.signInDetail.clientId}</span>
                </div>
                <div className="kv">
                  <span className="text-muted-foreground">Scopes</span>
                  <span className="mono text-[13px]">{connector.signInDetail.scopes.join(', ') || 'provider default'}</span>
                </div>
                <div className="kv">
                  <span className="text-muted-foreground">Endpoints</span>
                  <span className="text-[13px]">{server?.app?.authorizationEndpoint ? hostOf(server.app.authorizationEndpoint) : 'discovered from server'}</span>
                </div>
                <div className="pt-3">
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={busy}
                    onClick={() =>
                      setConfirm({
                        title: 'Remove the OAuth app?',
                        body: `Every linked ${connector.name} account is revoked, and Members link again once a new app is set up.`,
                        action: 'Remove OAuth app',
                        go: () =>
                          void run(
                            () => apiFetch(`/v1/upstream-oauth-apps/${encodeURIComponent(slug)}`, { method: 'DELETE' }),
                            'OAuth app removed; linked accounts revoked.',
                          ),
                      })
                    }
                  >
                    Remove
                  </button>
                </div>
              </div>
            </details>
          </div>
        ) : (
          <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(380px,100%),1fr))]">
            <div className="card flex flex-col border-credential-line p-5">
              <div className="flex items-center justify-between pb-2">
                <b className="text-credential">Your OAuth app</b>
                <span className="badge b-key">encrypted</span>
              </div>
              <div className="kv">
                <span className="text-muted-foreground">Client ID</span>
                <span className="mono text-[13px] break-all">{connector.signInDetail.clientId}</span>
              </div>
              <div className="kv">
                <span className="text-muted-foreground">Client secret</span>
                <span className="flex items-center gap-2.5">
                  <span className="mono text-[13px]">{connector.signInDetail.secretSetAt ? '••••••••' : 'none'}</span>
                  {connector.signInDetail.secretSetAt ? (
                    <span className="text-xs text-muted-foreground">set {date(connector.signInDetail.secretSetAt)}</span>
                  ) : null}
                </span>
              </div>
              <div className="kv">
                <span className="text-muted-foreground">Scopes</span>
                <span className="mono text-[13px]">{connector.signInDetail.scopes.join(', ') || 'provider default'}</span>
              </div>
              <div className="kv">
                <span className="text-muted-foreground">Endpoints</span>
                <span className="text-[13px]">{server?.app?.authorizationEndpoint ? hostOf(server.app.authorizationEndpoint) : 'discovered from server'}</span>
              </div>
              <div className="flex gap-2 pt-3">
                <button type="button" className="btn btn-sm btn-key" onClick={() => setEditSignIn(true)}>
                  Rotate secret
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setEditSignIn(true)}>
                  Edit
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={busy}
                  onClick={() =>
                    setConfirm({
                      title: 'Remove the OAuth app?',
                      body: `Every linked ${connector.name} account is revoked, and Members link again once a new app is set up.`,
                      action: 'Remove OAuth app',
                      go: () =>
                        void run(
                          () => apiFetch(`/v1/upstream-oauth-apps/${encodeURIComponent(slug)}`, { method: 'DELETE' }),
                          'OAuth app removed; linked accounts revoked.',
                        ),
                    })
                  }
                >
                  Remove
                </button>
              </div>
            </div>
          </div>
        )
      ) : null}

      {tab === 'lockdown' && isAdmin ? (
        <div className="card flex max-w-[860px] flex-col gap-4 p-6">
          <div className="flex flex-col gap-1">
            <b className="text-lg">Lock {connector.name} down to CheckRail</b>
            <span className="text-muted-foreground">
              Settings at {connector.name} and in your AI tools that make CheckRail the only way through. Do them once sign-in works.
            </span>
          </div>
          <LockDownPanel
            key={confirmed.join('|')}
            slug={slug}
            url={connector.url}
            name={connector.name}
            initial={confirmed}
            canConfirm={appSaved}
            providerSide={oauth}
            onChange={() => void load()}
            onError={setError}
          />
          {oauth && !appSaved ? <span className="text-[13px] text-credential">Set up sign-in first to tick these off.</span> : null}
        </div>
      ) : null}

      {tab === 'linked' && oauth ? (
        <>
          <span className="text-muted-foreground">
            {connector.linkedAccounts ?? 0} member{connector.linkedAccounts === 1 ? '' : 's'} linked. The other{' '}
            {Math.max(0, connector.members - (connector.linkedAccounts ?? 0))} are asked to link the first time a {connector.name} tool runs.
            Token values are never shown.
          </span>
          {!isAdmin ? null : accounts.length === 0 ? (
            <p className="m-0 text-muted-foreground">No member has linked an account yet.</p>
          ) : (
            <div className="card overflow-x-auto">
              <table className="tbl min-w-[760px]">
                <thead>
                  <tr>
                    <th>Member</th>
                    <th>Scopes</th>
                    <th>Linked</th>
                    <th>Last used</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <b className="font-medium">{a.memberName ?? a.memberEmail}</b>
                      </td>
                      <td className="mono text-xs text-muted-foreground">{a.grantedScopes ?? '—'}</td>
                      <td className="text-muted-foreground">{date(a.linkedAt)}</td>
                      <td className="text-muted-foreground">{ago(a.lastUsedAt)}</td>
                      <td className="text-right">
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={busy}
                          onClick={() =>
                            void run(() => apiFetch(`/v1/linked-accounts/admin/${a.id}`, { method: 'DELETE' }), 'Linked account revoked at the provider and removed.')
                          }
                        >
                          Revoke
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : null}

      {tab === 'usage' && isAdmin ? (
        <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(420px,100%),1fr))]">
          <div className="card flex flex-col gap-4 p-5">
            <div className="flex justify-between">
              <b>Calls per day</b>
              <span className="text-xs text-muted-foreground">
                allowed · <span className="text-denied">denied</span>
              </span>
            </div>
            <div
              className="flex h-40 items-end gap-3"
              role="img"
              aria-label={`Calls per day over the last 7 days: ${lastWeek.map((d) => `${d.day} ${d.count} (${d.denied} denied)`).join(', ')}`}
            >
              {lastWeek.map((d) => (
                <div key={d.day} className="flex h-full flex-1 flex-col justify-end gap-0.5">
                  {d.denied ? <div className="rounded-t-[3px] bg-denied" style={{ height: Math.max(3, (d.denied / peak) * 120) }} /> : null}
                  <div className="rounded-t-[3px] bg-primary opacity-85" style={{ height: ((d.count - d.denied) / peak) * 120 }} />
                  <span className="mono pt-1 text-center text-[11px] text-muted-foreground">{d.day}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="card flex flex-col p-5">
            <b className="pb-2">Top tools</b>
            {usage?.topTools.length ? null : <p className="m-0 text-muted-foreground">No calls in the last 7 days.</p>}
            {usage?.topTools.map((t) => (
              <div key={t.toolName} className="kv">
                <span className="mono text-[13px]">{t.toolName}</span>
                <span className={`mono text-[13px] ${t.deniedCount === t.count ? 'text-denied' : 'text-muted-foreground'}`}>
                  {t.deniedCount === t.count ? `${t.count} denied` : `${t.count}${t.deniedCount ? ` · ${t.deniedCount} denied` : ''}`}
                </span>
              </div>
            ))}
            <Link href={`/activity?mcpServerId=${encodeURIComponent(slug)}`} className="pt-2.5 text-[13px]">
              See every call in Activity →
            </Link>
          </div>
        </div>
      ) : null}

      {changingUrl ? (
        <ChangeUrlDialog
          connector={connector}
          catalogEntry={catalogEntry}
          onClose={() => setChangingUrl(false)}
          onChanged={async (text) => {
            setChangingUrl(false)
            setError(null)
            setMessage(text)
            await load()
            // Straight to the test panel, after the reload so it runs once: it lists the new server's tools, and a catalog change shows up as flagged.
            setTab('policy')
            setTesting(true)
          }}
        />
      ) : null}

      <Dialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        {confirm ? (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{confirm.title}</DialogTitle>
              <DialogDescription>{confirm.body}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <button type="button" className="btn" onClick={() => setConfirm(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  confirm.go()
                  setConfirm(null)
                }}
              >
                {confirm.action}
              </button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  )
}
