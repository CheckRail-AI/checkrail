'use client'

import Link from 'next/link'
import { useParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { stringify } from 'yaml'
import { liveVersionOf, phaseOfStatus, PHASE, type Manifest, type Rollout, type VersionRow } from '@/components/bundles/bundle'
import { BundleComposer } from '@/components/bundles/composer'
import { YamlEditor } from '@/components/yaml-editor'
import { apiFetch } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { useSession } from '@/lib/session'

interface AuditLog {
  id: string
  action: string
  createdAt: string
}
interface Loaded {
  version: { id: string; version: number; status: string; manifest: Manifest }
  bundle: {
    id: string
    slug: string
    displayName: string
    description: string | null
    archivedAt: string | null
    rollout: Rollout
    assignments: { bundleVersionId: string }[]
    versions: (VersionRow & { manifest: Manifest })[]
  }
  previous: unknown
  /** The note it was last sent back with, while nobody has sent it again. */
  sentBack: string | null
}

function diffManifests(prev: unknown, next: unknown): string[] {
  const lines: string[] = []
  const prevJson = JSON.stringify(prev, null, 2)
  const nextJson = JSON.stringify(next, null, 2)
  if (prevJson === nextJson) return ['No changes from previous version']
  const prevLines = prevJson.split('\n')
  const nextLines = nextJson.split('\n')
  const max = Math.max(prevLines.length, nextLines.length)
  for (let i = 0; i < max; i++) {
    const a = prevLines[i]
    const b = nextLines[i]
    if (a !== b) {
      if (a) lines.push(`- ${a}`)
      if (b) lines.push(`+ ${b}`)
    }
  }
  return lines.slice(0, 80)
}

function computeRiskLabels(prev: unknown, next: unknown): string[] {
  const labels: string[] = []
  type Entry = { id?: string; connectorRef?: string; env?: Record<string, string> }
  const prevSpec = (prev as { spec?: { mcpServers?: Entry[] } })?.spec
  const nextSpec = (next as { spec?: { mcpServers?: Entry[] } })?.spec
  const prevIds = new Set(
    (prevSpec?.mcpServers ?? []).map((s) => s?.id ?? s?.connectorRef).filter((id): id is string => Boolean(id)),
  )
  const prevEnvKeys = new Set(
    (prevSpec?.mcpServers ?? [])
      .filter((s): s is NonNullable<typeof s> => Boolean(s?.id))
      .flatMap((s) => Object.keys(s.env ?? {})),
  )
  for (const server of nextSpec?.mcpServers ?? []) {
    if (server?.connectorRef && !prevIds.has(server.connectorRef)) labels.push(`references connector: ${server.connectorRef}`)
    if (!server?.id) continue
    if (!prevIds.has(server.id)) labels.push(`new MCP: ${server.id}`)
    for (const key of Object.keys(server.env ?? {})) {
      if (!prevEnvKeys.has(key)) labels.push(`new env var: ${key}`)
    }
  }
  const prevRefs = new Set(
    ((prev as { spec?: { skillPackRefs?: { skillPackId: string }[] } })?.spec?.skillPackRefs ?? [])
      .map((r) => r?.skillPackId)
      .filter((id): id is string => Boolean(id)),
  )
  for (const ref of (next as { spec?: { skillPackRefs?: { skillPackId: string }[] } })?.spec
    ?.skillPackRefs ?? []) {
    if (!ref?.skillPackId) continue
    if (!prevRefs.has(ref.skillPackId)) labels.push(`new skill pack: ${ref.skillPackId}`)
  }
  return labels
}

/** One version of a Bundle: the composer while it can still change, a record of what it holds afterwards. */
export default function BundleVersionPage() {
  const { id: bundleId, vid } = useParams<{ id: string; vid: string }>()
  const { hasRole, loading } = useSession()
  const [data, setData] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let stale = false
    setData(null)
    Promise.all([
      apiFetch<{
        bundleVersion: Loaded['version']
        previousVersion: { manifest: unknown } | null
        reviewRequests: { status: string; decisionNote: string | null }[]
      }>(`/v1/bundle-versions/${vid}`),
      apiFetch<{ bundle: Loaded['bundle'] }>(`/v1/bundles/${bundleId}`),
    ])
      .then(([v, b]) => {
        if (stale) return
        const last = v.reviewRequests[0]
        setData({
          version: v.bundleVersion,
          bundle: b.bundle,
          previous: v.previousVersion?.manifest ?? null,
          sentBack: last?.status === 'rejected' ? (last.decisionNote ?? 'No note was left.') : null,
        })
      })
      .catch((e) => !stale && setError(formatApiError(e)))
    return () => {
      stale = true
    }
  }, [bundleId, vid])

  if (!data || loading) return <p className="text-muted-foreground">{error ?? 'Loading…'}</p>
  const { version, bundle } = data
  const open = version.status === 'draft' || version.status === 'rejected'
  if (open && !bundle.archivedAt && hasRole('editor')) {
    return <BundleComposer key={vid} draft={{ bundle, version, live: liveVersionOf(bundle), sentBack: data.sentBack }} />
  }
  return <VersionRecord data={data} live={bundle.assignments.some((a) => a.bundleVersionId === vid)} />
}

