'use client'

import Link from 'next/link'
import type { ArchiveBlocker } from '@/lib/catalog-types'

function blockerHref(blocker: ArchiveBlocker): string {
  if (blocker.type === 'sync_assignment') {
    if (blocker.targetType === 'team' && blocker.targetId) {
      return `/people/teams/${blocker.targetId}`
    }
    return '/assignments'
  }
  return `/bundles/${blocker.bundleId}`
}

function blockerLabel(blocker: ArchiveBlocker): string {
  if (blocker.type === 'sync_assignment') {
    if (blocker.targetType === 'all_members') {
      return `All members · v${blocker.bundleVersion}`
    }
    if (blocker.targetType === 'team' && blocker.teamName) {
      return `${blocker.teamName} · v${blocker.bundleVersion}`
    }
    return `Assignment · v${blocker.bundleVersion}`
  }
  return `${blocker.bundleDisplayName} · v${blocker.bundleVersion}`
}

export function ArchiveBlockersList({
  blockers,
  kind,
}: {
  blockers: ArchiveBlocker[]
  kind: 'bundle' | 'skill_pack'
}) {
  if (blockers.length === 0) return null

  const title =
    kind === 'bundle'
      ? "Can't archive yet. Take it offline first; these still get it:"
      : "Can't archive yet — remove this skill pack from these published bundles first:"

  return (
    <div className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
      <p className="font-medium text-destructive">{title}</p>
      <ul className="space-y-1">
        {blockers.map((blocker) => (
          <li key={blocker.type === 'sync_assignment' ? blocker.assignmentId : blocker.bundleVersionId}>
            <Link href={blockerHref(blocker)} className="underline hover:text-foreground">
              {blockerLabel(blocker)}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  )
}
