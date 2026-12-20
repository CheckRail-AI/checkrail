'use client'

import { useEffect, useState } from 'react'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { OUTCOMES, OutcomeBadge, type Outcome } from '@/components/usage/outcomes'
import { apiFetch } from '@/lib/api'

interface ActivityRow {
  at: string
  outcome: Outcome
  aiTool: string | null
  mcpServerId: string | null
  connectorName: string | null
  toolName: string | null
  durationMs: number | null
}

interface ActivityPageResponse {
  rows: ActivityRow[]
  total: number
  limit: number
  offset: number
  facets: {
    connectors: { slug: string; name: string }[]
    aiTools: { client: string; name: string }[]
  }
  window: { from: string; to: string; retentionDays: number }
}

const PAGE_SIZE = 20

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

const stamp = (iso: string, withDate: boolean) =>
  new Date(iso).toLocaleString(
    [],
    withDate
      ? { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }
      : { hour: '2-digit', minute: '2-digit', second: '2-digit' },
  )

export default function MemberActivityPage() {
  const [range, setRange] = useState<string>('7d')
  const [searchInput, setSearchInput] = useState('')
  const [q, setQ] = useState('')
  const [outcome, setOutcome] = useState<Outcome | ''>('')
  const [server, setServer] = useState('')
  const [client, setClient] = useState('')
  const [page, setPage] = useState(0)
  const [data, setData] = useState<ActivityPageResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const timer = setTimeout(() => {
      setQ(searchInput.trim())
      setPage(0)
    }, 200)
    return () => clearTimeout(timer)
  }, [searchInput])

  useEffect(() => {
    const ac = new AbortController()
    setLoading(true)
    setError(null)
    const params = new URLSearchParams({
      preset: range,
      limit: String(PAGE_SIZE),
      offset: String(page * PAGE_SIZE),
    })
    if (q) params.set('q', q)
    if (outcome) params.set('outcome', outcome)
    if (server) params.set('mcpServerId', server)
    if (client) params.set('client', client)

    apiFetch<ActivityPageResponse>(`/v1/me/activity?${params}`, { signal: ac.signal })
      .then((res) => {
        setData(res)
        setLoading(false)
      })
      .catch((e) => {
        if (!ac.signal.aborted) {
          setError(e instanceof Error ? e.message : 'Failed to load activity')
          setLoading(false)
        }
      })
    return () => ac.abort()
  }, [range, q, outcome, server, client, page])

  const hasFilters = Boolean(q || outcome || server || client)
  const total = data?.total ?? 0
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const start = total === 0 ? 0 : page * PAGE_SIZE + 1
  const end = total === 0 ? 0 : Math.min(total, (page + 1) * PAGE_SIZE)

  function clearFilters() {
    setSearchInput('')
    setQ('')
    setOutcome('')
    setServer('')
    setClient('')
    setPage(0)
  }

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex max-w-[640px] flex-col gap-1">
          <h1 className="m-0 text-[30px] leading-[38px] font-bold tracking-[-0.01em]">My activity</h1>
          <p className="m-0 text-muted-foreground">
            Your MCP tool calls through CheckRail — metadata only (tool name, connector, AI tool, outcome, and timing).
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="sr-only" htmlFor="member-activity-range">
            Time range
          </label>
          <select
            id="member-activity-range"
            className="select w-auto min-w-[148px]"
            value={range}
            onChange={(e) => {
              setRange(e.target.value)
              setPage(0)
            }}
          >
            {RANGES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error ? (
        <p className="m-0 text-denied" role="alert">
          {error}
        </p>
      ) : null}

      <search className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-[240px] flex-1 max-w-[380px]">
            <label htmlFor="member-activity-search" className="sr-only">
              Search calls
            </label>
            <input
              id="member-activity-search"
              className="input"
              type="search"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="Search by tool, connector, or AI tool"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
              <label htmlFor="member-activity-connector">Connector</label>
              <SearchableSelect
                id="member-activity-connector"
                size="sm"
                value={server}
                onValueChange={(next) => {
                  setServer(next)
                  setPage(0)
                }}
                emptyOptionLabel="Any"
                searchPlaceholder="Search connectors…"
                options={(data?.facets.connectors ?? []).map((c) => ({ value: c.slug, label: c.name }))}
              />
            </div>

            <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
              <label htmlFor="member-activity-client">AI tool</label>
              <SearchableSelect
                id="member-activity-client"
                size="sm"
                value={client}
                onValueChange={(next) => {
                  setClient(next)
                  setPage(0)
                }}
                emptyOptionLabel="Any"
                searchPlaceholder="Search AI tools…"
                options={(data?.facets.aiTools ?? []).map((a) => ({ value: a.client, label: a.name }))}
              />
            </div>

            {hasFilters ? (
              <button type="button" className="btn btn-sm btn-ghost" onClick={clearFilters}>
                Clear filters
              </button>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap gap-2" role="group" aria-label="Outcome">
          {OUTCOME_CHIPS.map(([value, label]) => (
            <button
              key={value || 'all'}
              type="button"
              className={outcome === value ? 'chip chip-on' : 'chip'}
              aria-pressed={outcome === value}
              onClick={() => {
                setOutcome(value)
                setPage(0)
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </search>

      <div tabIndex={0} role="region" aria-label="Your MCP calls" className="card overflow-x-auto">
        <table className="tbl tbl-tight min-w-[720px]">
          <thead>
            <tr>
              <th>Time</th>
              <th>AI tool</th>
              <th>Connector · tool</th>
              <th>Outcome</th>
              <th className="text-right">Took</th>
            </tr>
          </thead>
          <tbody>
            {loading && !data ? (
              <tr>
                <td colSpan={5} className="text-center text-muted-foreground">
                  Loading calls…
                </td>
              </tr>
            ) : null}
            {data?.rows.map((r, i) => (
              <tr key={`${r.at}-${i}`}>
                <td className="mono whitespace-nowrap text-xs text-muted-foreground">{stamp(r.at, range !== '1d')}</td>
                <td>{r.aiTool ?? '—'}</td>
                <td className="mono text-[13px]">
                  {r.mcpServerId ? `${r.connectorName ?? r.mcpServerId} · ${r.toolName}` : '—'}
                </td>
                <td>
                  {r.outcome === 'not_approved' ? (
                    <span className={OUTCOMES[r.outcome].className}>not approved</span>
                  ) : (
                    <OutcomeBadge outcome={r.outcome} />
                  )}
                </td>
                <td className="mono text-right text-xs text-muted-foreground">
                  {r.durationMs === null ? '—' : `${r.durationMs} ms`}
                </td>
              </tr>
            ))}
            {data && data.rows.length === 0 ? (
              <tr>
                <td colSpan={5} className="text-center text-muted-foreground">
                  {hasFilters ? 'No calls match your search or filters.' : 'No MCP calls recorded in this time range.'}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {data && total > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
          <span>
            Showing {start}–{end} of {total.toLocaleString()} call{total === 1 ? '' : 's'}
          </span>
          <div className="flex items-center gap-2">
            <span className="text-xs">
              Page {page + 1} of {pages}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={page === 0 || loading}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              Previous
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={page >= pages - 1 || loading}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </button>
          </div>
        </div>
      ) : null}

      <span className="text-[13px] text-muted-foreground">
        Your admins see this metadata too — prompts, arguments, and responses are never recorded.
      </span>
    </>
  )
}
