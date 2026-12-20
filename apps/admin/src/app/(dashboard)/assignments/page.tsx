'use client'

import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { useRbacGuard } from '@/lib/use-rbac-guard'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Alert } from '@/components/ui/alert'

interface SyncAssignmentRow {
  id: string
  bundleVersionId: string
  targetType: 'team' | 'all_members' | 'manual_cohort'
  targetId: string | null
  priority: number
  bundle: { slug: string; displayName: string; version: number; status: string } | null
  team: { id: string; name: string } | null
}

export default function AssignmentsPage() {
  const { allowed, loading } = useRbacGuard('admin')
  const [rows, setRows] = useState<SyncAssignmentRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  async function load() {
    const data = await apiFetch<{ syncAssignments: SyncAssignmentRow[] }>('/v1/sync-assignments')
    setRows(data.syncAssignments)
  }

  useEffect(() => {
    if (!allowed) return
    load().catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [allowed])

  async function remove(id: string) {
    setError(null)
    try {
      await apiFetch(`/v1/sync-assignments/${id}`, { method: 'DELETE' })
      setMessage('Assignment removed')
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Delete failed')
    }
  }

  async function updatePriority(id: string, priority: number) {
    setError(null)
    try {
      await apiFetch(`/v1/sync-assignments/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ priority }),
      })
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Update failed')
    }
  }

  if (loading) return <p className="text-zinc-500">Loading…</p>
  if (!allowed) return null

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Sync assignments</h1>
      <p className="text-zinc-600">
        Published bundle versions assigned to teams or all members. Higher priority wins MCP
        conflicts on employee devices.
      </p>
      {message ? <Alert>{message}</Alert> : null}
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {rows.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-zinc-500">
            No assignments yet. Publish a bundle version and assign it from the version page.
          </CardContent>
        </Card>
      ) : (
        <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white">
          <table className="w-full text-sm">
            <thead className="border-b bg-zinc-50 text-left text-zinc-600">
              <tr>
                <th className="px-4 py-3 font-medium">Bundle</th>
                <th className="px-4 py-3 font-medium">Version</th>
                <th className="px-4 py-3 font-medium">Target</th>
                <th className="px-4 py-3 font-medium">Priority</th>
                <th className="px-4 py-3 font-medium" />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-b last:border-0">
                  <td className="px-4 py-3">{row.bundle?.displayName ?? row.bundleVersionId}</td>
                  <td className="px-4 py-3">v{row.bundle?.version ?? '?'}</td>
                  <td className="px-4 py-3">
                    {row.targetType === 'all_members'
                      ? 'All members'
                      : row.team?.name ?? row.targetId}
                  </td>
                  <td className="px-4 py-3">
                    <input
                      type="number"
                      className="w-20 rounded border px-2 py-1"
                      defaultValue={row.priority}
                      onBlur={(e) => {
                        const next = Number(e.target.value)
                        if (!Number.isNaN(next) && next !== row.priority) {
                          void updatePriority(row.id, next)
                        }
                      }}
                    />
                  </td>
                  <td className="px-4 py-3 text-right">
                    <Button variant="secondary" onClick={() => void remove(row.id)}>
                      Remove
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
