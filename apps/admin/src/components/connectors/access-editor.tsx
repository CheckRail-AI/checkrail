'use client'

import { useState } from 'react'
import { AudiencePicker, type Audience } from '@/components/audience-picker'
import { apiFetch, ApiError } from '@/lib/api'
import type { TeamRef } from './types'

export { reach } from '@/components/audience-picker'
export type Access = Audience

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

  return (
    <div className="flex flex-col gap-2.5">
      <AudiencePicker value={access} onChange={(next) => void save(next)} teams={teams} members={members} disabled={busy} />
      {error ? <p className="m-0 text-denied">{error}</p> : null}
    </div>
  )
}
