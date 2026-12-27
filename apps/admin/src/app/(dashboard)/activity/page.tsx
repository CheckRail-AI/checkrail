'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { Lock } from 'lucide-react'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { OUTCOMES, type Outcome } from '@/components/usage/outcomes'
import { apiFetch } from '@/lib/api'
import { useSession } from '@/lib/session'
import { useRbacGuard } from '@/lib/use-rbac-guard'
import { getApiUrl } from '@/lib/utils'

interface Row {
  at: string
  outcome: Outcome
  member: { id: string; name: string | null; email: string | null; team: string | null }
  aiTool: string | null
  mcpServerId: string | null
  toolName: string | null
  durationMs: number | null
}

interface Views {
  aiTools: { client: string; name: string }[]
  tiles: { calls: number; denied: number; notLinked: number; notApproved: number; activeMembers: number; members: number }
  byTool: { mcpServerId: string; toolName: string; calls: number; denied: number; members: number }[]
  byMember: { memberId: string; name: string | null; email: string | null; team: string | null; calls: number; denied: number; notLinked: number; aiTools: string[] }[]
  unused: { slug: string; name: string; target: string; members: number }[]
}

interface AuditEntry {
  at: string
  actor: string
  action: string
  targetId: string
  metadata: Record<string, unknown> | null
}

