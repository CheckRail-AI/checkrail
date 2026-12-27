'use client'

import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import { stringify } from 'yaml'
import { isNobody, reach, whoShort, whoText } from '@/components/audience-picker'
import { goLive, type Rollout } from '@/components/bundles/bundle'
import { apiFetch, ApiError } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { useRbacGuard } from '@/lib/use-rbac-guard'
import { useSession } from '@/lib/session'
import { StatusBadge } from '@/components/status-badge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Alert } from '@/components/ui/alert'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { YamlEditor } from '@/components/yaml-editor'
import { RiskReportPanel, type RiskReport } from '@/components/review/risk-report-panel'
import { AiRiskPanel, type AiRisk } from '@/components/review/ai-risk-panel'
import { SkillPackDependenciesCard, type DependencyStatus } from '@/components/skill-pack-dependencies'
import { DependencyReviewSection, type DependencyReviewRow } from '@/components/review/dependency-review-section'

interface ReviewDetail {
  id: string
  status: string
  artifactType: string
  submittedByMemberId: string
  decidedByMemberId: string | null
  bundleVersionId: string | null
  skillPackVersionId: string | null
  bundle: { displayName: string } | null
  bundleVersion: { version: number } | null
  skillPack: { displayName: string; slug: string; id: string } | null
  skillPackVersion: { id: string; version: number } | null
  connector?: { slug: string; name: string; status: string; url: string } | null
  parentReviewRequestId?: string | null
  dependencyReviews?: DependencyReviewRow[]
}

interface TreeEntry {
  path: string
  size: number
}

