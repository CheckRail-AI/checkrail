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

interface SkillPackRow {
  id: string
  slug: string
  displayName: string
  description: string | null
  archivedAt: string | null
  referenceCount: number
  referenceLabel: string
  references: CatalogUsageItem[]
  latestVersion: { id: string; version: number; status: string; source: string } | null
}

export default function SkillPacksPage() {
  const { hasRole } = useSession()
  const router = useRouter()
  const [packs, setPacks] = useState<SkillPackRow[]>([])
  const [showArchived, setShowArchived] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const q = showArchived ? '?includeArchived=1' : ''
      const d = await apiFetch<{ skillPacks: SkillPackRow[] }>(`/v1/skill-packs${q}`)
      setPacks(d.skillPacks)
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

  const visible = showArchived ? packs.filter((p) => p.archivedAt) : packs.filter((p) => !p.archivedAt)

  return (
    <div className="space-y-6">
      <PageHeader
        title="Skill packs"
        description="Versioned skill folders referenced by bundles."
        breadcrumbs={[{ label: 'Catalog', href: '/skill-packs' }, { label: 'Skill packs' }]}
        actions={
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <Switch
                id="show-archived-packs"
                checked={showArchived}
                onCheckedChange={(v) => setShowArchived(Boolean(v))}
              />
              <Label htmlFor="show-archived-packs" className="text-sm font-normal">
                Show archived
              </Label>
            </div>
            <Button onClick={() => router.push('/skill-packs/new')}>New skill pack</Button>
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
              ? 'No archived skill packs.'
              : 'No skill packs yet. Create one and publish via upload, git, or registry.'}
          </CardContent>
        </Card>
      ) : (
        <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white">
          <table className="w-full text-sm">
            <thead className="border-b bg-zinc-50 text-left text-zinc-600">
              <tr>
                <th className="px-4 py-3 font-medium">Name</th>
                <th className="px-4 py-3 font-medium">Slug</th>
                <th className="px-4 py-3 font-medium">Used in</th>
                <th className="px-4 py-3 font-medium">Description</th>
                <th className="px-4 py-3 font-medium">Latest</th>
                <th className="px-4 py-3 font-medium">Source</th>
                <th className="px-4 py-3 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((p) => (
                <tr
                  key={p.id}
                  className={`border-b last:border-0 ${p.archivedAt ? 'opacity-60' : ''}`}
                >
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link href={`/skill-packs/${p.id}`} className="font-medium underline">
                        {p.displayName}
                      </Link>
                      {p.archivedAt ? <StatusBadge status="archived" label="Archived" /> : null}
                    </div>
                  </td>
                  <td className="px-4 py-3 font-mono text-zinc-600">{p.slug}</td>
                  <td className="px-4 py-3">
                    <CatalogUsagePopover
                      count={p.referenceCount}
                      countLabel={p.referenceLabel}
                      title="Used in bundles"
                      items={p.references}
                      footerHref=""
                    />
                  </td>
                  <td className="max-w-xs truncate px-4 py-3 text-zinc-600" title={p.description ?? undefined}>
                    {p.description ?? '—'}
                  </td>
                  <td className="px-4 py-3">
                    {p.latestVersion ? `v${p.latestVersion.version}` : '—'}
                  </td>
                  <td className="px-4 py-3">{p.latestVersion?.source ?? '—'}</td>
                  <td className="px-4 py-3">
                    {p.latestVersion ? <StatusBadge status={p.latestVersion.status} /> : '—'}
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
