'use client'

import { useState } from 'react'
import { apiFetch, ApiError } from '@/lib/api'
import type { TeamRef } from './types'

export type Access = { allMembers: boolean; teamIds: string[] }

/** How many Members an access setting reaches; Teams can overlap, so several Teams is an upper bound. */
export function reach(access: Access, teams: TeamRef[], members: number) {
  if (access.allMembers) return { n: members, text: `${members} member${members === 1 ? '' : 's'}` }
  const chosen = teams.filter((t) => access.teamIds.includes(t.id))
  const n = chosen.reduce((sum, t) => sum + (t.memberCount ?? 0), 0)
  const text = `${chosen.length > 1 ? 'Up to ' : ''}${n} member${n === 1 ? '' : 's'}`
  return { n, text }
}

/**
 * Who can use a connector: every Member, or chosen Teams. Each
 * change saves at once (security or admin, audited); removing a Team revokes
 * its Members' linked accounts for this connector.
 */
export function AccessEditor({
  slug,
  teams,
  members,
  initial,
  onSaved,
}: {
  slug: string
  teams: TeamRef[]
  members: number
  initial: Access
  onSaved?: (access: Access) => void
}) {
  const [access, setAccess] = useState<Access>(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save(next: Access) {
    const previous = access
    setAccess(next)
    setBusy(true)
    setError(null)
    try {
      await apiFetch(`/v1/connectors/${encodeURIComponent(slug)}/access`, {
        method: 'PUT',
        body: JSON.stringify({ allMembers: next.allMembers, teamIds: next.allMembers ? [] : next.teamIds }),
      })
      onSaved?.(next)
    } catch (err) {
      setAccess(previous)
      setError(err instanceof ApiError ? err.message : 'Save failed')
    } finally {
      setBusy(false)
    }
  }

  const row = 'flex cursor-pointer items-center gap-3 rounded-[10px] border border-border px-3.5 py-3'
  const box = 'size-[18px] accent-[var(--primary)]'
  return (
    <fieldset className="m-0 flex flex-col gap-2.5 border-0 p-0" disabled={busy}>
      <legend className="label">Teams</legend>
      <label className={row}>
        <input
          type="checkbox"
          className={box}
          checked={access.allMembers}
          onChange={(e) => void save({ allMembers: e.target.checked, teamIds: e.target.checked ? [] : access.teamIds })}
        />
        <span className="flex-1">
          <b className="font-medium">All members</b>
        </span>
        <span className="mono text-xs text-muted-foreground">{members} members</span>
      </label>
      {access.allMembers
        ? null
        : teams.map((t) => (
            <label key={t.id} className={row}>
              <input
                type="checkbox"
                className={box}
                checked={access.teamIds.includes(t.id)}
                onChange={(e) =>
                  void save({
                    allMembers: false,
                    teamIds: e.target.checked ? [...access.teamIds, t.id] : access.teamIds.filter((id) => id !== t.id),
                  })
                }
              />
              <span className="flex-1">
                <b className="font-medium">{t.name}</b>
              </span>
              <span className="mono text-xs text-muted-foreground">{t.memberCount ?? 0} members</span>
            </label>
          ))}
      {!access.allMembers && teams.length === 0 ? (
        <p className="m-0 text-muted-foreground">No Teams yet: create them under People → Teams, or allow all members.</p>
      ) : null}
      {error ? <p className="m-0 text-denied">{error}</p> : null}
    </fieldset>
  )
}
