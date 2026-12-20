'use client'

import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { ago } from '@/components/ai-tool-requests'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

/**
 * Read-only tabs for a Platform Operator to see how a tenant is doing (trial follow-up, support).
 * One fetch per tab, made when the tab opens. Counts and names only: the API sends no payloads or secrets.
 */

function useOrgData<T>(orgId: string, path: string) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setData(null)
    setError(null)
    apiFetch<T>(`/v1/operator/organizations/${orgId}/${path}`)
      .then((d) => live && setData(d))
      .catch((e) => live && setError(e instanceof Error ? e.message : 'Failed to load'))
    return () => {
      live = false
    }
  }, [orgId, path])
  return { data, error }
}

/** Renders the loaded tab, or its loading / error state. */
function Loaded<T>({ state, children }: { state: { data: T | null; error: string | null }; children: (d: T) => React.ReactNode }) {
  if (state.error) return <p className="text-sm text-destructive">{state.error}</p>
  if (!state.data) return <Skeleton className="h-40 w-full" />
  return <>{children(state.data)}</>
}

const when = (iso: string | null | undefined, never = 'never') => (iso ? ago(iso) : never)
const pct = (rate: number) => `${Math.round(rate * 1000) / 10}%`

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="rounded-lg border p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-2xl font-semibold tabular-nums">{value}</div>
      {hint ? <div className="text-xs text-muted-foreground">{hint}</div> : null}
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">{children}</CardContent>
    </Card>
  )
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>
}

function Head({ cols }: { cols: string[] }) {
  return (
    <TableHeader>
      <TableRow>
        {cols.map((c) => (
          <TableHead key={c}>{c}</TableHead>
        ))}
      </TableRow>
    </TableHeader>
  )
}

const statusVariant = (s: string) =>
  s === 'enabled' || s === 'allowed' || s === 'allow' ? 'secondary' : s === 'blocked' || s === 'deny' || s === 'disabled' ? 'destructive' : 'outline'

/** Daily call counts as bars; the tallest day is full height. Plain divs: no chart library for one strip. */
function DailyBars({ days }: { days: { date: string; count: number }[] }) {
  if (days.length === 0) return <Empty>No MCP calls in this window.</Empty>
  const max = Math.max(...days.map((d) => d.count), 1)
  return (
    <div className="flex h-24 items-end gap-1" role="img" aria-label={`MCP calls per day, ${days.length} days`}>
      {days.map((d) => (
        <div
          key={d.date}
          title={`${d.date}: ${d.count} call${d.count === 1 ? '' : 's'}`}
          className="min-w-1 flex-1 rounded-sm bg-primary/70"
          style={{ height: `${Math.max(4, (d.count / max) * 100)}%` }}
        />
      ))}
    </div>
  )
}

// ---------------------------------------------------------------- Overview

interface Overview {
  attention: { severity: 'warn' | 'info'; text: string; tab: string }[]
  activation: { key: string; label: string; done: boolean }[]
  stats: {
    members: { active: number; deactivated: number; admins: number; pendingInvites: number; seatLimit: number }
    lastSignInAt: string | null
    teams: number
    devices: { active: number; seenLast7d: number; stale: number }
    connectors: { enabled: number; needingSetup: number; linkedAccounts: number }
    aiTools: { connected: number; allowlistEnabled: boolean; openRequests: number; membersConnected: number }
    catalog: { bundles: number; assignments: number; pendingReviews: number }
    policies: { allow: number; deny: number; unackedCatalogChanges: number }
    usage: {
      calls7d: number
      calls30d: number
      activeMembers7d: number
      errorRate30d: number
      denied30d: number
      notLinked30d: number
      lastCallAt: string | null
      dailyTrend: { date: string; count: number }[]
    }
  }
}