export default function ReviewDetailPage() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const { allowed } = useRbacGuard('security')
  const { me, hasRole } = useSession()
  const memberId = me?.member?.id
  // Only asked when you submitted this yourself: may you decide it alone (ADR-0014 addendum)?
  const [soloReviewer, setSoloReviewer] = useState(false)
  const [review, setReview] = useState<ReviewDetail | null>(null)
  const [yaml, setYaml] = useState('')
  const [entries, setEntries] = useState<TreeEntry[]>([])
  const [preview, setPreview] = useState<string | null>(null)
  const [diff, setDiff] = useState<{ added: string[]; removed: string[]; changed: string[] } | null>(
    null,
  )
  const [riskReport, setRiskReport] = useState<RiskReport | null>(null)
  const [deps, setDeps] = useState<{
    skillName: string | null
    dependencies: DependencyStatus[]
    unresolvedMentions: string[]
  } | null>(null)
  const [aiRisk, setAiRisk] = useState<AiRisk | null>(null)
  const [riskFrozen, setRiskFrozen] = useState(false)
  const [riskError, setRiskError] = useState<string | null>(null)
  /** Who the bundle under review is for, and where it lives. */
  const [bundle, setBundle] = useState<{ id: string; rollout: Rollout } | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    if (!allowed) return
    async function load() {
      const list = await apiFetch<{ reviewRequests: ReviewDetail[]; soloReviewer: boolean }>(
        '/v1/review-requests?status=all&includeChildren=1',
      )
      const row = list.reviewRequests.find((r) => r.id === id)
      if (!row) throw new Error('Review request not found')
      setReview(row)
      setSoloReviewer(list.soloReviewer)

      // Risk report first: it is the primary panel and must not wait on artifact loading.
      apiFetch<{ riskReport: RiskReport; frozen: boolean; aiRisk: AiRisk | null }>(
        `/v1/review-requests/${id}/risk-report`,
      )
        .then((r) => {
          setRiskReport(r.riskReport)
          setAiRisk(r.aiRisk)
          setRiskFrozen(r.frozen)
          // Deep link from an Agent Client (task 14): land on the report. No token in the URL.
          if (new URLSearchParams(window.location.search).get('from') === 'mcp') {
            requestAnimationFrame(() =>
              document.getElementById('risk-report')?.scrollIntoView({ block: 'start' }),
            )
          }
        })
        .catch((e) => setRiskError(formatApiError(e)))

      if (row.artifactType === 'skill_pack' && row.skillPackVersionId) {
        const [tree, diffRes, skillPreview, detail] = await Promise.all([
          apiFetch<{ entries: TreeEntry[] }>(`/v1/skill-pack-versions/${row.skillPackVersionId}/tree`),
          apiFetch<{
            diff: { added: string[]; removed: string[]; changed: string[] }
          }>(`/v1/skill-pack-versions/${row.skillPackVersionId}/diff`),
          apiFetch<{ preview: string }>(
            `/v1/skill-pack-versions/${row.skillPackVersionId}/preview`,
          ).catch(() => null),
          apiFetch<{
            skillName: string | null
            dependencies: DependencyStatus[]
            unresolvedMentions: string[]
          }>(`/v1/skill-pack-versions/${row.skillPackVersionId}`).catch(() => null),
        ])
        setEntries(tree.entries)
        setDiff(diffRes.diff)
        if (skillPreview) setPreview(skillPreview.preview)
        if (detail) setDeps(detail)
      } else if (row.bundleVersionId) {
        const version = await apiFetch<{ bundleVersion: { bundleId: string; manifest: unknown }; rollout: Rollout }>(
          `/v1/bundle-versions/${row.bundleVersionId}`,
        )
        setYaml(stringify(version.bundleVersion.manifest))
        setBundle({ id: version.bundleVersion.bundleId, rollout: version.rollout })
      }
    }
    load().catch((e) => setError(formatApiError(e)))
  }, [allowed, id, memberId])

  async function decide(action: 'approve' | 'reject', thenGoLive = false) {
    setError(null)
    setBusy(true)
    try {
      const res = await apiFetch<{ selfApproved?: boolean }>(`/v1/review-requests/${id}/${action}`, {
        method: 'POST',
        body: JSON.stringify(note.trim() ? { note } : {}),
      })
      setMessage(
        `${action === 'approve' ? 'Approved' : 'Rejected'}${res.selfApproved ? ' — recorded as self-approved' : ''}`,
      )
      if (thenGoLive && bundle) {
        try {
          await goLive(review!.bundleVersionId!, bundle.rollout.audience)
        } catch (err) {
          // The approval stands; only going live is left, and the bundle page offers it.
          setReview({ ...review!, status: 'approved' })
          setError(`It’s approved, but not live yet: ${formatApiError(err)}`)
          return
        }
        router.push(`/bundles/${bundle.id}`)
        return
      }
      const next = action === 'approve' && bundle && hasRole('admin') ? `/bundles/${bundle.id}` : '/review'
      setTimeout(() => router.push(next), 800)
    } catch (err) {
      setError(err instanceof ApiError ? formatApiError(err) : 'Action failed')
    } finally {
      setBusy(false)
    }
  }

  if (!review) return <p className="text-zinc-500">{error ?? 'Loading…'}</p>

  const isSkillPack = review.artifactType === 'skill_pack'
  const dependencyReviews = review.dependencyReviews ?? []
  const ownSubmission = review.submittedByMemberId === memberId
  const noteRequired = ownSubmission && soloReviewer
  const selfDecided = review.status !== 'pending' && review.decidedByMemberId === review.submittedByMemberId
  const cannotDecide = busy || (ownSubmission && !soloReviewer)
  const audience = bundle?.rollout.audience
  // Publishing and assigning stay an admin's call; an admin who reviews can make both at once.
  const canGoLive = hasRole('admin') && audience !== undefined && !isNobody(audience)
  // A bundle's children are the SkillPacks submitted with it; a SkillPack's are its dependencies.
  const childNoun = isSkillPack ? 'dependency version' : 'skill pack'
  const childList = dependencyReviews
    .map((d) => `${d.skillPack?.slug ?? '?'}@${d.skillPackVersion?.version ?? '?'}`)
    .join(', ')

  return (
    <div className="space-y-6">
      <Link href="/review" className="text-sm text-zinc-600 underline">
        ← Back to queue
      </Link>
      <h1 className="text-2xl font-semibold">
        Review{' '}
        {isSkillPack
          ? `${review.skillPack?.displayName ?? 'skill pack'} v${review.skillPackVersion?.version}`
          : review.artifactType === 'connector'
            ? `connector ${review.connector?.name ?? ''}`
            : `${review.bundle?.displayName ?? 'bundle'} v${review.bundleVersion?.version}`}
      </h1>
      {review.connector ? (
        <p className="text-sm text-muted-foreground">
          Approving enables <span className="font-mono">{review.connector.slug}</span> at{' '}
          <span className="font-mono break-all">{review.connector.url}</span>. Who can use it and its tool policy are set on the connector.
        </p>
      ) : null}
      {review.status !== 'pending' ? (
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={review.status} />
          {selfDecided ? (
            <Badge variant="outline" className="border-warning/40 text-amber-800 dark:text-amber-300">
              Self-{review.status === 'approved' ? 'approved' : 'reviewed'} — no second reviewer
            </Badge>
          ) : null}
        </div>
      ) : null}
      {bundle && audience ? (
        <p className="text-sm text-muted-foreground">
          {bundle.rollout.live ? 'Replaces what these people have now: ' : 'For '}
          <b className="font-medium text-foreground">{whoText(audience, bundle.rollout.teams)}</b>
          {isNobody(audience) ? '. An admin chooses who gets it after approval.' : ` · ${reach(audience, bundle.rollout.teams, bundle.rollout.memberCount).text}`}
          {hasRole('editor') ? (
            <>
              {' · '}
              <Link href={`/bundles/${bundle.id}`} className="underline">
                Open the bundle
              </Link>
            </>
          ) : null}
        </p>
      ) : null}
      {message ? <Alert>{message}</Alert> : null}
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {review.parentReviewRequestId ? (
        <Alert>
          This dependency is reviewed together with its parent request.{' '}
          <Link href={`/review/${review.parentReviewRequestId}`} className="underline">
            Open the parent review
          </Link>{' '}
          to decide the group.
        </Alert>
      ) : null}
      {dependencyReviews.length > 0 ? (
        <Alert>
          {isSkillPack
            ? `This submission pulls in ${dependencyReviews.length} ${childNoun}${dependencyReviews.length === 1 ? '' : 's'} (${childList}).`
            : `This bundle was submitted with ${dependencyReviews.length} new ${childNoun}${dependencyReviews.length === 1 ? '' : 's'} (${childList}).`}{' '}
          They are shown below, and one decision covers {isSkillPack ? 'this request' : 'the bundle'} and all of
          them.
        </Alert>
      ) : null}

      <RiskReportPanel report={riskReport} frozen={riskFrozen} error={riskError} />
      {aiRisk ? <AiRiskPanel risk={aiRisk} /> : null}

      {isSkillPack ? (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">File tree</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="max-h-80 overflow-auto font-mono text-xs">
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
              <CardTitle className="text-base">Diff vs previous</CardTitle>
            </CardHeader>
            <CardContent className="text-sm">
              {diff ? (
                <pre className="text-xs">
                  + {diff.added.join('\n+ ') || '(none)'}
                  {'\n'}- {diff.removed.join('\n- ') || '(none)'}
                  {'\n'}~ {diff.changed.join('\n~ ') || '(none)'}
                </pre>
              ) : null}
            </CardContent>
          </Card>
          {deps && review.skillPackVersionId ? (
            <div className="lg:col-span-2">
              <SkillPackDependenciesCard
                versionId={review.skillPackVersionId}
                skillName={deps.skillName}
                dependencies={deps.dependencies}
                unresolvedMentions={deps.unresolvedMentions}
                canImportDependencies={false}
                editable={false}
              />
            </div>
          ) : null}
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
          <CardHeader>
            <CardTitle className="text-base">Manifest under review</CardTitle>
          </CardHeader>
          <CardContent>
            <YamlEditor value={yaml} readOnly />
          </CardContent>
        </Card>
      )}

      {dependencyReviews.map((d) => (
        <DependencyReviewSection
          key={d.id}
          review={d}
          parentStatus={review.status}
          label={isSkillPack ? undefined : 'Skill pack reviewed with this bundle'}
        />
      ))}

      {review.status === 'pending' && !review.parentReviewRequestId ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Decision</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {ownSubmission ? (
              <Alert>
                {noteRequired
                  ? 'You submitted this, and you are the only reviewer in your organization, so you can decide it yourself. Add a note saying why; it is kept in the audit log and the decision is marked self-approved. Once a second admin or security reviewer joins, they review your submissions instead.'
                  : 'You submitted this, so another admin or security reviewer has to decide it.'}
              </Alert>
            ) : null}
            <div className="space-y-2">
              <label htmlFor="review-note" className="text-sm font-medium">
                {noteRequired ? 'Note (required)' : 'Comment (required on reject)'}
              </label>
              <Textarea
                id="review-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                rows={3}
                aria-required={noteRequired}
              />
            </div>
            {dependencyReviews.length > 0 ? (
              <p className="text-xs text-zinc-600">
                One decision covers this {isSkillPack ? 'version' : 'bundle'} and its {dependencyReviews.length}{' '}
                {childNoun}
                {dependencyReviews.length === 1 ? '' : 's'}.
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {canGoLive ? (
                <Button onClick={() => void decide('approve', true)} disabled={cannotDecide || (noteRequired && !note.trim())}>
                  Approve & go live for {whoShort(audience, bundle!.rollout.teams)}
                </Button>
              ) : null}
              <Button
                variant={canGoLive ? 'outline' : 'default'}
                onClick={() => void decide('approve')}
                disabled={cannotDecide || (noteRequired && !note.trim())}
              >
                {canGoLive ? 'Approve only' : dependencyReviews.length > 0 ? `Approve all (${1 + dependencyReviews.length})` : 'Approve'}
              </Button>
              <Button
                variant="destructive"
                onClick={() => void decide('reject')}
                disabled={cannotDecide || !note.trim()}
              >
                {dependencyReviews.length > 0 ? `Reject all (${1 + dependencyReviews.length})` : 'Reject'}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}
    </div>
  )
}
