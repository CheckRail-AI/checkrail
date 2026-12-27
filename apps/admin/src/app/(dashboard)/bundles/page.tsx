'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { phaseOf, phaseOfStatus, PHASE, editPath } from '@/components/bundles/bundle'
import { apiFetch } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import type { CatalogUsageItem } from '@/lib/catalog-types'
import { useSession } from '@/lib/session'
import { useRbacGuard } from '@/lib/use-rbac-guard'

interface BundleRow {
  id: string
  displayName: string
  description: string | null
  archivedAt: string | null
  assignments: (CatalogUsageItem & { targetType: string; teamName: string | null; bundleVersion: number })[]
  /** Absent from older APIs. */
  plannedFor?: string[]
  latestVersion: { id: string; version: number; status: string; mcpCount: number; skillPackRefCount: number } | null
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Bundles: what each one holds, who has it, where it is, and the one thing to do next. */
export default function BundlesPage() {
  const { allowed } = useRbacGuard('editor')
  const { hasRole } = useSession()
  const [bundles, setBundles] = useState<BundleRow[] | null>(null)
  const [showArchived, setShowArchived] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    const d = await apiFetch<{ bundles: BundleRow[] }>(`/v1/bundles${showArchived ? '?includeArchived=1' : ''}`)
    setBundles(d.bundles.filter((b) => Boolean(b.archivedAt) === showArchived))
  }, [showArchived])
  useEffect(() => {
    if (allowed) load().catch((e) => setError(formatApiError(e)))
  }, [allowed, load])
  if (!allowed) return null

  function next(b: BundleRow, phase: string): { label: string; href: string; primary?: boolean } | null {
    const latest = b.latestVersion
    if (b.archivedAt || !latest) return null
    if (latest.status === 'draft') return { label: 'Continue', href: editPath(b.id, latest.id) }
    if (latest.status === 'rejected') return { label: 'Fix & resend', href: editPath(b.id, latest.id) }
    if (latest.status === 'pending_security') return hasRole('security') ? { label: 'Review it', href: `/bundles/${b.id}` } : null
    if (!hasRole('admin')) return null
    if (latest.status === 'approved') return { label: 'Go live', href: `/bundles/${b.id}?golive=1`, primary: true }
    return phase === 'unassigned' ? { label: 'Choose who gets it', href: `/bundles/${b.id}?golive=1`, primary: true } : null
  }

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex max-w-[640px] flex-col gap-1">
          <h1 className="m-0 text-[28px] leading-9 font-semibold">Bundles</h1>
          <p className="m-0 text-muted-foreground">
            A bundle gives a team its skills and connectors in one go. Pick what’s in it, choose who gets it, send it for review.
          </p>
        </div>
        <Link className="btn btn-primary" href="/bundles/new">
          New bundle
        </Link>
      </div>
      {error ? <p className="m-0 text-denied">{error}</p> : null}
      {bundles === null && !error ? <div className="card h-40 animate-pulse" aria-label="Loading bundles" /> : null}
      {bundles?.length === 0 ? (
        <div className="card card-dashed flex flex-col items-center gap-4 p-10 text-center text-muted-foreground">
          {showArchived ? 'No archived bundles.' : 'No bundles yet. The first one takes three short steps.'}
          {showArchived ? null : (
            <Link className="btn btn-primary" href="/bundles/new">
              Build your first bundle
            </Link>
          )}
        </div>
      ) : null}
      {bundles?.length ? (
        <div className="card overflow-x-auto">
          <table className="tbl tbl-roomy">
            <thead>
              <tr>
                <th>Bundle</th>
                <th>What’s in it</th>
                <th>Who gets it</th>
                <th>Status</th>
                <th>
                  <span className="sr-only">Next step</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {bundles.map((b) => {
                const has = b.assignments.filter((a) => a.targetType === 'all_members' || a.teamName)
                const phase = phaseOf({ archived: Boolean(b.archivedAt), live: has.length > 0, latestStatus: b.latestVersion?.status ?? null })
                const liveVersion = Math.max(0, ...has.map((a) => a.bundleVersion))
                const names = [...new Set(has.map((a) => a.teamName ?? 'All members'))]
                const planned = b.plannedFor ?? []
                // A newer version on its way, while people still have the current one.
                const upcoming = phase === 'live' && b.latestVersion && b.latestVersion.version > liveVersion ? b.latestVersion : null
                const action = next(b, phase)
                return (
                  <tr key={b.id}>
                    <td>
                      <Link href={`/bundles/${b.id}`} className="name-link">
                        {b.displayName}
                      </Link>
                      {b.description ? <span className="block max-w-xs truncate text-[13px] text-muted-foreground">{b.description}</span> : null}
                    </td>
                    <td className="whitespace-nowrap text-muted-foreground">
                      {upcoming ? <span className="text-xs">v{upcoming.version}: </span> : null}
                      {b.latestVersion ? `${plural(b.latestVersion.skillPackRefCount, 'skill')} · ${plural(b.latestVersion.mcpCount, 'connector')}` : 'Empty'}
                    </td>
                    <td>
                      {names.length ? names.join(', ') : <span className="text-muted-foreground">{planned.length ? `${planned.join(', ')} once live` : 'Not chosen yet'}</span>}
                    </td>
                    <td>
                      <span className="flex flex-wrap gap-1.5">
                        <span className={PHASE[phase].cls}>
                          {PHASE[phase].label}
                          {phase === 'live' ? ` · v${liveVersion}` : ''}
                        </span>
                        {upcoming ? (
                          <span className={PHASE[phaseOfStatus(upcoming.status)].cls}>
                            v{upcoming.version} {upcoming.status === 'published' ? 'not live yet' : PHASE[phaseOfStatus(upcoming.status)].label.toLowerCase()}
                          </span>
                        ) : null}
                      </span>
                    </td>
                    <td className="text-right">
                      {action ? (
                        <Link className={`btn btn-sm ${action.primary ? 'btn-primary' : ''}`} href={action.href} aria-label={`${action.label}: ${b.displayName}`}>
                          {action.label}
                        </Link>
                      ) : null}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-4 text-[13px]">
        <label className="flex cursor-pointer items-center gap-2 text-muted-foreground">
          <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
          Show archived
        </label>
        {hasRole('admin') ? <Link href="/assignments">See everything by team, and which bundle wins a conflict</Link> : null}
      </div>
    </>
  )
}
