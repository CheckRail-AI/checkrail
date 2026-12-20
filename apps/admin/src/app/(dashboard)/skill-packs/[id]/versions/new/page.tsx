'use client'

import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { useSession } from '@/lib/session'
import { SkillPackIngestPanel } from '@/components/skill-pack-ingest-panel'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'

export default function NewSkillPackVersionPage() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const { hasRole } = useSession()
  const [pack, setPack] = useState<{
    slug: string
    displayName: string
    versions: { version: number }[]
  } | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!hasRole('editor')) {
      router.replace('/')
      return
    }
    apiFetch<{
      skillPack: { slug: string; displayName: string; versions: { version: number }[] }
    }>(`/v1/skill-packs/${id}`)
      .then((d) => setPack(d.skillPack))
      .catch((e) => setError(formatApiError(e)))
  }, [hasRole, id, router])

  if (!pack) return <p className="text-zinc-500">{error ?? 'Loading…'}</p>

  const nextVersion = (pack.versions[0]?.version ?? 0) + 1

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <Link href={`/skill-packs/${id}`} className="text-sm text-zinc-600 underline">
          ← {pack.displayName}
        </Link>
        <h1 className="text-2xl font-semibold">New version</h1>
        <p className="mt-1 text-sm text-zinc-600">
          Import draft v{nextVersion} for <span className="font-mono">{pack.slug}</span>
        </p>
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Import source</CardTitle>
        </CardHeader>
        <CardContent>
          <SkillPackIngestPanel
            packId={id}
            onSuccess={(versionId) => router.push(`/skill-packs/${id}/versions/${versionId}`)}
          />
        </CardContent>
      </Card>
    </div>
  )
}