type Tab = 'calls' | 'tools' | 'members' | 'unused' | 'audit'
const RANGES = [
  ['1d', 'Last 24 hours'],
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
  ['90d', 'Last 90 days'],
] as const
const OUTCOME_CHIPS: [Outcome | '', string][] = [
  ['', 'All'],
  ['allowed', 'Allowed'],
  ['denied', 'Denied'],
  ['not_linked', 'Not linked'],
  ['not_approved', 'Not approved'],
  ['error', 'Failed'],
]
const n = (x: number) => x.toLocaleString()
const stamp = (iso: string, withDate: boolean) =>
  new Date(iso).toLocaleString([], withDate ? { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit', second: '2-digit' })

/** One sentence per identity change, from its action and metadata (never secrets). */
const teams = (n: number) => `${n} team${n === 1 ? '' : 's'}`

function describe(e: AuditEntry): string {
  const m = (e.metadata ?? {}) as Record<string, string | number | undefined>
  const server = (m.mcpServerId as string) ?? e.targetId
  switch (e.action) {
    case 'bundle.go_live':
      return `Put ${m.bundle} v${m.version} live for ${m.allMembers ? 'all members' : teams((m.teamIds as unknown as string[])?.length ?? 0)}`
    case 'bundle.take_offline':
      return `Took ${m.bundle} offline`
    case 'connector.create':
      return `Drafted connector ${e.targetId}`
    case 'connector.enable':
      return m.reenabled ? `Re-enabled ${e.targetId}` : `Enabled ${e.targetId}`
    case 'connector.delete':
      return `Deleted draft connector ${e.targetId}`
    case 'connector.disable':
      return `Disabled ${e.targetId}`
    case 'connector.access.update':
      return `Changed who can use ${e.targetId}`
    case 'connector.update':
      return `Edited ${e.targetId}`
    case 'connector.url_change':
      return `Changed the URL of ${e.targetId} to ${m.to}`
    case 'connector.test':
      return `Tested ${e.targetId} with their account`
    case 'tool_policy.rule_set': {
      const what = m.selectorKind === 'name' ? m.toolName : m.selectorKind === 'any' ? 'all tools' : `${m.selectorKind} tools`
      const who = m.subjectKind === 'all_members' ? 'everyone' : m.subjectKind === 'team' ? 'a Team' : 'an AI tool'
      return `${m.effect === 'allow' ? 'Allowed' : 'Denied'} ${what} for ${who} on ${e.targetId}`
    }
    case 'tool_policy.rule_delete':
      return `Removed a rule on ${e.targetId}`
    case 'tool_policy.preset':
      return `Applied the ${String(m.preset ?? 'preset').replace('_', ' ')} preset on ${e.targetId}`
    case 'agent_client_allowlist.add':
      return `Allowed AI tool ${m.value ?? ''}`
    case 'agent_client_allowlist.approve':
      return `Approved AI tool ${m.value ?? ''}${Array.isArray(m.teamIds) && m.teamIds.length ? ' for Teams' : ' for all members'}`
    case 'agent_client_allowlist.block':
      return `Blocked AI tool ${m.value ?? ''}${m.revokedGrants ? ` · revoked ${m.revokedGrants} connection(s)` : ''}`
    case 'agent_client_allowlist.remove':
      return `Removed AI tool ${m.value ?? ''} from the list`
    case 'agent_client.request':
      return 'Asked for an AI tool to be approved'
    case 'agent_client.refused':
      return 'Tried an AI tool that is not approved'
    case 'upstream_oauth_app.save':
      return `Set up the OAuth app for ${server}`
    case 'upstream_oauth_app.delete':
      return `Removed the OAuth app for ${server}${m.revokedLinkedAccounts ? ` · revoked ${m.revokedLinkedAccounts} linked account(s)` : ''}`
    case 'upstream_oauth_app.lockdown':
      return `Confirmed provider lock-down for ${server}`
    case 'linked_account.link':
      return `Linked their ${server} account`
    case 'linked_account.revoke':
      return `Revoked a linked ${server} account`
    case 'mcp_client_grant.consent':
      return 'Connected an AI tool'
    case 'mcp_client_grant.revoke':
      return 'Revoked an AI tool connection'
    case 'member.deactivate':
      return 'Deactivated a member · their AI tool connections and linked accounts were revoked'
    case 'member.activate':
      return 'Reactivated a member'
    case 'organization.update':
      return m.to ? `Renamed organization to ${m.to}` : 'Updated organization details'
    case 'organization.skills_over_mcp':
      return m.enabled ? 'Started serving SkillPacks to connected AI tools' : 'Stopped serving SkillPacks to connected AI tools'
    case 'organization.add_domain':
      return `Added company domain ${m.domain ?? ''}`.trim()
    case 'organization.remove_domain':
      return `Removed company domain ${m.domain ?? ''}`.trim()
    case 'organization.verify_domain':
      return `Verified company domain ${m.domain ?? ''}`.trim()
    case 'organization.auto_join.enable': {
      const list = Array.isArray(m.domains) && m.domains.length ? m.domains.join(', ') : (m.domain ?? 'verified domains')
      return `Enabled domain auto-join for ${list}`
    }
    case 'organization.auto_join.disable': {
      const list = Array.isArray(m.domains) && m.domains.length ? m.domains.join(', ') : (m.domain ?? 'verified domains')
      return `Disabled domain auto-join for ${list}`
    }
    case 'onboarding.step.skip':
      return `Skipped the ${m.step === 'team' ? 'Tell your team' : 'Company SSO'} setup step`
    case 'onboarding.step.unskip':
      return `Brought back the ${m.step === 'team' ? 'Tell your team' : 'Company SSO'} setup step`
    default:
      return e.action.replaceAll('_', ' ').replaceAll('.', ' · ')
  }
}

/** Activity: the usage log — every call through CheckRail, with what CheckRail decided. Metadata only. */
export default function ActivityPage() {
  const { allowed } = useRbacGuard('admin')
  const { me } = useSession()
  const licensed = me?.entitlements?.checkrailAgent ?? true
  // A connector's Usage tab and Home link here with ?mcpServerId= or ?client=.
  const params = useSearchParams()
  const [range, setRange] = useState<string>('1d')
  const [tab, setTab] = useState<Tab>('calls')
  const [outcome, setOutcome] = useState<Outcome | ''>('')
  const [member, setMember] = useState('')
  const [client, setClient] = useState(params.get('client') ?? '')
  const [server, setServer] = useState(params.get('mcpServerId') ?? '')
  useEffect(() => setClient(params.get('client') ?? ''), [params])
  useEffect(() => setServer(params.get('mcpServerId') ?? ''), [params])
  const [views, setViews] = useState<Views | null>(null)
  const [rows, setRows] = useState<Row[] | null>(null)
  const [audit, setAudit] = useState<AuditEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!allowed) return
    apiFetch<Views>(`/v1/analytics/activity/views?preset=${range}`)
      .then(setViews)
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [allowed, range])

  useEffect(() => {
    if (!allowed) return
    const ac = new AbortController()
    const q = new URLSearchParams({ preset: range, limit: '100' })
    if (outcome) q.set('outcome', outcome)
    if (member) q.set('memberId', member)
    if (client) q.set('client', client)
    if (server) q.set('mcpServerId', server)
    apiFetch<{ rows: Row[] }>(`/v1/analytics/activity?${q}`, { signal: ac.signal })
      .then((r) => setRows(r.rows))
      .catch((e) => {
        if (!ac.signal.aborted) setError(e instanceof Error ? e.message : 'Failed to load')
      })
    return () => ac.abort()
  }, [allowed, range, outcome, member, client, server])

  useEffect(() => {
    if (!allowed || tab !== 'audit') return
    apiFetch<{ entries: AuditEntry[] }>(`/v1/analytics/audit?preset=${range === '1d' ? '7d' : range}`)
      .then((r) => setAudit(r.entries))
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [allowed, tab, range])

  if (!allowed) return null
  const t = views?.tiles
  const clients = [...(views?.aiTools ?? []), ...(client && !views?.aiTools.some((a) => a.client === client) ? [{ client, name: client }] : [])]
  const servers = [...new Set([...(views?.byTool.map((x) => x.mcpServerId) ?? []), ...(server ? [server] : [])])]
  const exportQuery = new URLSearchParams({ type: 'activity', preset: range, ...(server ? { mcpServerId: server } : {}) })

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex max-w-[680px] flex-col gap-1">
          <h1 className="m-0 text-[28px] leading-9 font-semibold">Activity</h1>
          <p className="m-0 text-muted-foreground">
            Every call through CheckRail: who asked, from which AI tool, which tool ran, and what CheckRail decided.
          </p>
        </div>
        <div className="flex gap-2">
          <label className="sr-only" htmlFor="range">
            Time range
          </label>
          <select id="range" className="select w-auto" value={range} onChange={(e) => setRange(e.target.value)}>
            {RANGES.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
          <a className="btn" href={`${getApiUrl()}/v1/analytics/usage/export.csv?${exportQuery}`}>
            Export CSV
          </a>
        </div>
      </div>
      {error ? <p className="m-0 text-denied">{error}</p> : null}

      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(170px,100%),1fr))]">
        {[
          ['Calls', t ? n(t.calls) : '—', ''],
          ['Denied by policy', t ? n(t.denied) : '—', 'text-denied'],
          ['Account not linked', t ? n(t.notLinked) : '—', 'text-credential'],
          ['AI tool not approved', t ? n(t.notApproved) : '—', ''],
        ].map(([label, value, cls]) => (
          <div key={label} className="card px-4 py-3.5">
            <div className="text-[13px] text-muted-foreground">{label}</div>
            <div className={`text-[22px] font-semibold ${cls}`}>{value}</div>
          </div>
        ))}
        <div className="card px-4 py-3.5">
          <div className="text-[13px] text-muted-foreground">Active members</div>
          <div className="text-[22px] font-semibold">
            {t ? n(t.activeMembers) : '—'} {t ? <span className="text-sm font-normal text-muted-foreground">of {n(t.members)}</span> : null}
          </div>
        </div>
      </div>

      {!licensed ? (
        <Link href="/checkrail-agent" className="flex flex-wrap items-center gap-3.5 rounded-xl border border-dashed border-input px-[18px] py-3.5 text-foreground no-underline">
          <Lock className="size-4 text-muted-foreground" aria-hidden />
          <span className="flex-[1_1_360px]">
            <b>Laptop calls aren’t in this log.</b>{' '}
            <span className="text-muted-foreground">
              Cursor and Claude Code can call MCP servers directly from a laptop, around CheckRail. CheckRail Agent finds them and routes them
              through here.
            </span>
          </span>
          <span className="whitespace-nowrap text-allowed">See what’s installed →</span>
        </Link>
      ) : null}

      <div className="tabs" role="tablist" aria-label="Activity views">
        {(
          [
            ['calls', 'Calls'],
            ['tools', 'By tool'],
            ['members', 'By member'],
            ['unused', 'Unused'],
            ['audit', 'Audit log'],
          ] as [Tab, string][]
        ).map(([k, label]) => (
          <button key={k} type="button" role="tab" className={tab === k ? 'tab tab-on' : 'tab'} aria-selected={tab === k} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'calls' ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-2" role="group" aria-label="Outcome">
              {OUTCOME_CHIPS.map(([o, label]) => (
                <button key={o || 'all'} type="button" className={outcome === o ? 'chip chip-on' : 'chip'} aria-pressed={outcome === o} onClick={() => setOutcome(o)}>
                  {label}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
                <label htmlFor="activity-member">Member</label>
                <SearchableSelect
                  id="activity-member"
                  size="sm"
                  value={member}
                  onValueChange={setMember}
                  emptyOptionLabel="Anyone"
                  searchPlaceholder="Search members…"
                  options={(views?.byMember ?? []).map((m) => ({
                    value: m.memberId,
                    label: m.name ?? m.email ?? m.memberId,
                    hint: m.name && m.email ? m.email : undefined,
                  }))}
                />
              </div>
              <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
                <label htmlFor="activity-client">AI tool</label>
                <SearchableSelect
                  id="activity-client"
                  size="sm"
                  value={client}
                  onValueChange={setClient}
                  emptyOptionLabel="Any"
                  searchPlaceholder="Search AI tools…"
                  options={clients.map((c) => ({ value: c.client, label: c.name }))}
                />
              </div>
              <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
                <label htmlFor="activity-server">Connector</label>
                <SearchableSelect
                  id="activity-server"
                  size="sm"
                  value={server}
                  onValueChange={setServer}
                  emptyOptionLabel="Any"
                  searchPlaceholder="Search connectors…"
                  options={servers.map((s) => ({ value: s, label: s }))}
                />
              </div>
            </div>
          </div>
          <div className="card overflow-x-auto">
            <table className="tbl tbl-tight min-w-[860px]">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Member</th>
                  <th>AI tool</th>
                  <th>Connector · tool</th>
                  <th>Outcome</th>
                  <th className="text-right">Took</th>
                </tr>
              </thead>
              <tbody>
                {rows?.map((r, i) => (
                  <tr key={`${r.at}-${i}`}>
                    <td className="mono text-xs text-muted-foreground">{stamp(r.at, range !== '1d')}</td>
                    <td>
                      <b className="font-medium">{r.member.name ?? r.member.email ?? '—'}</b>
                      {r.member.team ? <span className="text-muted-foreground"> · {r.member.team}</span> : null}
                    </td>
                    <td>{r.aiTool ?? '—'}</td>
                    <td className="mono text-[13px]">{r.mcpServerId ? `${r.mcpServerId} · ${r.toolName}` : '—'}</td>
                    <td>
                      <span className={OUTCOMES[r.outcome].className}>{OUTCOMES[r.outcome].label}</span>
                    </td>
                    <td className="mono text-right text-xs text-muted-foreground">{r.durationMs === null ? '—' : `${r.durationMs} ms`}</td>
                  </tr>
                ))}
                {rows && rows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="text-center text-muted-foreground">
                      No calls match.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </>
      ) : null}

      {tab === 'tools' ? (
        <div className="card overflow-x-auto">
          <table className="tbl min-w-[640px]">
            <thead>
              <tr>
                <th>Tool</th>
                <th>Calls</th>
                <th>Denied</th>
                <th>Members</th>
              </tr>
            </thead>
            <tbody>
              {views?.byTool.map((x) => (
                <tr key={`${x.mcpServerId}/${x.toolName}`}>
                  <td className="mono text-[13px]">
                    {x.mcpServerId} · {x.toolName}
                  </td>
                  <td>{n(x.calls)}</td>
                  <td className={x.denied ? 'text-denied' : 'text-muted-foreground'}>{n(x.denied)}</td>
                  <td>{n(x.members)}</td>
                </tr>
              ))}
              {views && views.byTool.length === 0 ? (
                <tr>
                  <td colSpan={4} className="text-center text-muted-foreground">
                    No calls in this range.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}

      {tab === 'members' ? (
        <div className="card overflow-x-auto">
          <table className="tbl min-w-[640px]">
            <thead>
              <tr>
                <th>Member</th>
                <th>Calls</th>
                <th>AI tools</th>
                <th>Denied</th>
                <th>Not linked</th>
              </tr>
            </thead>
            <tbody>
              {views?.byMember.map((m) => (
                <tr key={m.memberId}>
                  <td>
                    <b className="font-medium">{m.name ?? m.email}</b>
                    {m.team ? <span className="text-muted-foreground"> · {m.team}</span> : null}
                  </td>
                  <td>{n(m.calls)}</td>
                  <td>{m.aiTools.join(', ') || '—'}</td>
                  <td className={m.denied ? 'text-denied' : 'text-muted-foreground'}>{n(m.denied)}</td>
                  <td className={m.notLinked ? 'text-credential' : 'text-muted-foreground'}>{n(m.notLinked)}</td>
                </tr>
              ))}
              {views && views.byMember.length === 0 ? (
                <tr>
                  <td colSpan={5} className="text-center text-muted-foreground">
                    No calls in this range.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}

      {tab === 'unused' ? (
        <div className="card flex flex-col gap-2 p-5">
          <b>Enabled but unused in this range</b>
          <span className="text-muted-foreground">Candidates to remove from a Team — fewer connectors, fewer tools for an AI tool to misuse.</span>
          {views?.unused.length === 0 ? <span className="py-2.5 text-muted-foreground">Every enabled connector was used.</span> : null}
          {views?.unused.map((u) => (
            <div key={`${u.slug}/${u.target}`} className="ds-list-item justify-between">
              <Link href={`/connectors/${u.slug}?tab=access`} className="text-foreground no-underline hover:text-allowed">
                {u.name} · {u.target}
              </Link>
              <span className="text-muted-foreground">
                0 calls · {u.members} member{u.members === 1 ? '' : 's'}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {tab === 'audit' ? (
        <div className="card overflow-x-auto">
          <table className="tbl min-w-[640px]">
            <thead>
              <tr>
                <th>When</th>
                <th>Who</th>
                <th>What</th>
              </tr>
            </thead>
            <tbody>
              {audit?.map((e, i) => (
                <tr key={`${e.at}-${i}`}>
                  <td className="mono text-xs whitespace-nowrap text-muted-foreground">{stamp(e.at, true)}</td>
                  <td>{e.actor}</td>
                  <td>{describe(e)}</td>
                </tr>
              ))}
              {audit && audit.length === 0 ? (
                <tr>
                  <td colSpan={3} className="text-center text-muted-foreground">
                    No changes in this range.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}

      <span className="text-[13px] text-muted-foreground">
        Metadata only: who, which AI tool, which tool, the outcome and how long it took. Prompts, arguments and responses are never recorded.
      </span>
    </>
  )
}
