'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { apiFetch } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { suggestSlug, validateSlug } from '@/lib/skill-pack-slug'
import { SkillPackIngestPanel } from '@/components/skill-pack-ingest-panel'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Alert } from '@/components/ui/alert'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'

export default function NewSkillPackPage() {
  const router = useRouter()
  const [slug, setSlug] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [description, setDescription] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [step, setStep] = useState<'meta' | 'ingest'>('meta')
  const [packId, setPackId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const slugError = validateSlug(slug)

  function onDisplayNameChange(value: string) {
    setDisplayName(value)
    if (!slugTouched) setSlug(suggestSlug(value))
  }

  async function createCatalogEntry(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    const validation = validateSlug(slug)
    if (validation) {
      setError(validation)
      return
    }
    setLoading(true)
    try {
      const { skillPack } = await apiFetch<{ skillPack: { id: string } }>('/v1/skill-packs', {
        method: 'POST',
        body: JSON.stringify({ slug, displayName, description: description || undefined }),
      })
      setPackId(skillPack.id)
      setStep('ingest')
    } catch (err) {
      setError(formatApiError(err))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">New skill pack</h1>
        <p className="mt-1 text-sm text-zinc-600">
          Step {step === 'meta' ? '1' : '2'} of 2 —{' '}
          {step === 'meta' ? 'catalog metadata' : 'import first version'}
        </p>
      </div>

      {step === 'meta' ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Catalog entry</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={(e) => void createCatalogEntry(e)} className="space-y-4">
              {error ? <Alert variant="destructive">{error}</Alert> : null}
              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="sp-name">
                  Display name
                </label>
                <Input
                  id="sp-name"
                  value={displayName}
                  onChange={(e) => onDisplayNameChange(e.target.value)}
                  placeholder="PR review assistant"
                  required
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="sp-slug">
                  Slug (bundle reference id)
                </label>
                <Input
                  id="sp-slug"
                  value={slug}
                  onChange={(e) => {
                    setSlugTouched(true)
                    setSlug(e.target.value)
                  }}
                  placeholder="pr-review"
                  aria-invalid={slugError ? true : undefined}
                  required
                />
                <p className="text-xs text-zinc-500">
                  Lowercase letters, numbers, and dashes only. Referenced in bundles as{' '}
                  <code className="rounded bg-zinc-100 dark:bg-zinc-800 dark:text-zinc-300 px-1">{slug || 'your-slug'}@1</code>. Not the
                  same as a registry <code className="rounded bg-zinc-100 dark:bg-zinc-800 dark:text-zinc-300 px-1">owner/repo</code>{' '}
                  coordinate.
                </p>
                {slug && slugError ? <p className="text-xs text-red-600">{slugError}</p> : null}
                {displayName && !slugTouched ? (
                  <button
                    type="button"
                    className="text-xs text-zinc-600 underline"
                    onClick={() => setSlug(suggestSlug(displayName))}
                  >
                    Use suggested slug: {suggestSlug(displayName)}
                  </button>
                ) : null}
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="sp-desc">
                  Description
                </label>
                <Textarea
                  id="sp-desc"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="What this skill pack does for employees"
                  rows={3}
                />
              </div>
              <div className="flex gap-2">
                <Button type="submit" disabled={loading || !!slugError}>
                  {loading ? 'Creating…' : 'Continue to import'}
                </Button>
                <Button type="button" variant="outline" onClick={() => router.back()}>
                  Cancel
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      ) : (
        packId && (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Import version 1</CardTitle>
              </CardHeader>
              <CardContent>
                <dl className="mb-4 grid grid-cols-2 gap-2 rounded-lg bg-zinc-50 p-3 text-sm">
                  <dt className="text-zinc-500">Slug</dt>
                  <dd className="font-mono">{slug}</dd>
                  <dt className="text-zinc-500">Display name</dt>
                  <dd>{displayName}</dd>
                </dl>
                <SkillPackIngestPanel
                  packId={packId}
                  onSuccess={(versionId) =>
                    router.push(`/skill-packs/${packId}/versions/${versionId}`)
                  }
                />
              </CardContent>
            </Card>
            <Button type="button" variant="ghost" onClick={() => router.push(`/skill-packs/${packId}`)}>
              Skip import — open catalog entry
            </Button>
          </>
        )
      )}
    </div>
  )
}
