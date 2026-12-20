'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { apiFetch, ApiError } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import type { ArchiveBlocker } from '@/lib/catalog-types'
import { ArchiveBlockersList } from '@/components/archive-blockers-list'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

type ConfirmAction = 'archive' | 'restore' | 'delete' | null

export function ArchiveActions({
  kind,
  id,
  displayName,
  archivedAt,
  hasPublishedVersions,
  archiveBlockers = [],
  onChanged,
  onDeleted,
}: {
  kind: 'bundle' | 'skill_pack'
  id: string
  displayName: string
  archivedAt: string | null
  hasPublishedVersions: boolean
  archiveBlockers?: ArchiveBlocker[]
  onChanged: () => void
  onDeleted?: () => void
}) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [blockers, setBlockers] = useState<ArchiveBlocker[]>(archiveBlockers)
  const [confirm, setConfirm] = useState<ConfirmAction>(null)

  const base = kind === 'bundle' ? `/v1/bundles/${id}` : `/v1/skill-packs/${id}`

  async function runAction(action: ConfirmAction) {
    if (!action) return
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      if (action === 'archive') {
        await apiFetch(`${base}/archive`, { method: 'POST' })
        setMessage("Archived. Use 'Show archived' on the list page to find it again.")
      } else if (action === 'restore') {
        await apiFetch(`${base}/unarchive`, { method: 'POST' })
        setMessage('Restored to the active catalog.')
      } else {
        await apiFetch(base, { method: 'DELETE' })
        setMessage('Permanently deleted.')
        setConfirm(null)
        if (onDeleted) onDeleted()
        else router.push(kind === 'bundle' ? '/bundles' : '/skill-packs')
        return
      }
      setConfirm(null)
      onChanged()
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const body = e.body as { blockers?: ArchiveBlocker[]; error?: string }
        if (body.error === 'still_in_use' && body.blockers) {
          setBlockers(body.blockers)
          setError(null)
        } else {
          setError(formatApiError(e))
        }
      } else {
        setError(formatApiError(e))
      }
      setConfirm(null)
    } finally {
      setBusy(false)
    }
  }

  const confirmCopy: Record<Exclude<ConfirmAction, null>, { title: string; description: string; action: string }> = {
    archive: {
      title: `Archive ${displayName}?`,
      description:
        kind === 'bundle'
          ? 'Hidden from catalog. Devices keep current config until assignments are removed.'
          : 'Hidden from catalog and cannot be added to new bundles.',
      action: 'Archive',
    },
    restore: {
      title: `Restore ${displayName}?`,
      description: 'Restore to the active catalog?',
      action: 'Restore',
    },
    delete: {
      title: `Delete ${displayName}?`,
      description: 'Cannot be undone. Only for items never published.',
      action: 'Delete permanently',
    },
  }

  return (
    <Card className="border-destructive/30">
      <CardHeader>
        <CardTitle className="text-base">Catalog</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {message ? (
          <Alert>
            <AlertDescription>{message}</AlertDescription>
          </Alert>
        ) : null}
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {!archivedAt && blockers.length > 0 ? (
          <ArchiveBlockersList blockers={blockers} kind={kind} />
        ) : null}
        <div className="flex flex-wrap gap-2">
          {archivedAt ? (
            <Button variant="outline" disabled={busy} onClick={() => setConfirm('restore')}>
              Restore to catalog
            </Button>
          ) : (
            <Button variant="outline" disabled={busy} onClick={() => setConfirm('archive')}>
              Archive
            </Button>
          )}
          {!hasPublishedVersions ? (
            <Button variant="destructive" disabled={busy} onClick={() => setConfirm('delete')}>
              Delete permanently
            </Button>
          ) : null}
        </div>
      </CardContent>

      <Dialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        {confirm ? (
          <DialogContent showCloseButton={!busy}>
            <DialogHeader>
              <DialogTitle>{confirmCopy[confirm].title}</DialogTitle>
              <DialogDescription>{confirmCopy[confirm].description}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button
                variant={confirm === 'delete' ? 'destructive' : 'default'}
                disabled={busy}
                onClick={() => void runAction(confirm)}
              >
                {busy ? 'Working…' : confirmCopy[confirm].action}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </Card>
  )
}
