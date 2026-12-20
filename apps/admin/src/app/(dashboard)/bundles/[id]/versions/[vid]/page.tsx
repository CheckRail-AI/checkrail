'use client'

import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { parse as parseYaml, stringify } from 'yaml'
import { apiFetch, ApiError } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { formatManifestSummary, summarizeManifest } from '@/lib/bundle-manifest'
import { useSession } from '@/lib/session'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { YamlEditor } from '@/components/yaml-editor'
import type { SkillPackCatalogEntry } from '@/lib/bundle-manifest-completions'

interface AuditLog {
  id: string
  action: string
  createdAt: string
  metadata: Record<string, unknown> | null
}

interface ValidationIssue {
  path: string
  message: string
  code: string
}

interface VersionSummary {
  id: string
  version: number
  status: string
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

export default function BundleVersionPage() {
  const { id: bundleId, vid } = useParams<{ id: string; vid: string }>()
  const router = useRouter()
  const { hasRole } = useSession()
  const [bundleName, setBundleName] = useState('')
  const [bundleSlug, setBundleSlug] = useState('')
  const [bundleArchivedAt, setBundleArchivedAt] = useState<string | null>(null)
  const [allVersions, setAllVersions] = useState<VersionSummary[]>([])
  const [yaml, setYaml] = useState('')
  const [status, setStatus] = useState('')
  const [versionNum, setVersionNum] = useState(0)
  const [previous, setPrevious] = useState<unknown>(null)
  const [reviewRequests, setReviewRequests] = useState<
    { status: string; decisionNote: string | null; createdAt: string }[]
  >([])
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([])
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([])
  const [publishedVersions, setPublishedVersions] = useState<
    { id: string; version: number; bundleVersionId: string }[]
  >([])
  const [assignTeamId, setAssignTeamId] = useState('')
  const [assignAllMembers, setAssignAllMembers] = useState(false)
  const [assignPriority, setAssignPriority] = useState(0)
  const [issues, setIssues] = useState<ValidationIssue[]>([])
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [skillPackCatalog, setSkillPackCatalog] = useState<SkillPackCatalogEntry[]>([])

  const editable = status === 'draft' || status === 'rejected'

  const load = useCallback(async () => {
    const [versionRes, auditRes, teamsRes, bundleRes] = await Promise.all([
      apiFetch<{
        bundleVersion: { manifest: unknown; status: string; version: number }
        bundle: { displayName: string; slug: string; archivedAt: string | null }
        previousVersion: { manifest: unknown } | null
        reviewRequests: typeof reviewRequests
      }>(`/v1/bundle-versions/${vid}`),
      apiFetch<{ auditLogs: AuditLog[] }>(
        `/v1/audit-logs?targetType=bundle_version&targetId=${vid}`,
      ),
      hasRole('admin')
        ? apiFetch<{ teams: { id: string; name: string }[] }>('/v1/teams')
        : Promise.resolve({ teams: [] }),
      apiFetch<{ bundle: { displayName: string; slug: string; archivedAt: string | null; versions: VersionSummary[] } }>(
        `/v1/bundles/${bundleId}`,
      ),
    ])
    setYaml(stringify(versionRes.bundleVersion.manifest))
    setStatus(versionRes.bundleVersion.status)
    setVersionNum(versionRes.bundleVersion.version)
    setPrevious(versionRes.previousVersion?.manifest ?? null)
    setReviewRequests(versionRes.reviewRequests)
    setAuditLogs(auditRes.auditLogs)
    setTeams(teamsRes.teams)
    setBundleName(bundleRes.bundle.displayName)
    setBundleSlug(bundleRes.bundle.slug)
    setBundleArchivedAt(bundleRes.bundle.archivedAt)
    setAllVersions(bundleRes.bundle.versions)
    setPublishedVersions(
      bundleRes.bundle.versions
        .filter((v) => v.status === 'published')
        .map((v) => ({ id: v.id, version: v.version, bundleVersionId: v.id })),
    )
    const rejected = versionRes.reviewRequests.find((r) => r.status === 'rejected')
    if (rejected?.decisionNote) setMessage(`Rejected: ${rejected.decisionNote}`)
  }, [bundleId, vid, hasRole])

  useEffect(() => {
    load().catch((e) => setError(formatApiError(e)))
  }, [load])

  useEffect(() => {
    if (!editable) {
      setSkillPackCatalog([])
      return
    }
    apiFetch<{
      skillPacks: {
        slug: string
        displayName: string
        latestPublishedVersion: number | null
      }[]
    }>('/v1/skill-packs')
      .then((res) =>
        setSkillPackCatalog(
          res.skillPacks.map((p) => ({
            slug: p.slug,
            displayName: p.displayName,
            latestPublishedVersion: p.latestPublishedVersion,
          })),
        ),
      )
      .catch(() => setSkillPackCatalog([]))
  }, [editable])

  useEffect(() => {
    if (!editable) return
    const timer = setTimeout(() => {
      apiFetch<{ valid: boolean; issues: ValidationIssue[] }>('/v1/bundles/validate-manifest', {
        method: 'POST',
        body: JSON.stringify({ manifest: yaml }),
      })
        .then((r) => setIssues(r.issues))
        .catch(() => {
          setIssues([
            {
              path: '/',
              code: 'validation_unavailable',
              message: 'Could not validate manifest — check your connection and try again',
            },
          ])
        })
    }, 300)
    return () => clearTimeout(timer)
  }, [yaml, editable])

  const currentManifest = useMemo(() => {
    try {
      return parseYaml(yaml)
    } catch {
      return null
    }
  }, [yaml])

  const summary = useMemo(
    () => (currentManifest ? summarizeManifest(currentManifest) : null),
    [currentManifest],
  )

  const diff = useMemo(
    () => (previous && currentManifest ? diffManifests(previous, currentManifest) : []),
    [previous, currentManifest],
  )
  const riskLabels = useMemo(
    () => (previous && currentManifest ? computeRiskLabels(previous, currentManifest) : []),
    [previous, currentManifest],
  )

  async function persistManifest(): Promise<void> {
    await apiFetch(`/v1/bundle-versions/${vid}`, {
      method: 'PATCH',
      body: JSON.stringify({ manifest: yaml }),
    })
  }

  async function save() {
    if (!editable) return
    setSaving(true)
    setError(null)
    setMessage(null)
    try {
      await persistManifest()
      setMessage('Saved')
      if (status === 'rejected') setStatus('draft')
      await load()
    } catch (err) {
      if (err instanceof ApiError && err.body && typeof err.body === 'object' && 'issues' in err.body) {
        setIssues((err.body as { issues: ValidationIssue[] }).issues)
      }
      setError(formatApiError(err))
    } finally {
      setSaving(false)
    }
  }

  async function submitReview() {
    if (!editable || issues.length > 0) return
    setError(null)
    setSaving(true)
    try {
      await persistManifest()
      await apiFetch('/v1/review-requests', {
        method: 'POST',
        body: JSON.stringify({ bundleVersionId: vid }),
      })
      setMessage('Submitted for security review')
      setStatus('pending_security')
    } catch (err) {
      if (err instanceof ApiError && err.body && typeof err.body === 'object' && 'issues' in err.body) {
        setIssues((err.body as { issues: ValidationIssue[] }).issues)
      }
      setError(formatApiError(err))
    } finally {
      setSaving(false)
    }
  }

  async function publish() {
    setError(null)
    try {
      await apiFetch(`/v1/bundle-versions/${vid}/publish`, { method: 'POST' })
      setMessage('Published, with the approved skill packs it uses. Assign this version to push it to devices.')
      setStatus('published')
      await load()
    } catch (e) {
      setError(formatApiError(e))
    }
  }

  async function assignVersion(targetVersionId: string) {
    setError(null)
    try {
      if (assignAllMembers) {
        await apiFetch('/v1/sync-assignments', {
          method: 'POST',
          body: JSON.stringify({
            bundleVersionId: targetVersionId,
            targetType: 'all_members',
            priority: assignPriority,
          }),
        })
      } else if (assignTeamId) {
        await apiFetch('/v1/sync-assignments', {
          method: 'POST',
          body: JSON.stringify({
            bundleVersionId: targetVersionId,
            targetType: 'team',
            targetId: assignTeamId,
            priority: assignPriority,
          }),
        })
      } else {
        setError('Select a team or all members')
        return
      }
      setMessage('Assignment created')
    } catch (e) {
      setError(formatApiError(e))
    }
  }

  const latestRejection = reviewRequests.find((r) => r.status === 'rejected')
  const latestVersion = allVersions[0]
  const canCreateNewVersion = latestVersion?.status === 'published' && latestVersion.id === vid

  async function createNewVersion() {
    if (!canCreateNewVersion || !currentManifest) return
    setSaving(true)
    setError(null)
    try {
      const { bundleVersion } = await apiFetch<{ bundleVersion: { id: string } }>(
        `/v1/bundles/${bundleId}/versions`,
        {
          method: 'POST',
          body: JSON.stringify({ manifest: currentManifest }),
        },
      )
      router.push(`/bundles/${bundleId}/versions/${bundleVersion.id}`)
    } catch (e) {
      setError(formatApiError(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link href={`/bundles/${bundleId}`} className="text-sm text-zinc-600 underline">
            ← {bundleName}
          </Link>
          <h1 className="text-2xl font-semibold">
            {bundleName} · v{versionNum}
          </h1>
          <p className="font-mono text-sm text-zinc-600">{bundleSlug}</p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <StatusBadge status={status} />
            {summary ? (
              <span className="text-sm text-zinc-600">{formatManifestSummary(summary)}</span>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {hasRole('admin') && status === 'approved' ? (
            <Button onClick={() => void publish()}>Publish</Button>
          ) : null}
          {canCreateNewVersion && hasRole('editor') ? (
            <Button variant="secondary" onClick={() => void createNewVersion()} disabled={saving}>
              New version
            </Button>
          ) : null}
        </div>
      </div>

      {allVersions.length > 1 ? (
        <div className="flex flex-wrap gap-2">
          {allVersions.map((v) => (
            <Link
              key={v.id}
              href={`/bundles/${bundleId}/versions/${v.id}`}
              className={`rounded-md border px-3 py-1 text-sm transition-colors ${
                v.id === vid
                  ? 'border-zinc-900 bg-zinc-900 text-zinc-50 dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950'
                  : 'border-zinc-200 text-zinc-600 hover:bg-zinc-50 dark:border-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-900 dark:hover:text-zinc-100'
              }`}
            >
              v{v.version} · {v.status}
            </Link>
          ))}
        </div>
      ) : null}

      {message ? <Alert>{message}</Alert> : null}
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {latestRejection?.decisionNote && status !== 'draft' ? (
        <Alert variant="destructive">Rejection: {latestRejection.decisionNote}</Alert>
      ) : null}

      {editable ? (
        <div className="grid gap-6 lg:grid-cols-[1fr_280px]">
          <div className="space-y-3">
            <YamlEditor
              value={yaml}
              onChange={setYaml}
              skillPackCatalog={skillPackCatalog}
            />
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void save()} disabled={saving || issues.length > 0}>
                Save draft
              </Button>
              <Button
                variant="secondary"
                onClick={() => void submitReview()}
                disabled={saving || issues.length > 0}
              >
                Submit for security review
              </Button>
            </div>
          </div>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Validation</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              {issues.length === 0 ? (
                <p className="text-green-700">Manifest is valid</p>
              ) : (
                issues.map((issue, i) => (
                  <div key={i} className="rounded border border-red-100 bg-red-50 p-2">
                    <p className="font-mono text-xs text-red-700">{issue.path || '/'}</p>
                    <p className="text-red-800">{issue.message}</p>
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        </div>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Manifest</CardTitle>
          </CardHeader>
          <CardContent>
            <YamlEditor value={yaml} readOnly />
          </CardContent>
        </Card>
      )}

      {hasRole('admin') && status === 'published' ? (
        bundleArchivedAt ? (
          <Alert>
            This bundle is archived.{' '}
            <Link href={`/bundles/${bundleId}`} className="underline">
              Restore it from the bundle page
            </Link>{' '}
            before assigning to teams.
          </Alert>
        ) : (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Assign to members</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm text-zinc-600">
              Devices download skill packs referenced in this manifest on next sync. Roll back by
              assigning an older published version, then remove the newer assignment from{' '}
              <Link href="/assignments" className="underline">
                Assignments
              </Link>
              .
            </p>
            <div className="flex flex-wrap gap-4">
              <label className="flex flex-col gap-1 text-sm">
                Version to assign
                <select
                  className="rounded border px-3 py-2"
                  defaultValue={vid}
                  id="assign-version-select"
                >
                  {publishedVersions.map((v) => (
                    <option key={v.id} value={v.id}>
                      v{v.version}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-sm">
                Team
                <select
                  className="rounded border px-3 py-2"
                  value={assignTeamId}
                  onChange={(e) => setAssignTeamId(e.target.value)}
                  disabled={assignAllMembers}
                >
                  <option value="">Select team…</option>
                  {teams.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-2 self-end pb-2 text-sm">
                <input
                  type="checkbox"
                  checked={assignAllMembers}
                  onChange={(e) => setAssignAllMembers(e.target.checked)}
                />
                All members
              </label>
              <label className="flex flex-col gap-1 text-sm">
                Priority
                <input
                  type="number"
                  className="w-24 rounded border px-3 py-2"
                  value={assignPriority}
                  onChange={(e) => setAssignPriority(Number(e.target.value))}
                />
              </label>
              <Button
                className="self-end"
                onClick={() => {
                  const select = document.getElementById(
                    'assign-version-select',
                  ) as HTMLSelectElement | null
                  const versionId = select?.value ?? vid
                  void assignVersion(versionId)
                }}
              >
                Assign
              </Button>
            </div>
          </CardContent>
        </Card>
        )
      ) : null}

      {hasRole('admin') && status === 'approved' ? (
        <Alert>
          Approved and ready to publish. Publishing also publishes the approved skill packs this
          version references, so devices get everything it needs.
        </Alert>
      ) : null}

      {status === 'pending_security' ? (
        <Alert>
          Awaiting security review —{' '}
          <Link href="/review" className="underline">
            Review queue
          </Link>
        </Alert>
      ) : null}

      {status === 'approved' && hasRole('editor') && !hasRole('admin') ? (
        <Alert>An admin must publish this version before it can be assigned.</Alert>
      ) : null}

      {riskLabels.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Risk labels</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2 text-sm text-amber-800">
            {riskLabels.map((label) => (
              <span key={label} className="rounded-full bg-amber-100 px-2.5 py-0.5">
                {label}
              </span>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {previous ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Diff vs previous version</CardTitle>
          </CardHeader>
          <CardContent>
            <pre className="max-h-[480px] overflow-auto rounded bg-zinc-950 p-3 text-xs text-zinc-100">
              {diff.join('\n')}
            </pre>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Audit trail</CardTitle>
        </CardHeader>
        <CardContent>
          {auditLogs.length === 0 ? (
            <p className="text-sm text-zinc-500">No audit events yet</p>
          ) : (
            <ul className="space-y-2 text-sm">
              {auditLogs.map((log) => (
                <li key={log.id} className="flex justify-between border-b border-zinc-100 py-2">
                  <span>{log.action}</span>
                  <span className="text-zinc-500">{new Date(log.createdAt).toLocaleString()}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