export function OverviewTab({ orgId, openTab }: { orgId: string; openTab: (tab: string) => void }) {
  const state = useOrgData<Overview>(orgId, 'overview')
  return (
    <Loaded state={state}>
      {({ attention, activation, stats: s }) => (
        <div className="space-y-4">
          <Section title="Needs attention">
            {attention.length === 0 ? <Empty>Nothing stands out.</Empty> : null}
            {attention.map((a) => (
              <div key={a.text} className="flex flex-wrap items-center gap-2 text-sm">
                <Badge variant={a.severity === 'warn' ? 'destructive' : 'outline'}>{a.severity === 'warn' ? 'Check' : 'Note'}</Badge>
                <span>{a.text}</span>
                {a.tab !== 'overview' ? (
                  <Button size="sm" variant="link" onClick={() => openTab(a.tab)}>
                    View
                  </Button>
                ) : null}
              </div>
            ))}
          </Section>

          <Section title="Setup progress">
            <ul className="flex flex-wrap gap-2 text-sm">
              {activation.map((step) => (
                <li key={step.key}>
                  <Badge variant={step.done ? 'secondary' : 'outline'}>
                    {step.done ? '✓' : '○'} {step.label}
                  </Badge>
                </li>
              ))}
            </ul>
          </Section>

          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Stat label="Members" value={`${s.members.active}/${s.members.seatLimit}`} hint={`${s.members.pendingInvites} invited · ${s.members.admins} admin/owner`} />
            <Stat label="Last sign-in" value={when(s.lastSignInAt)} />
            <Stat label="MCP calls, 7 days" value={s.usage.calls7d} hint={`${s.usage.calls30d} in 30 days`} />
            <Stat label="Active members, 7 days" value={s.usage.activeMembers7d} hint={`of ${s.members.active}`} />
            <Stat label="Error rate, 30 days" value={pct(s.usage.errorRate30d)} hint={`${s.usage.denied30d} denied by policy · ${s.usage.notLinked30d} not linked`} />
            <Stat label="Last MCP call" value={when(s.usage.lastCallAt)} />
            <Stat label="Devices" value={s.devices.active} hint={`${s.devices.seenLast7d} seen in 7 days · ${s.devices.stale} silent`} />
            <Stat label="Teams" value={s.teams} />
            <Stat label="Connectors enabled" value={s.connectors.enabled} hint={`${s.connectors.needingSetup} unfinished · ${s.connectors.linkedAccounts} linked accounts`} />
            <Stat label="AI tools connected" value={s.aiTools.connected} hint={`${s.aiTools.membersConnected} members · allowlist ${s.aiTools.allowlistEnabled ? 'on' : 'off'}`} />
            <Stat label="Bundles" value={s.catalog.bundles} hint={`${s.catalog.assignments} assignment${s.catalog.assignments === 1 ? '' : 's'} · ${s.catalog.pendingReviews} in review`} />
            <Stat label="Tool policy rules" value={s.policies.allow + s.policies.deny} hint={`${s.policies.deny} deny · ${s.policies.allow} allow`} />
          </div>

          <Section title="MCP calls per day, last 30 days">
            <DailyBars days={s.usage.dailyTrend} />
          </Section>
        </div>
      )}
    </Loaded>
  )
}

// ---------------------------------------------------------------- Members activity (shown in the Users tab)

export interface MemberActivity {
  lastSignInAt: string | null
  calls30d: number
  lastCallAt: string | null
  devices: number
}

export async function loadMemberActivity(orgId: string): Promise<Record<string, MemberActivity>> {
  const { members } = await apiFetch<{ members: (MemberActivity & { memberId: string })[] }>(`/v1/operator/organizations/${orgId}/members-activity`)
  return Object.fromEntries(members.map((m) => [m.memberId, m]))
}

export function memberActivityText(a: MemberActivity | undefined) {
  if (!a) return null
  const calls = a.calls30d === 0 ? 'no MCP calls' : `${a.calls30d} calls, last ${when(a.lastCallAt)}`
  return `signed in ${when(a.lastSignInAt)} · ${calls} (30d) · ${a.devices} device${a.devices === 1 ? '' : 's'}`
}

// ---------------------------------------------------------------- Teams

