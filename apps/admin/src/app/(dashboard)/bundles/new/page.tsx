'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { apiFetch, ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Alert } from '@/components/ui/alert'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'

const DEFAULT_MANIFEST = `apiVersion: checkrail/v1
kind: Bundle
metadata:
  name: my-bundle
  displayName: My bundle
spec:
  clientTargets: [cursor]
  mcpServers: []
`

export default function NewBundlePage() {
  const router = useRouter()
  const [slug, setSlug] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [description, setDescription] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setLoading(true)
    try {
      const { bundle } = await apiFetch<{ bundle: { id: string } }>('/v1/bundles', {
        method: 'POST',
        body: JSON.stringify({ slug, displayName, description: description || undefined }),
      })
      const { bundleVersion } = await apiFetch<{ bundleVersion: { id: string } }>(
        `/v1/bundles/${bundle.id}/versions`,
        {
          method: 'POST',
          body: JSON.stringify({
            manifest: DEFAULT_MANIFEST.replace('my-bundle', slug || 'my-bundle'),
          }),
        },
      )
      router.push(`/bundles/${bundle.id}/versions/${bundleVersion.id}`)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create bundle')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="mx-auto max-w-lg space-y-6">
      <h1 className="text-2xl font-semibold">New bundle</h1>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Bundle metadata</CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={(e) => void onSubmit(e)} className="space-y-4">
            {error ? <Alert variant="destructive">{error}</Alert> : null}
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="bundle-slug">
                Slug
              </label>
              <Input
                id="bundle-slug"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="eng-baseline"
                pattern="^[a-z0-9][a-z0-9-]*$"
                required
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="bundle-display-name">
                Display name
              </label>
              <Input
                id="bundle-display-name"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                required
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="bundle-description">
                Description
              </label>
              <Textarea
                id="bundle-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            <div className="flex gap-2">
              <Button type="submit" disabled={loading}>
                {loading ? 'Creating…' : 'Create draft'}
              </Button>
              <Button type="button" variant="outline" onClick={() => router.back()}>
                Cancel
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
