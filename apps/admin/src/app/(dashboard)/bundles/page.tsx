'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { CatalogUsagePopover } from '@/components/catalog-usage-popover'
import { PageHeader } from '@/components/page-header'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { apiFetch } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import type { CatalogUsageItem } from '@/lib/catalog-types'
import { useSession } from '@/lib/session'

interface BundleRow {
  id: string
  slug: string
  displayName: string
  description: string | null
  archivedAt: string | null
  versionCount: number
  assignmentCount: number
  assignmentLabel: string
  assignments: CatalogUsageItem[]
  latestVersion: {
    id: string
    version: number
    status: string
    mcpCount: number
    skillPackRefCount: number
  } | null
  latestPublishedVersion: { id: string; version: number; publishedAt: string | null } | null
}

export default function BundlesPage() {
  const { hasRole } = useSession()
  const router = useRouter()
  const [bundles, setBundles] = useState<BundleRow[]>([])
  const [showArchived, setShowArchived] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const q = showArchived ? '?includeArchived=1' : ''
      const d = await apiFetch<{ bundles: BundleRow[] }>(`/v1/bundles${q}`)
      setBundles(d.bundles)
      setError(null)
    } catch (e) {
      setError(formatApiError(e))
    } finally {
      setLoading(false)
    }
  }, [showArchived])

  useEffect(() => {
    if (!hasRole('editor')) {
      router.replace('/')
      return
    }
    void load()
  }, [hasRole, router, load])

  const visible = showArchived ? bundles.filter((b) => b.archivedAt) : bundles.filter((b) => !b.archivedAt)

  return (
    <div className="space-y-6">
      <PageHeader
        title="Bundles"
        description="MCP manifests and skill pack refs assigned to teams via sync."
        breadcrumbs={[{ label: 'Catalog', href: '/bundles' }, { label: 'Bundles' }]}
        actions={
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <Switch
                id="show-archived-bundles"
                checked={showArchived}
                onCheckedChange={(v) => setShowArchived(Boolean(v))}
              />
              <Label htmlFor="show-archived-bundles" className="text-sm font-normal">
                Show archived
              </Label>
            </div>
            <Button onClick={() => router.push('/bundles/new')}>New bundle</Button>
          </div>
        }
      />
      {error ? <p className="text-red-600">{error}</p> : null}
      {loading ? (
        <p className="text-zinc-500">Loading…</p>
      ) : visible.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-zinc-500">
            {showArchived
              ? 'No archived bundles.'
              : 'No bundles yet. Create one to start drafting manifests.'}
          </CardContent>
        </Card>
      ) : (
        <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white">
          <table className="w-full text-sm">
            <thead className="border-b bg-zinc-50 text-left text-zinc-600">
              <tr>
                <th className="px-4 py-3 font-medium">Name</th>
                <th className="px-4 py-3 font-medium">Slug</th>
                <th className="px-4 py-3 font-medium">Assigned to</th>
                <th className="px-4 py-3 font-medium">Latest</th>
                <th className="px-4 py-3 font-medium">Live</th>
                <th className="px-4 py-3 font-medium">Contents</th>
                <th className="px-4 py-3 font-medium">Versions</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((b) => (
                <tr
                  key={b.id}
                  className={`border-b last:border-0 ${b.archivedAt ? 'opacity-60' : ''}`}
                >
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link href={`/bundles/${b.id}`} className="font-medium text-zinc-900 underline">
                        {b.displayName}
                      </Link>
                      {b.archivedAt ? <StatusBadge status="archived" label="Archived" /> : null}
                    </div>
                    {b.description ? (
                      <p className="mt-0.5 max-w-xs truncate text-xs text-zinc-500">{b.description}</p>
                    ) : null}
                  </td>
                  <td className="px-4 py-3 font-mono text-zinc-600">{b.slug}</td>
                  <td className="px-4 py-3">
                    <CatalogUsagePopover
                      count={b.assignmentCount}
                      countLabel={b.assignmentLabel}
                      title="Assigned to"
                      items={b.assignments}
                    />
                  </td>
                  <td className="px-4 py-3">
                    {b.latestVersion ? (
                      <div className="flex items-center gap-2">
                        <Link
                          href={`/bundles/${b.id}/versions/${b.latestVersion.id}`}
                          className="underline"
                        >
                          v{b.latestVersion.version}
                        </Link>
                        <StatusBadge status={b.latestVersion.status} />
                      </div>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {b.latestPublishedVersion ? (
                      <Link
                        href={`/bundles/${b.id}/versions/${b.latestPublishedVersion.id}`}
                        className="font-mono underline"
                      >
                        v{b.latestPublishedVersion.version}
                      </Link>
                    ) : (
                      <span className="text-zinc-500">none</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-zinc-600">
                    {b.latestVersion ? (
                      <>
                        {b.latestVersion.mcpCount} MCP · {b.latestVersion.skillPackRefCount} skill
                        {b.latestVersion.skillPackRefCount === 1 ? '' : 's'}
                      </>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="px-4 py-3">{b.versionCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