export function TeamsTab({ orgId }: { orgId: string }) {
  const state = useOrgData<{ teams: { id: string; name: string; members: number; connectors: number; assignments: number; policyRules: number; calls30d: number }[] }>(orgId, 'teams')
  return (
    <Loaded state={state}>
      {({ teams }) =>
        teams.length === 0 ? (
          <Empty>No teams yet: every connector and bundle goes to all members or none.</Empty>
        ) : (
          <Table>
            <Head cols={['Team', 'Members', 'Connectors', 'Bundle assignments', 'Policy rules', 'MCP calls (30d)']} />
            <TableBody>
              {teams.map((t) => (
                <TableRow key={t.id}>
                  <TableCell>{t.name}</TableCell>
                  <TableCell>{t.members}</TableCell>
                  <TableCell>{t.connectors}</TableCell>
                  <TableCell>{t.assignments}</TableCell>
                  <TableCell>{t.policyRules}</TableCell>
                  <TableCell>{t.calls30d}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )
      }
    </Loaded>
  )
}

// ---------------------------------------------------------------- Devices

export function DevicesTab({ orgId }: { orgId: string }) {
  const state = useOrgData<{
    staleAfterDays: number
    devices: { id: string; hostname: string; os: string; agentVersion: string; memberEmail: string | null; lastSeenAt: string | null; enrolledAt: string; consentedAt: string | null; revokedAt: string | null }[]
  }>(orgId, 'devices')
  return (
    <Loaded state={state}>
      {({ devices, staleAfterDays }) =>
        devices.length === 0 ? (
          <Empty>No Device has enrolled. Without the CheckRail Agent installed, hosted AI tools still work through the Org endpoint.</Empty>
        ) : (
          <Table>
            <Head cols={['Hostname', 'Member', 'OS', 'Agent', 'Last seen', 'Enrolled', 'State']} />
            <TableBody>
              {devices.map((d) => {
                const stale = !d.revokedAt && Date.now() - new Date(d.lastSeenAt ?? d.enrolledAt).getTime() > staleAfterDays * 86_400_000
                return (
                  <TableRow key={d.id}>
                    <TableCell className="font-mono">{d.hostname}</TableCell>
                    <TableCell>{d.memberEmail ?? '—'}</TableCell>
                    <TableCell>{d.os}</TableCell>
                    <TableCell>{d.agentVersion}</TableCell>
                    <TableCell>{when(d.lastSeenAt)}</TableCell>
                    <TableCell>{when(d.enrolledAt)}</TableCell>
                    <TableCell>
                      {d.revokedAt ? <Badge variant="outline">revoked</Badge> : stale ? <Badge variant="destructive">silent {staleAfterDays}d+</Badge> : <Badge variant="secondary">active</Badge>}
                      {!d.consentedAt && !d.revokedAt ? <Badge variant="outline">no consent</Badge> : null}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        )
      }
    </Loaded>
  )
}

// ---------------------------------------------------------------- Connectors

export function ConnectorsTab({ orgId }: { orgId: string }) {
  const state = useOrgData<{
    connectors: { id: string; slug: string; name: string; host: string | null; status: string; transport: string; authType: string; access: string; linkedAccounts: number; tools: number; unackedChanges: number; calls30d: number; errors30d: number; lastCallAt: string | null }[]
  }>(orgId, 'connectors')
  return (
    <Loaded state={state}>
      {({ connectors }) =>
        connectors.length === 0 ? (
          <Empty>No connectors yet.</Empty>
        ) : (
          <Table>
            <Head cols={['Connector', 'Status', 'Auth', 'Access', 'Linked accounts', 'Tools', 'Calls (30d)', 'Errors', 'Last call']} />
            <TableBody>
              {connectors.map((c) => (
                <TableRow key={c.id}>
                  <TableCell>
                    <div>{c.name}</div>
                    <div className="font-mono text-xs text-muted-foreground">{c.host ?? c.slug}</div>
                  </TableCell>
                  <TableCell>
                    <Badge variant={statusVariant(c.status)}>{c.status.replace('_', ' ')}</Badge>
                  </TableCell>
                  <TableCell>{c.authType.replace('_', ' ')}</TableCell>
                  <TableCell>{c.access}</TableCell>
                  <TableCell>{c.authType === 'oauth' ? c.linkedAccounts : '—'}</TableCell>
                  <TableCell>
                    {c.tools}
                    {c.unackedChanges ? <Badge variant="outline">{c.unackedChanges} changed</Badge> : null}
                  </TableCell>
                  <TableCell>{c.calls30d}</TableCell>
                  <TableCell>{c.calls30d ? `${c.errors30d} (${pct(c.errors30d / c.calls30d)})` : '—'}</TableCell>
                  <TableCell>{when(c.lastCallAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )
      }
    </Loaded>
  )
}

// ---------------------------------------------------------------- AI tools

export function AiToolsTab({ orgId }: { orgId: string }) {
  const state = useOrgData<{
    allowlistEnabled: boolean
    tools: { client: string; name: string | null; verified: boolean; members: number; calls30d: number; errorRate: number }[]
    allowlist: { id: string; kind: string; value: string; label: string | null; status: string; teams: number }[]
    openRequests: { id: string; tool: string; memberEmail: string | null; requestedAt: string }[]
  }>(orgId, 'ai-tools')
  return (
    <Loaded state={state}>
      {(d) => (
        <div className="space-y-4">
          <Section title="AI tools in use">
            {d.tools.length === 0 ? (
              <Empty>No AI tool has connected or made a call yet.</Empty>
            ) : (
              <Table>
                <Head cols={['AI tool', 'Members connected', 'Calls (30d)', 'Error rate']} />
                <TableBody>
                  {d.tools.map((t) => (
                    <TableRow key={t.client}>
                      <TableCell>
                        {t.name ?? t.client}
                        {!t.verified ? <span className="ml-2 text-xs text-muted-foreground">unverified Client Target</span> : null}
                      </TableCell>
                      <TableCell>{t.members}</TableCell>
                      <TableCell>{t.calls30d}</TableCell>
                      <TableCell>{t.calls30d ? pct(t.errorRate) : '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Section>

          <Section title={`Waiting on an admin (${d.openRequests.length})`}>
            {d.openRequests.length === 0 ? <Empty>No open access requests.</Empty> : null}
            {d.openRequests.map((r) => (
              <div key={r.id} className="text-sm">
                <span className="font-mono">{r.memberEmail ?? 'a member'}</span> asked for {r.tool}{' '}
                <span className="text-muted-foreground">{when(r.requestedAt)}</span>
              </div>
            ))}
          </Section>

          <Section title={`Allowlist (${d.allowlistEnabled ? 'enforced' : 'off: any AI tool may connect'})`}>
            {d.allowlist.length === 0 ? <Empty>No entries.</Empty> : null}
            {d.allowlist.length ? (
              <Table>
                <Head cols={['Entry', 'Kind', 'Status', 'Scope']} />
                <TableBody>
                  {d.allowlist.map((e) => (
                    <TableRow key={e.id}>
                      <TableCell>
                        <div>{e.label ?? e.value}</div>
                        {e.label ? <div className="max-w-xs truncate font-mono text-xs text-muted-foreground">{e.value}</div> : null}
                      </TableCell>
                      <TableCell>{e.kind.replace('_', ' ')}</TableCell>
                      <TableCell>
                        <Badge variant={statusVariant(e.status)}>{e.status}</Badge>
                      </TableCell>
                      <TableCell>{e.teams ? `${e.teams} team${e.teams === 1 ? '' : 's'}` : 'whole org'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : null}
          </Section>
        </div>
      )}
    </Loaded>
  )
}

// ---------------------------------------------------------------- Policies

export function PoliciesTab({ orgId }: { orgId: string }) {
  const state = useOrgData<{
    rules: { id: string; server: string; selector: string; subject: string; effect: string; reason: string | null }[]
    unacknowledgedChanges: { id: string; server: string; tool: string; change: string; detectedAt: string }[]
  }>(orgId, 'policies')
  return (
    <Loaded state={state}>
      {(d) => (
        <div className="space-y-4">
          <Section title="Tool policy rules">
            {d.rules.length === 0 ? (
              <Empty>No rules: every tool of an enabled connector is allowed.</Empty>
            ) : (
              <Table>
                <Head cols={['Connector', 'Tools', 'Applies to', 'Effect', 'Reason']} />
                <TableBody>
                  {d.rules.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="font-mono">{r.server}</TableCell>
                      <TableCell>{r.selector}</TableCell>
                      <TableCell>{r.subject}</TableCell>
                      <TableCell>
                        <Badge variant={statusVariant(r.effect)}>{r.effect}</Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{r.reason ?? '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Section>

          <Section title="MCP tool changes not yet acknowledged">
            {d.unacknowledgedChanges.length === 0 ? <Empty>None.</Empty> : null}
            {d.unacknowledgedChanges.map((c) => (
              <div key={c.id} className="text-sm">
                <span className="font-mono">
                  {c.server}/{c.tool}
                </span>{' '}
                {c.change.replace('_', ' ')} <span className="text-muted-foreground">{when(c.detectedAt)}</span>
              </div>
            ))}
          </Section>
        </div>
      )}
    </Loaded>
  )
}

// ---------------------------------------------------------------- Activity

export function ActivityTab({ orgId }: { orgId: string }) {
  const state = useOrgData<{
    totals: { calls: number; errorRate: number; denied: number; notLinked: number; notApproved: number; p95LatencyMs: number | null }
    dailyTrend: { date: string; count: number }[]
    topTools: { mcpServerId: string; toolName: string; count: number; errorRate: number }[]
    audit: { id: string; action: string; actorType: string; targetType: string; createdAt: string }[]
  }>(orgId, 'activity')
  return (
    <Loaded state={state}>
      {(d) => (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
            <Stat label="MCP calls" value={d.totals.calls} hint="30 days" />
            <Stat label="Error rate" value={pct(d.totals.errorRate)} />
            <Stat label="Denied by policy" value={d.totals.denied} />
            <Stat label="Not linked" value={d.totals.notLinked} hint="member not signed in to the connector" />
            <Stat label="Refused sign-ins" value={d.totals.notApproved} hint="AI tool not on the allowlist" />
            <Stat label="p95 latency" value={d.totals.p95LatencyMs == null ? '—' : `${Math.round(d.totals.p95LatencyMs)} ms`} />
          </div>

          <Section title="Calls per day">
            <DailyBars days={d.dailyTrend} />
          </Section>

          <Section title="Top tools">
            {d.topTools.length === 0 ? (
              <Empty>No calls yet.</Empty>
            ) : (
              <Table>
                <Head cols={['Connector', 'Tool', 'Calls', 'Error rate']} />
                <TableBody>
                  {d.topTools.map((t) => (
                    <TableRow key={`${t.mcpServerId}/${t.toolName}`}>
                      <TableCell className="font-mono">{t.mcpServerId}</TableCell>
                      <TableCell className="font-mono">{t.toolName}</TableCell>
                      <TableCell>{t.count}</TableCell>
                      <TableCell>{pct(t.errorRate)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Section>

          <Section title="Recent changes (audit log)">
            {d.audit.length === 0 ? <Empty>Nothing recorded.</Empty> : null}
            {d.audit.map((a) => (
              <div key={a.id} className="flex flex-wrap items-center gap-2 text-sm">
                <span className="w-20 text-muted-foreground">{when(a.createdAt)}</span>
                <span className="font-mono">{a.action}</span>
                <Badge variant={a.actorType === 'operator' ? 'secondary' : 'outline'}>{a.actorType}</Badge>
              </div>
            ))}
          </Section>
        </div>
      )}
    </Loaded>
  )
}

// ---------------------------------------------------------------- AI Assist

interface AiUsage {
  aiEnabled: boolean
  typesafeConfigured: boolean
  budget: { enforced: boolean; overrideUsd: number | null; effectiveUsd: number; spentUsd: number; overBudget: boolean }
  thisMonth: { feature: string; status: string; calls: number; inputTokens: number; costUsd: number }[]
  history: { month: string; spentUsd: number }[]
}

const usd = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`
const validBudget = (n: number | null) => n === null || (Number.isFinite(n) && n >= 0)

/** TypeSafe spend per org (ADR-0030). The budget is operator-only: org admins never see it. */
export function AiAssistTab({ orgId }: { orgId: string }) {
  const [reload, setReload] = useState(0)
  const state = useOrgData<AiUsage>(orgId, `ai?r=${reload}`)
  const [budgetInput, setBudgetInput] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function saveBudget(value: number | null) {
    setError(null)
    try {
      await apiFetch(`/v1/operator/organizations/${orgId}/ai-budget`, {
        method: 'PATCH',
        body: JSON.stringify({ aiMonthlyBudgetUsd: value }),
      })
      setBudgetInput(null)
      setReload((r) => r + 1)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed')
    }
  }

  return (
    <Loaded state={state}>
      {(d) => {
        const input = budgetInput ?? (d.budget.overrideUsd != null ? String(d.budget.overrideUsd) : '')
        const parsed = input.trim() === '' ? null : Number(input)
        return (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="AI Assist" value={d.aiEnabled ? 'on' : 'off'} hint={d.typesafeConfigured ? 'TypeSafe configured' : 'TYPESAFE_API_KEY unset'} />
              <Stat label="Spent this month" value={usd(d.budget.spentUsd)} hint="UTC month" />
              <Stat
                label="Budget"
                value={d.budget.enforced ? usd(d.budget.effectiveUsd) : '—'}
                hint={d.budget.enforced ? (d.budget.overrideUsd == null ? 'default' : 'set by operator') : 'self-hosted: not enforced'}
              />
              <Stat
                label="Status"
                value={d.budget.overBudget ? 'paused' : 'ok'}
                hint={d.budget.overBudget ? 'over budget: manual fallbacks until next month' : undefined}
              />
            </div>

            {d.budget.enforced ? (
              <Section title="Monthly budget">
                <form
                  className="flex flex-wrap items-end gap-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (validBudget(parsed)) void saveBudget(parsed)
                  }}
                >
                  <div className="space-y-1">
                    <Label htmlFor="ai-budget">USD per month</Label>
                    <Input
                      id="ai-budget"
                      type="number"
                      min={0}
                      step="0.01"
                      className="w-40"
                      placeholder={`default (${usd(d.budget.effectiveUsd)})`}
                      value={input}
                      onChange={(e) => setBudgetInput(e.target.value)}
                    />
                  </div>
                  <Button type="submit" disabled={!validBudget(parsed)}>
                    Save
                  </Button>
                  {d.budget.overrideUsd != null ? (
                    <Button type="button" variant="outline" onClick={() => void saveBudget(null)}>
                      Use default
                    </Button>
                  ) : null}
                </form>
                <Empty>Caps spend on our TypeSafe key. Past it, the org&apos;s AI features fall back to severity order and keyword search.</Empty>
                {error ? <p className="text-sm text-destructive">{error}</p> : null}
              </Section>
            ) : null}

            <Section title="This month by feature">
              {d.thisMonth.length === 0 ? (
                <Empty>No AI Assist calls this month.</Empty>
              ) : (
                <Table>
                  <Head cols={['Feature', 'Outcome', 'Calls', 'Input tokens', 'Cost']} />
                  <TableBody>
                    {d.thisMonth.map((r) => (
                      <TableRow key={`${r.feature}/${r.status}`}>
                        <TableCell className="font-mono">{r.feature}</TableCell>
                        <TableCell>
                          <Badge variant={r.status === 'ok' ? 'secondary' : 'outline'}>{r.status.replace('_', ' ')}</Badge>
                        </TableCell>
                        <TableCell>{r.calls}</TableCell>
                        <TableCell>{r.inputTokens.toLocaleString()}</TableCell>
                        <TableCell>{usd(r.costUsd)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </Section>

            <Section title="Spend by month">
              <Table>
                <Head cols={['Month', 'Spent']} />
                <TableBody>
                  {d.history.map((h) => (
                    <TableRow key={h.month}>
                      <TableCell>{h.month}</TableCell>
                      <TableCell>{usd(h.spentUsd)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Section>
          </div>
        )
      }}
    </Loaded>
  )
}
