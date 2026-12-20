'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import type { Connector } from '@/components/connectors/types'
import { PeopleHeader } from '@/components/section-nav'
import { apiFetch, ApiError } from '@/lib/api'
import { useRbacGuard } from '@/lib/use-rbac-guard'

interface TeamRow {
  id: string
  name: string
  memberCount: number
}

/** People → Teams: each Team with its Members and the connectors it can use. */
export default function PeopleTeamsPage() {
  const { allowed, loading } = useRbacGuard('admin')
  const [teams, setTeams] = useState<TeamRow[] | null>(null)
  const [connectors, setConnectors] = useState<Connector[]>([])
  const [name, setName] = useState('')
  const [deleting, setDeleting] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function load() {
    const [t, c] = await Promise.all([
      apiFetch<{ teams: TeamRow[] }>('/v1/teams'),
      apiFetch<{ connectors: Connector[] }>('/v1/connectors').catch(() => ({ connectors: [] as Connector[] })),
    ])
    setTeams(t.teams)
    setConnectors(c.connectors)
  }

  useEffect(() => {
    if (!allowed) return
    load().catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [allowed])

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      await load()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Request failed')
    } finally {
      setBusy(false)
    }
  }

  if (loading || !allowed) return null
  const reachable = (teamId: string) =>
    connectors
      .filter((c) => c.status !== 'disabled' && (c.access?.allMembers || c.access?.teamIds.includes(teamId)))
      .map((c) => `${c.name}${c.status === 'in_review' ? ' (in review)' : c.status === 'enabled' ? '' : ' (draft)'}`)

  return (
    <>
      <PeopleHeader />
      {error ? <p className="m-0 text-denied">{error}</p> : null}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (!name.trim()) return
          void run(async () => {
            await apiFetch('/v1/teams', { method: 'POST', body: JSON.stringify({ name: name.trim() }) })
            setName('')
          })
        }}
      >
        <div className="w-[280px] max-w-full">
          <label className="label" htmlFor="team-name">
            New team
          </label>
          <input id="team-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Platform" />
        </div>
        <button type="submit" className="btn" disabled={busy || !name.trim()}>
          Create team
        </button>
      </form>

      {teams && teams.length === 0 ? <div className="card card-dashed p-8 text-center text-muted-foreground">No teams yet.</div> : null}
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr))]">
        {teams?.map((t) => {
          const reach = reachable(t.id)
          return (
            <div key={t.id} className="card flex flex-col gap-2 p-[18px]">
              <div className="flex items-start justify-between gap-2">
                <Link href={`/people/teams/${t.id}`} className="name-link">
                  {t.name}
                </Link>
                {deleting === t.id ? (
                  <span className="flex gap-1">
                    <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => void run(() => apiFetch(`/v1/teams/${t.id}`, { method: 'DELETE' }))}>
                      Delete
                    </button>
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setDeleting(null)}>
                      Keep
                    </button>
                  </span>
                ) : (
                  <button type="button" className="btn btn-sm btn-ghost" aria-label={`Delete ${t.name}`} onClick={() => setDeleting(t.id)}>
                    Delete
                  </button>
                )}
              </div>
              <span className="text-muted-foreground">
                {t.memberCount} member{t.memberCount === 1 ? '' : 's'}
              </span>
              <span className="text-[13px]">{reach.length ? reach.join(' · ') : <span className="text-muted-foreground">No connectors yet</span>}</span>
              {deleting === t.id ? <span className="text-[13px] text-muted-foreground">Members stay in the organization but lose this Team’s access.</span> : null}
            </div>
          )
        })}
      </div>
    </>
  )
}