function VersionRecord({ data: { version, bundle, previous }, live }: { data: Loaded; live: boolean }) {
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([])
  useEffect(() => {
    apiFetch<{ auditLogs: AuditLog[] }>(`/v1/audit-logs?targetType=bundle_version&targetId=${version.id}`)
      .then((r) => setAuditLogs(r.auditLogs))
      .catch(() => undefined)
  }, [version.id])
  const riskLabels = previous ? computeRiskLabels(previous, version.manifest) : []
  const badge = live ? PHASE.live : version.status === 'published' ? { label: 'Not live', cls: 'badge' } : PHASE[phaseOfStatus(version.status)]

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <Link href={`/bundles/${bundle.id}`} className="text-[13px] no-underline">
          ← {bundle.displayName}
        </Link>
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="m-0 text-[28px] leading-9 font-semibold">
            {bundle.displayName} · v{version.version}
          </h1>
          <span className={badge.cls}>{badge.label}</span>
        </div>
        <p className="m-0 text-muted-foreground">
          What this version holds. To put a version live, change who has it, or edit it, go to <Link href={`/bundles/${bundle.id}`}>the bundle</Link>.
        </p>
      </div>
      <section className="card flex min-w-0 flex-col gap-3 px-5 py-[18px]">
        <span className="kicker">Manifest</span>
        <YamlEditor value={stringify(version.manifest)} readOnly />
      </section>
      {previous ? (
        <section className="card flex min-w-0 flex-col gap-3 px-5 py-[18px]">
          <span className="kicker">Changes from the version before</span>
          {riskLabels.length ? (
            <div className="flex flex-wrap gap-2">
              {riskLabels.map((label) => (
                <span key={label} className="badge b-key">
                  {label}
                </span>
              ))}
            </div>
          ) : null}
          <pre className="mono m-0 max-h-[480px] overflow-auto rounded-[10px] border border-border bg-background p-4 text-xs leading-[19px]">
            {diffManifests(previous, version.manifest).join('\n')}
          </pre>
        </section>
      ) : null}
      <section className="card flex flex-col px-5 py-[18px]">
        <span className="kicker pb-1">Audit trail</span>
        {auditLogs.length === 0 ? <span className="py-3 text-muted-foreground">Nothing recorded yet.</span> : null}
        {auditLogs.map((log) => (
          <div key={log.id} className="kv">
            <span className="mono text-[13px]">{log.action}</span>
            <span className="text-muted-foreground">{new Date(log.createdAt).toLocaleString()}</span>
          </div>
        ))}
      </section>
    </>
  )
}
