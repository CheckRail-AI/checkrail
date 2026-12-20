'use client'

import Link from 'next/link'
import { useState } from 'react'
import { apiFetch } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'

export interface DependencyStatus {
  name: string
  status: 'published' | 'unpublished' | 'missing'
  skillPackId: string | null
  slug: string | null
  latestPublishedVersion: number | null
}

export interface ImportedDependency {
  name: string
  skillPackId: string
  slug: string
  skillPackVersionId: string
  version: number
  reused: boolean
  packCreated: boolean
}

interface Props {
  versionId: string
  skillName: string | null
  dependencies: DependencyStatus[]
  unresolvedMentions: string[]
  canImportDependencies: boolean
  /** Editors on draft/rejected versions may edit the list and import missing deps. */
  editable: boolean
  onChange?: (next: DependencyStatus[]) => void
}

const STATUS_LABEL: Record<DependencyStatus['status'], { text: string; className: string }> = {
  published: { text: 'published', className: 'bg-green-100 text-green-800' },
  unpublished: { text: 'in catalog, not published', className: 'bg-amber-100 text-amber-800' },
  missing: { text: 'missing from catalog', className: 'bg-red-100 text-red-800' },
}

/** Dependencies card (ADR-0016): shared by the version page and the review page. */
export function SkillPackDependenciesCard({
  versionId,
  skillName,
  dependencies,
  unresolvedMentions,
  canImportDependencies,
  editable,
  onChange,
}: Props) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [imported, setImported] = useState<ImportedDependency[] | null>(null)
  const [unresolved, setUnresolved] = useState<string[]>([])
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')

  const missing = dependencies.filter((d) => d.status === 'missing')

  async function importMissing() {
    setBusy(true)
    setError(null)
    try {
      const res = await apiFetch<{
        imported: ImportedDependency[]
        unresolved: string[]
        dependencies: DependencyStatus[]
      }>(`/v1/skill-pack-versions/${versionId}/import-dependencies`, { method: 'POST' })
      setImported(res.imported)
      setUnresolved(res.unresolved)
      onChange?.(res.dependencies)
    } catch (err) {
      setError(formatApiError(err))
    } finally {
      setBusy(false)
    }
  }

  async function saveList() {
    setBusy(true)
    setError(null)
    try {
      const names = draft
        .split(/[\s,]+/)
        .map((s) => s.trim().replace(/^\//, ''))
        .filter(Boolean)
      const res = await apiFetch<{ dependencies: DependencyStatus[] }>(
        `/v1/skill-pack-versions/${versionId}`,
        { method: 'PATCH', body: JSON.stringify({ dependencies: names }) },
      )
      onChange?.(res.dependencies)
      setEditing(false)
    } catch (err) {
      setError(formatApiError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Dependencies</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-xs text-zinc-500">
          Skills this version invokes from <code className="rounded bg-zinc-100 px-1">SKILL.md</code>.
          Provides <span className="font-mono">{skillName ?? '—'}</span>. A bundle must reference every
          dependency alongside this pack.
        </p>
        {error ? <Alert variant="destructive">{error}</Alert> : null}

        {dependencies.length === 0 && unresolvedMentions.length === 0 ? (
          <p className="text-zinc-500">No dependencies detected.</p>
        ) : null}

        {dependencies.length > 0 ? (
          <ul className="divide-y rounded border">
            {dependencies.map((d) => {
              const label = STATUS_LABEL[d.status]
              return (
                <li key={d.name} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="font-mono">{d.name}</span>
                  <span className="flex items-center gap-2">
                    {d.skillPackId ? (
                      <Link href={`/skill-packs/${d.skillPackId}`} className="text-xs underline">
                        {d.slug}
                        {d.latestPublishedVersion ? `@${d.latestPublishedVersion}` : ''}
                      </Link>
                    ) : null}
                    <span className={`rounded px-2 py-0.5 text-xs ${label.className}`}>{label.text}</span>
                  </span>
                </li>
              )
            })}
          </ul>
        ) : null}

        {unresolvedMentions.length > 0 ? (
          <p className="text-xs text-amber-800">
            Also mentions {unresolvedMentions.map((m) => <code key={m} className="mr-1 rounded bg-amber-50 px-1">{m}</code>)}
            — not found in the import source or this catalog, so not tracked as a dependency.
          </p>
        ) : null}

        {editable ? (
          <div className="flex flex-wrap gap-2 pt-1">
            {canImportDependencies && (missing.length > 0 || unresolvedMentions.length > 0) ? (
              <Button type="button" size="sm" disabled={busy} onClick={() => void importMissing()}>
                {busy ? 'Importing…' : 'Import missing dependencies'}
              </Button>
            ) : null}
            {!editing ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setDraft(dependencies.map((d) => d.name).join(', '))
                  setEditing(true)
                }}
              >
                Edit list
              </Button>
            ) : null}
          </div>
        ) : null}

        {editing ? (
          <div className="space-y-2">
            <Input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="grilling, domain-modeling"
              aria-label="Dependency skill names"
            />
            <div className="flex gap-2">
              <Button type="button" size="sm" disabled={busy} onClick={() => void saveList()}>
                Save
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : null}

        {!canImportDependencies && missing.length > 0 && editable ? (
          <p className="text-xs text-zinc-500">
            Uploaded packs have no source repository — upload each missing dependency as its own
            skill pack (slug = skill name).
          </p>
        ) : null}

        {imported ? (
          <Alert>
            {imported.length === 0 ? (
              <p>Nothing to import — every dependency is already in the catalog.</p>
            ) : (
              <>
                <p className="font-medium">Imported as draft versions (each needs review + publish):</p>
                <ul className="mt-1 list-disc pl-5">
                  {imported.map((i) => (
                    <li key={i.skillPackVersionId}>
                      <Link
                        href={`/skill-packs/${i.skillPackId}/versions/${i.skillPackVersionId}`}
                        className="font-mono underline"
                      >
                        {i.slug}@{i.version}
                      </Link>{' '}
                      {i.reused ? '(existing version reused)' : i.packCreated ? '(new skill pack)' : ''}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {unresolved.length > 0 ? (
              <p className="mt-2 text-xs">
                Not found in the source repository: {unresolved.join(', ')}
              </p>
            ) : null}
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  )
}
