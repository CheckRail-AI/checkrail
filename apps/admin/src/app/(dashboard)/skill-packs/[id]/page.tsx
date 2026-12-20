'use client'

import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { useSession } from '@/lib/session'
import { ArchiveActions } from '@/components/archive-actions'
import { ArchiveBlockersList } from '@/components/archive-blockers-list'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import type { ArchiveBlocker, CatalogUsageItem } from '@/lib/catalog-types'

interface SkillPackVersion {
  id: string
  version: number
  status: string
  source: string
  sourceRef: Record<string, unknown> | null
  contentHash: string
  byteSize: number
  fileCount: number
  publishedAt: string | null
  createdAt: string
}

interface SkillPackDetail {
  id: string
  slug: string
  displayName: string
  description: string | null
  createdAt: string
  archivedAt: string | null
  references: CatalogUsageItem[]
  referenceCount: number
  archiveBlockers: ArchiveBlocker[]
  hasPublishedVersions: boolean
  versions: SkillPackVersion[]
}

const SOURCE_LABELS: Record<string, string> = {
  upload: 'Upload',
  git: 'Git',
  skills_registry: 'Registry',
}

function formatSourceRef(source: string, ref: Record<string, unknown> | null): string {
  if (!ref) return '—'
  if (source === 'upload' && typeof ref.uploadFilename === 'string') return ref.uploadFilename
  if (source === 'git' && typeof ref.gitUrl === 'string') {
    const sha = typeof ref.sha === 'string' ? ref.sha.slice(0, 7) : ''
    return `${ref.gitUrl} @ ${ref.ref ?? 'ref'}${sha ? ` (${sha})` : ''}`
  }
  if (source === 'skills_registry' && typeof ref.coord === 'string') return ref.coord
  return JSON.stringify(ref)
}

export default function SkillPackDetailPage() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const { hasRole } = useSession()
  const [pack, setPack] = useState<SkillPackDetail | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    const d = await apiFetch<{ skillPack: SkillPackDetail }>(`/v1/skill-packs/${id}`)
    setPack(d.skillPack)
  }, [id])

  useEffect(() => {
    if (!hasRole('editor')) {
      router.replace('/')
      return
    }
    load().catch((e) => setError(formatApiError(e)))
  }, [hasRole, load, router])

  if (!pack) return <p className="text-zinc-500">{error ?? 'Loading…'}</p>

  const published = pack.versions.filter((v) => v.status === 'published')
  const latestPublished = published[0]

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link href="/skill-packs" className="text-sm text-zinc-600 underline">
            ← Skill packs
          </Link>
          <h1 className="text-2xl font-semibold">{pack.displayName}</h1>
          <p className="font-mono text-sm text-zinc-600">{pack.slug}</p>
          {pack.description ? <p className="mt-2 max-w-2xl text-zinc-600">{pack.description}</p> : null}
        </div>
        {!pack.archivedAt ? (
          <Button onClick={() => router.push(`/skill-packs/${id}/versions/new`)}>
            Import new version
          </Button>
        ) : null}
      </div>

      {pack.archivedAt ? (
        <Alert>
          <AlertDescription>
            This skill pack is archived and hidden from the catalog. Restore to assign or reference
            again.
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-zinc-500">Bundle reference</CardTitle>
          </CardHeader>
          <CardContent className="font-mono text-sm">
            {latestPublished ? (
              <>
                {pack.slug}@{latestPublished.version}
              </>
            ) : (
              <span className="text-zinc-500">Publish a version first</span>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-zinc-500">Versions</CardTitle>
          </CardHeader>
          <CardContent className="text-2xl font-semibold">{pack.versions.length}</CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium text-zinc-500">Published</CardTitle>
          </CardHeader>
          <CardContent className="text-2xl font-semibold">{published.length}</CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Publish workflow</CardTitle>
        </CardHeader>
        <CardContent className="text-sm text-zinc-600">
          <ol className="list-inside list-decimal space-y-1">
            <li>Import a draft (upload, git, or registry)</li>
            <li>Editor submits for security review</li>
            <li>Security approves in Review queue</li>
            <li>Admin publishes — blob becomes immutable</li>
            <li>Reference in bundle manifest under <code className="rounded bg-zinc-100 dark:bg-zinc-800 dark:text-zinc-300 px-1">skillPackRefs</code></li>
          </ol>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Used in bundles</CardTitle>
        </CardHeader>
        <CardContent>
          {pack.referenceCount === 0 ? (
            <p className="text-sm text-zinc-600">Not referenced by any published bundle.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Bundle</TableHead>
                  <TableHead>Link</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {pack.references.map((ref) => (
                  <TableRow key={`${ref.href}-${ref.label}`}>
                    <TableCell>{ref.label}</TableCell>
                    <TableCell>
                      <Link href={ref.href} className="underline">
                        Open bundle
                      </Link>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {!pack.archivedAt && pack.archiveBlockers.length > 0 ? (
            <div className="mt-4">
              <ArchiveBlockersList blockers={pack.archiveBlockers} kind="skill_pack" />
            </div>
          ) : null}
        </CardContent>
      </Card>

      <ArchiveActions
        kind="skill_pack"
        id={pack.id}
        displayName={pack.displayName}
        archivedAt={pack.archivedAt}
        hasPublishedVersions={pack.hasPublishedVersions}
        archiveBlockers={pack.archiveBlockers}
        onChanged={() => void load().catch((e) => setError(formatApiError(e)))}
      />

      {pack.versions.length === 0 ? (
        <Card>
          <CardContent className="space-y-4 py-10 text-center">
            <p className="text-zinc-600">No versions yet — this catalog entry has nothing to assign.</p>
            <Button onClick={() => router.push(`/skill-packs/${id}/versions/new`)}>
              Import first version
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white">
          <table className="w-full text-sm">
            <thead className="border-b bg-zinc-50 text-left text-zinc-600">
              <tr>
                <th className="px-4 py-3 font-medium">Version</th>
                <th className="px-4 py-3 font-medium">Source</th>
                <th className="px-4 py-3 font-medium">Provenance</th>
                <th className="px-4 py-3 font-medium">Files</th>
                <th className="px-4 py-3 font-medium">Size</th>
                <th className="px-4 py-3 font-medium">Hash</th>
                <th className="px-4 py-3 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {pack.versions.map((v) => (
                <tr key={v.id} className="border-b last:border-0">
                  <td className="px-4 py-3">
                    <Link
                      href={`/skill-packs/${id}/versions/${v.id}`}
                      className="font-medium underline"
                    >
                      v{v.version}
                    </Link>
                  </td>
                  <td className="px-4 py-3">{SOURCE_LABELS[v.source] ?? v.source}</td>
                  <td className="max-w-xs truncate px-4 py-3 text-xs text-zinc-600" title={formatSourceRef(v.source, v.sourceRef)}>
                    {formatSourceRef(v.source, v.sourceRef)}
                  </td>
                  <td className="px-4 py-3">{v.fileCount}</td>
                  <td className="px-4 py-3">{Math.round(v.byteSize / 1024)} KB</td>
                  <td className="px-4 py-3 font-mono text-xs text-zinc-500">
                    {v.contentHash.replace(/^sha256:/, '').slice(0, 12)}…
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={v.status} />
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
