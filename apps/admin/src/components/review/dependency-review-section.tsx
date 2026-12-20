'use client'

import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { StatusBadge } from '@/components/status-badge'
import { RiskReportPanel, type RiskReport } from '@/components/review/risk-report-panel'

export interface DependencyReviewRow {
  id: string
  status: string
  severity: RiskReport['severity'] | null
  skillPack: { displayName: string; slug: string } | null
  skillPackVersion: { id: string; version: number; status: string } | null
}

interface TreeEntry {
  path: string
  size: number
}

/**
 * One dependency reviewed together with its parent (task 19): its own deterministic risk
 * report, file tree and SKILL.md, so the reviewer sees the whole group before one
 * decision covers it.
 */
export function DependencyReviewSection({
  review,
  parentStatus,
  label = 'Dependency reviewed together',
}: {
  review: DependencyReviewRow
  parentStatus: string
  label?: string
}) {
  const [report, setReport] = useState<RiskReport | null>(null)
  const [frozen, setFrozen] = useState(false)
  const [reportError, setReportError] = useState<string | null>(null)
  const [entries, setEntries] = useState<TreeEntry[]>([])
  const [preview, setPreview] = useState<string | null>(null)
  const [open, setOpen] = useState(true)

  const versionId = review.skillPackVersion?.id

  useEffect(() => {
    apiFetch<{ riskReport: RiskReport; frozen: boolean }>(`/v1/review-requests/${review.id}/risk-report`)
      .then((r) => {
        setReport(r.riskReport)
        setFrozen(r.frozen)
      })
      .catch((e) => setReportError(formatApiError(e)))
    if (!versionId) return
    apiFetch<{ entries: TreeEntry[] }>(`/v1/skill-pack-versions/${versionId}/tree`)
      .then((t) => setEntries(t.entries))
      .catch(() => null)
    apiFetch<{ preview: string }>(`/v1/skill-pack-versions/${versionId}/preview`)
      .then((p) => setPreview(p.preview))
      .catch(() => null)
  }, [review.id, versionId])

  const title = `${review.skillPack?.displayName ?? review.skillPack?.slug ?? 'dependency'} v${review.skillPackVersion?.version ?? '?'}`

  return (
    <section className="space-y-4 rounded-lg border border-dashed p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-xs uppercase tracking-wide text-zinc-500">{label}</p>
          <h2 className="text-lg font-semibold">
            {title}{' '}
            <span className="font-mono text-sm font-normal text-zinc-500">{review.skillPack?.slug}</span>
          </h2>
        </div>
        <div className="flex items-center gap-2">
          <StatusBadge status={review.status} />
          <button
            type="button"
            className="text-xs underline"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
          >
            {open ? 'Collapse' : 'Expand'}
          </button>
        </div>
      </div>
      {parentStatus === 'pending' ? (
        <p className="text-xs text-zinc-600">
          Decided with the main request: approving or rejecting above applies to this version too.
        </p>
      ) : null}

      {open ? (
        <div className="space-y-4">
          <RiskReportPanel report={report} frozen={frozen} error={reportError} />
          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">File tree</CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="max-h-60 overflow-auto font-mono text-xs">
                  {entries.map((e) => (
                    <li key={e.path} className="flex justify-between gap-4 border-b py-1">
                      <span>{e.path}</span>
                      <span className="text-zinc-500">{e.size}b</span>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="text-base">SKILL.md</CardTitle>
              </CardHeader>
              <CardContent>
                <pre className="max-h-60 overflow-auto rounded bg-zinc-950 p-3 text-xs text-zinc-100">
                  {preview ?? '—'}
                </pre>
              </CardContent>
            </Card>
          </div>
        </div>
      ) : null}
    </section>
  )
}
