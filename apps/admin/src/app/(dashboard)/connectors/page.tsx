'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Plug, Plus } from 'lucide-react'
import { ConnectorStatusBadge } from '@/components/connectors/status'
import { SIGN_IN, entryOf, hostOf, type CatalogConnector, type Connector, type DeviceOnlyServer, type TeamRef } from '@/components/connectors/types'
import { VendorLogo } from '@/components/connectors/vendor-logo'
import { apiFetch } from '@/lib/api'
import { useSession } from '@/lib/session'

type Filter = 'all' | 'enabled' | 'setup' | 'review' | 'laptop' | 'changes'
const FILTERS: [Filter, string][] = [
  ['all', 'All'],
  ['enabled', 'Enabled'],
  ['setup', 'Needs setup'],
  ['review', 'In review'],
  ['laptop', 'Laptop only'],
  ['changes', 'Tool changes'],
]
const PAGE = 25

interface Row {
  key: string
  filter: Exclude<Filter, 'all' | 'changes'> | 'disabled'
  href: string
  name: string
  icon?: string | null
  url: string
  status: React.ReactNode
  policy: string
  who: string
  linked: React.ReactNode
  calls: number | null
  toolChanges: number
  changesHref: string
}

/** Connectors: every connector with its lifecycle, rules, who can use it and how much it is used. */
export default function ConnectorsPage() {
  const { hasRole, me, loading } = useSession()
  const router = useRouter()
  const [data, setData] = useState<{ members: number; connectors: Connector[]; deviceOnly: DeviceOnlyServer[] } | null>(null)
  const [teams, setTeams] = useState<TeamRef[]>([])
  const [catalog, setCatalog] = useState<CatalogConnector[]>([])
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [q, setQ] = useState('')
  const [page, setPage] = useState(0)
  const allowed = hasRole('editor') || hasRole('security')
  const licensed = me?.entitlements?.checkrailAgent ?? true

  useEffect(() => {
    if (loading) return
    if (!allowed) {
      router.replace('/')
      return
    }
    Promise.all([
      apiFetch<{ members: number; connectors: Connector[]; deviceOnly: DeviceOnlyServer[] }>('/v1/connectors'),
      hasRole('security')
        ? apiFetch<{ teams: TeamRef[] }>('/v1/tool-policy/subjects').catch(() => ({ teams: [] }))
        : Promise.resolve({ teams: [] as TeamRef[] }),
      apiFetch<{ connectors: CatalogConnector[] }>('/v1/marketplace').catch(() => ({ connectors: [] })),
    ])
      .then(([connectors, t, m]) => {
        setData(connectors)
        setTeams(t.teams)
        setCatalog(m.connectors)
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [allowed, hasRole, loading, router])

  const teamName = new Map(teams.map((t) => [t.id, t.name]))
  const who = (c: Connector) =>
    !c.access || (!c.access.allMembers && c.access.teamIds.length === 0)
      ? '—'
      : c.access.allMembers
        ? 'All members'
        : teamName.size
          ? c.access.teamIds.map((id) => teamName.get(id) ?? 'a Team').join(', ')
          : `${c.access.teamIds.length} Team${c.access.teamIds.length === 1 ? '' : 's'}`

  const members = data?.members ?? 0
  const rows: Row[] = data
    ? [
        ...data.connectors.map((c): Row => {
          const live = c.status === 'enabled' || c.status === 'disabled'
          const linked = c.linkedAccounts ?? 0
          return {
            key: c.id,
            filter:
              c.status === 'enabled'
                ? 'enabled'
                : c.status === 'in_review'
                  ? 'review'
                  : c.status === 'disabled'
                    ? 'disabled'
                    : 'setup',
            href: `/connectors/${c.slug}`,
            name: c.name,
            icon: c.icon,
            url: hostOf(c.url),
            status: <ConnectorStatusBadge status={c.status} />,
            policy: live || c.status === 'in_review' ? (c.policy ?? '—') : '—',
            who: who(c),
            linked:
              c.auth.type === 'oauth' && live ? (
                <div className="flex items-center gap-2.5">
                  <div className="bar" aria-hidden>
                    <div style={{ width: `${members ? Math.min(100, (linked / members) * 100) : 0}%` }} />
                  </div>
                  <span className="mono text-xs text-muted-foreground">
                    {linked} of {members}
                  </span>
                </div>
              ) : (
                <span className="text-muted-foreground">
                  {c.auth.type === 'oauth'
                    ? '—'
                    : c.auth.type === 'static_headers'
                      ? 'Shared headers'
                      : c.auth.type === 'client_credentials'
                        ? 'Shared OAuth client'
                        : 'No sign-in'}
                </span>
              ),
            calls: live ? (c.calls7d ?? 0) : null,
            toolChanges: c.toolChanges ?? 0,
            changesHref: `/connectors/${c.slug}?tab=changes`,
          }
        }),
        ...data.deviceOnly.map(
          (d): Row => ({
            key: `laptop:${d.slug}`,
            filter: 'laptop',
            href: licensed ? '/devices' : '/checkrail-agent',
            name: d.name,
            url: `${d.transport} · in ${d.bundles.join(', ')}`,
            status: <span className="badge">Laptop only</span>,
            policy: d.policy,
            who: 'Bundle assignments',
            linked: licensed ? (
              <span className="text-[13px] text-muted-foreground">
                Via CheckRail Agent · {d.devices} device{d.devices === 1 ? '' : 's'}
              </span>
            ) : (
              <Link href="/checkrail-agent" className="text-[13px]">
                Runs on laptops — needs CheckRail Agent
              </Link>
            ),
            calls: licensed ? d.calls7d : null,
            toolChanges: d.toolChanges,
            changesHref: `/connectors/${encodeURIComponent(d.slug)}?tab=changes`,
          }),
        ),
      ]
    : []
  const inFilter = (f: Filter) => (r: Row) => f === 'all' || (f === 'changes' ? r.toolChanges > 0 : r.filter === f)
  const count = (f: Filter) => rows.filter(inFilter(f)).length
  const needle = q.trim().toLowerCase()
  const shown = rows
    .filter(inFilter(filter))
    .filter((r) => !needle || `${r.name} ${r.url}`.toLowerCase().includes(needle))
    .sort((a, b) => (b.calls ?? -1) - (a.calls ?? -1) || a.name.localeCompare(b.name))
  const pages = Math.max(1, Math.ceil(shown.length / PAGE))
  const current = Math.min(page, pages - 1)
  const added = new Set(data?.connectors.map((c) => entryOf(c, catalog)?.slug) ?? [])
  // A taste of the Marketplace: one-click entries first, the rest one link away.
  const notAdded = catalog.filter((t) => !t.unavailable && !added.has(t.slug))
  const directory = [...notAdded.filter((t) => t.signIn === 'dcr'), ...notAdded.filter((t) => t.signIn !== 'dcr')].slice(0, 7)

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex max-w-[640px] flex-col gap-1">
          <h1 className="m-0 text-[28px] leading-9 font-semibold">Connectors</h1>
          <p className="m-0 text-muted-foreground">
            The services your AI tools reach through CheckRail. Each member signs in with their own account; you decide who can
            use each one and what it may do.
          </p>
        </div>
        <Link className="btn btn-primary" href="/connectors/new">
          <Plus className="size-4" aria-hidden />
          Add connector
        </Link>
      </div>

      {error ? <p className="text-denied">{error}</p> : null}
      {!data && !error ? <div className="card h-40 animate-pulse" aria-label="Loading connectors" /> : null}

      {data && rows.length === 0 ? (
        <div className="card card-dashed flex flex-col items-center gap-3 p-10 text-center">
          <span className="logo logo-lg">
            <Plug className="size-[22px]" aria-hidden />
          </span>
          <h2 className="m-0 text-xl font-semibold">No connectors yet</h2>
          <p className="m-0 max-w-[520px] text-muted-foreground">
            Most teams start with GitHub or Jira. Setup takes about ten minutes: register an OAuth app, test it with your own
            account, choose what it may do.
          </p>
          <Link className="btn btn-primary" href="/connectors/new">
            Add your first connector
          </Link>
        </div>
      ) : null}

      {data && rows.length > 0 ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by status">
              {FILTERS.filter(([f]) => f !== 'changes' || filter === f || count(f) > 0).map(([f, label]) => (
                <button
                  key={f}
                  type="button"
                  className={filter === f ? 'chip chip-on' : 'chip'}
                  aria-pressed={filter === f}
                  onClick={() => {
                    setFilter(f)
                    setPage(0)
                  }}
                >
                  {label} <span className="mono text-xs">{count(f)}</span>
                </button>
              ))}
            </div>
            <div className="w-[280px] max-w-full">
              <label htmlFor="connector-search" className="sr-only">
                Search connectors
              </label>
              <input
                id="connector-search"
                className="input"
                type="search"
                placeholder="Search connectors"
                value={q}
                onChange={(e) => {
                  setQ(e.target.value)
                  setPage(0)
                }}
              />
            </div>
          </div>

          <div className="card overflow-x-auto">
            <table className="tbl tbl-roomy min-w-[900px]">
              <thead>
                <tr>
                  <th>Connector</th>
                  <th>Status</th>
                  <th>What it may do</th>
                  <th>Who can use it</th>
                  <th>Linked accounts</th>
                  <th className="text-right">Calls · 7d</th>
                </tr>
              </thead>
              <tbody>
                {shown.slice(current * PAGE, (current + 1) * PAGE).map((r) => (
                  <tr key={r.key}>
                    <td>
                      <div className="flex items-center gap-3">
                        <VendorLogo name={r.name} icon={r.icon} className="logo" />
                        <div className="flex min-w-0 flex-col">
                          <Link className="name-link" href={r.href}>
                            {r.name}
                          </Link>
                          <span className="mono truncate text-xs text-muted-foreground">{r.url}</span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <span className="flex flex-wrap items-center gap-1.5">
                        {r.status}
                        {r.toolChanges ? (
                          <Link className="badge b-key no-underline" href={r.changesHref}>
                            {r.toolChanges} to review
                          </Link>
                        ) : null}
                      </span>
                    </td>
                    <td className="text-muted-foreground">{r.policy}</td>
                    <td className="text-muted-foreground">{r.who}</td>
                    <td>{r.linked}</td>
                    <td className="mono text-right text-[13px] text-muted-foreground">{r.calls === null ? '—' : r.calls.toLocaleString()}</td>
                  </tr>
                ))}
                {shown.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="text-center text-muted-foreground">
                      No connectors match.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
          {pages > 1 ? (
            <div className="flex flex-wrap items-center justify-between gap-3 text-muted-foreground">
              <span>
                Showing {Math.min(PAGE, shown.length - current * PAGE)} of {shown.length} connectors, sorted by calls
              </span>
              <div className="flex gap-2">
                <button className="btn btn-sm" type="button" disabled={current === 0} onClick={() => setPage(current - 1)}>
                  Previous
                </button>
                <button className="btn btn-sm" type="button" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>
                  Next
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      {data && directory.length ? (
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <h2 className="m-0 text-base font-semibold">Add from the Marketplace</h2>
            <span className="text-[13px] text-muted-foreground">
              Pre-filled URL, sign-in type and lock-down steps. You still review every one.
            </span>
          </div>
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr))]">
            {directory.map((t) => (
              <Link key={t.slug} className="tile" href={`/connectors/new?template=${encodeURIComponent(t.slug)}&from=marketplace`}>
                <VendorLogo name={t.name} icon={t.icon} className="logo" />
                <span className="flex flex-col">
                  <b>{t.name}</b>
                  <span className="text-xs text-muted-foreground">{SIGN_IN[t.signIn].label}</span>
                </span>
              </Link>
            ))}
            <Link className="tile" href="/marketplace">
              <span className="logo">{notAdded.length}</span>
              <span className="flex flex-col">
                <b>Browse the Marketplace</b>
                <span className="text-xs text-muted-foreground">Every curated connector</span>
              </span>
            </Link>
            <Link className="tile" href="/connectors/new?template=custom">
              <span className="logo">+</span>
              <span className="flex flex-col">
                <b>Custom MCP URL</b>
                <span className="text-xs text-muted-foreground">Any remote MCP server</span>
              </span>
            </Link>
          </div>
        </section>
      ) : null}
    </>
  )
}
