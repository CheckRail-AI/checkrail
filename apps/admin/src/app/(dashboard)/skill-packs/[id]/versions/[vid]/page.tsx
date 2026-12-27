'use client'

import Link from 'next/link'
import { useParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { useSession } from '@/lib/session'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { SkillPackDependenciesCard, type DependencyStatus } from '@/components/skill-pack-dependencies'

interface TreeEntry {
  path: string
  size: number
}

export default function SkillPackVersionPage() {
  const { id: packId, vid } = useParams<{ id: string; vid: string }>()
  const { hasRole } = useSession()
  const [status, setStatus] = useState('')
  const [versionNum, setVersionNum] = useState(0)
  const [source, setSource] = useState('')
  const [contentHash, setContentHash] = useState('')
  const [packName, setPackName] = useState('')
  const [packSlug, setPackSlug] = useState('')
  const [entries, setEntries] = useState<TreeEntry[]>([])
  const [preview, setPreview] = useState<string | null>(null)
  const [diff, setDiff] = useState<{ added: string[]; removed: string[]; changed: string[] } | null>(
    null,
  )
  const [rejectionNote, setRejectionNote] = useState<string | null>(null)
  const [skillName, setSkillName] = useState<string | null>(null)
  const [slugMismatch, setSlugMismatch] = useState(false)
  const [dependencies, setDependencies] = useState<DependencyStatus[]>([])
  const [unresolvedMentions, setUnresolvedMentions] = useState<string[]>([])
  const [canImportDependencies, setCanImportDependencies] = useState(false)
  const [notAvailableOverMcp, setNotAvailableOverMcp] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    async function load() {
      const detail = await apiFetch<{
        skillPackVersion: {
          version: number
          status: string
          source: string
          contentHash: string
        }
        skillPack: { displayName: string; slug: string }
        reviewRequests: { status: string; decisionNote: string | null }[]
        skillName: string | null
        slugMismatch: boolean
        dependencies: DependencyStatus[]
        unresolvedMentions: string[]
        canImportDependencies: boolean
        notAvailableOverMcp: string | null
      }>(`/v1/skill-pack-versions/${vid}`)
      setSkillName(detail.skillName)
      setSlugMismatch(detail.slugMismatch)
      setDependencies(detail.dependencies)
      setUnresolvedMentions(detail.unresolvedMentions)
      setCanImportDependencies(detail.canImportDependencies)
      setNotAvailableOverMcp(detail.notAvailableOverMcp)
      setVersionNum(detail.skillPackVersion.version)
      setStatus(detail.skillPackVersion.status)
      setSource(detail.skillPackVersion.source)
      setContentHash(detail.skillPackVersion.contentHash)
      setPackName(detail.skillPack.displayName)
      setPackSlug(detail.skillPack.slug)
      const rejected = detail.reviewRequests.find((r) => r.status === 'rejected')
      if (rejected?.decisionNote) setRejectionNote(rejected.decisionNote)

      if (hasRole('security') || hasRole('editor')) {
        const [tree, prev, skillPreview] = await Promise.all([
          apiFetch<{ entries: TreeEntry[] }>(`/v1/skill-pack-versions/${vid}/tree`),
          apiFetch<{
            diff: { added: string[]; removed: string[]; changed: string[] }
          }>(`/v1/skill-pack-versions/${vid}/diff`),
          apiFetch<{ preview: string }>(`/v1/skill-pack-versions/${vid}/preview`).catch(() => null),
        ])
        setEntries(tree.entries)
        setDiff(prev.diff)
        if (skillPreview) setPreview(skillPreview.preview)
      }
    }
    load().catch((e) => setError(formatApiError(e)))
  }, [vid, hasRole])

  async function submitReview() {
    setError(null)
    try {
      const res = await apiFetch<{
        dependencyReviews: { slug: string; version: number }[]
        pendingElsewhere: { slug: string; version: number }[]
      }>(`/v1/skill-pack-versions/${vid}/submit-review`, { method: 'POST' })
      const deps = res.dependencyReviews ?? []
      setMessage(
        deps.length > 0
          ? `Submitted for security review together with ${deps.length} dependency version${deps.length === 1 ? '' : 's'}: ${deps.map((d) => `${d.slug}@${d.version}`).join(', ')}`
          : 'Submitted for security review',
      )
      setStatus('pending_security')
      setRejectionNote(null)
    } catch (err) {
      const body = (err as { body?: { error?: string; missing?: string[] } }).body
      if (body?.error === 'dependency_missing') {
        setError(
          `Cannot submit: ${(body.missing ?? []).map((m) => `"${m}"`).join(', ')} not in the catalog. Use "Import missing dependencies" below, then submit again so reviewers see every skill this one invokes.`,
        )
        return
      }
      setError(formatApiError(err))
    }
  }

  async function publish() {
    setError(null)
    try {
      await apiFetch(`/v1/skill-pack-versions/${vid}/publish`, { method: 'POST' })
      setMessage('Published — reference as ' + packSlug + '@' + versionNum + ' in bundles')
      setStatus('published')
      const detail = await apiFetch<{ notAvailableOverMcp: string | null }>(`/v1/skill-pack-versions/${vid}`)
      setNotAvailableOverMcp(detail.notAvailableOverMcp)
    } catch (err) {
      setError(formatApiError(err))
    }
  }

  const editable = status === 'draft' || status === 'rejected'
  const statusHelp: Record<string, string> = {
    draft: 'Add it to a bundle to get it to a team: it is reviewed and published together with the bundle. Or send it for review on its own.',
    rejected: 'Address feedback and submit again.',
    pending_security: 'Waiting for security review (Review queue → Skill packs).',
    approved: 'Approved. It is published when a bundle that uses it goes live, or an admin can publish it now.',
    published: 'Published. Laptops get it through the bundles that include it.',
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <Link href={`/skill-packs/${packId}`} className="text-sm text-zinc-600 underline">
            ← {packName}
          </Link>
          <h1 className="text-2xl font-semibold">
            {packSlug} v{versionNum}
          </h1>
          <p className="text-sm text-zinc-600">
            {source} · {contentHash.slice(0, 20)}…
            {skillName ? (
              <>
                {' · provides '}
                <span className="font-mono">{skillName}</span>
              </>
            ) : null}
          </p>
          <StatusBadge status={status} />
          {statusHelp[status] ? (
            <p className="mt-2 max-w-xl text-sm text-zinc-600">{statusHelp[status]}</p>
          ) : null}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {hasRole('editor') && status !== 'pending_security' && status ? (
            <Link className="btn btn-primary" href={`/bundles/new?skill=${encodeURIComponent(packSlug)}`}>
              Use in a new bundle
            </Link>
          ) : null}
          {hasRole('editor') && editable ? (
            <Button variant="outline" onClick={() => void submitReview()}>
              Review on its own
            </Button>
          ) : null}
          {hasRole('admin') && status === 'approved' ? (
            <Button variant="outline" onClick={() => void publish()}>
              Publish
            </Button>
          ) : null}
        </div>
      </div>

      {message ? <Alert>{message}</Alert> : null}
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {rejectionNote && status === 'rejected' ? (
        <Alert variant="destructive">Rejection: {rejectionNote}</Alert>
      ) : null}
      {slugMismatch && skillName ? (
        <Alert>
          SKILL.md names this skill <span className="font-mono">{skillName}</span> but the pack slug is{' '}
          <span className="font-mono">{packSlug}</span>. Devices install under the slug directory, so
          skills that invoke <span className="font-mono">{skillName}</span> will not find it. Prefer a
          pack whose slug equals the skill name.
        </Alert>
      ) : null}

      {notAvailableOverMcp && status === 'published' ? (
        <Alert>
          <b>Not available over MCP.</b> {notAvailableOverMcp} Laptops with the CheckRail Agent still get this version. To serve it to
          connected AI tools, fix the pack and publish a new version.
        </Alert>
      ) : null}

      {hasRole('security') || hasRole('editor') ? (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">File tree</CardTitle>
            </CardHeader>
            <CardContent>
              {entries.length === 0 ? (
                <p className="text-sm text-zinc-500">No files listed — reload after API restart if import succeeded.</p>
              ) : (
                <ul className="max-h-80 overflow-auto font-mono text-xs">
                  {entries.map((e) => (
                    <li key={e.path} className="flex justify-between gap-4 border-b py-1">
                      <span>{e.path}</span>
                      <span className="text-zinc-500">{e.size}b</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Diff vs previous published</CardTitle>
            </CardHeader>
            <CardContent className="text-sm">
              {diff ? (
                <div className="space-y-2">
                  {diff.added.length > 0 ? (
                    <div>
                      <p className="font-medium text-green-800">Added</p>
                      <pre className="text-xs">{diff.added.join('\n')}</pre>
                    </div>
                  ) : null}
                  {diff.removed.length > 0 ? (
                    <div>
                      <p className="font-medium text-red-800">Removed</p>
                      <pre className="text-xs">{diff.removed.join('\n')}</pre>
                    </div>
                  ) : null}
                  {diff.changed.length > 0 ? (
                    <div>
                      <p className="font-medium text-amber-800">Changed</p>
                      <pre className="text-xs">{diff.changed.join('\n')}</pre>
                    </div>
                  ) : null}
                  {diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0 ? (
                    <p className="text-zinc-500">No diff (first version or identical tree)</p>
                  ) : null}
                </div>
              ) : null}
            </CardContent>
          </Card>
          <div className="lg:col-span-2">
            <SkillPackDependenciesCard
              versionId={vid}
              skillName={skillName}
              dependencies={dependencies}
              unresolvedMentions={unresolvedMentions}
              canImportDependencies={canImportDependencies}
              editable={hasRole('editor') && editable}
              onChange={(next) => {
                setDependencies(next)
                setUnresolvedMentions((prev) => prev.filter((m) => !next.some((d) => d.name === m)))
              }}
            />
          </div>
          {preview ? (
            <Card className="lg:col-span-2">
              <CardHeader>
                <CardTitle className="text-base">SKILL.md preview</CardTitle>
              </CardHeader>
              <CardContent>
                <pre className="max-h-64 overflow-auto rounded bg-zinc-950 p-3 text-xs text-zinc-100">
                  {preview}
                </pre>
              </CardContent>
            </Card>
          ) : null}
        </div>
      ) : (
        <Card>
          <CardContent className="py-8 text-center text-zinc-500">
            Security reviewers see file tree, diff, and SKILL.md preview here.
          </CardContent>
        </Card>
      )}
    </div>
  )
}
