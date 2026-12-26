'use client'

import { useCallback, useEffect, useState } from 'react'
import { apiFetch, ApiError } from '@/lib/api'
import { annotation } from './policy-editor'

type Reason = 'destructive' | 'writes' | 'unlabelled' | 'description' | 'label'
type Reach = 'everyone' | 'some' | 'nobody'

interface Version {
  description: string
  readOnlyHint: boolean | null
  destructiveHint: boolean | null
  /** Sent only when before and after differ. */
  inputSchema?: { properties?: unknown; required?: unknown }
}

/** One tool's net change since it was last reviewed, as `/v1/mcp-servers/:id/tool-changes` returns it. */
export interface ToolChange {
  toolName: string
  kind: 'added' | 'edited' | 'removed' | 'returned'
  firstSeen: boolean
  reasons: Reason[]
  needsDecision: boolean
  reachNow: Reach
  reachAfter: Reach
  hasException: boolean
  detectedAt: string
  changeIds: string[]
  before: Version | null
  after: Version | null
}

const REASON: Record<Reason, string> = {
  destructive: 'It can delete or overwrite data.',
  writes: 'It can change data.',
  unlabelled: 'The server does not say whether it can change data.',
  description: 'Its description changed. AI tools act on this text, so check it asks for nothing unexpected.',
  label: 'Its safety label changed. Your policy uses the label to allow or deny it.',
}
const KIND: Record<ToolChange['kind'], { text: string; cls: string }> = {
  added: { text: 'new tool', cls: 'badge b-key' },
  edited: { text: 'edited', cls: 'badge b-key' },
  removed: { text: 'removed', cls: 'badge' },
  returned: { text: 'came back unchanged', cls: 'badge' },
}
const REACH: Record<Reach, { text: string; cls: string }> = {
  everyone: { text: 'allowed', cls: 'badge b-allow' },
  some: { text: 'allowed for some', cls: 'badge b-allow' },
  nobody: { text: 'denied', cls: 'badge b-deny' },
}
const label = (v: Version) => annotation({ name: '', ...v, unannotated: v.readOnlyHint === null && v.destructiveHint === null })
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const unblocks = (c: ToolChange) => c.reachNow === 'nobody' && c.reachAfter !== 'nobody'

export function useToolChanges(slug: string | undefined, enabled: boolean) {
  const [changes, setChanges] = useState<ToolChange[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const reload = useCallback(async () => {
    if (!slug || !enabled) return
    try {
      setChanges((await apiFetch<{ changes: ToolChange[] }>(`/v1/mcp-servers/${encodeURIComponent(slug)}/tool-changes`)).changes)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load')
    }
  }, [slug, enabled])
  useEffect(() => {
    void reload()
  }, [reload])
  const open = changes?.filter((c) => c.needsDecision) ?? []
  // As on Home: a first listing is one decision.
  const decisions = open.filter((c) => !c.firstSeen).length + (open.some((c) => c.firstSeen) ? 1 : 0)
  return { changes, decisions, error, reload }
}

/** What an input schema gained, lost or changed, by parameter. The server wrote the schema, so no shape is assumed. */
function parameterChanges(before: Version, after: Version): string[] {
  const properties = (v: Version): Record<string, unknown> => {
    const p = v.inputSchema?.properties
    return p && typeof p === 'object' ? (p as Record<string, unknown>) : {}
  }
  const [a, b] = [properties(before), properties(after)]
  const required = (v: Version, name: string) => Array.isArray(v.inputSchema?.required) && v.inputSchema.required.includes(name)
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap((name) => {
    if (!Object.hasOwn(a, name)) return [`${name} added${required(after, name) ? ' (required)' : ''}`]
    if (!Object.hasOwn(b, name)) return [`${name} removed`]
    if (required(before, name) !== required(after, name)) return [`${name} is ${required(after, name) ? 'now required' : 'no longer required'}`]
    return JSON.stringify(a[name]) === JSON.stringify(b[name]) ? [] : [`${name} changed`]
  })
}

function BeforeAfter({ before, after }: { before: Version; after: Version }) {
  const labels = [label(before), label(after)] as const
  const parameters = parameterChanges(before, after)
  const sameText = before.description === after.description
  return (
    <div className="flex flex-col gap-3">
      {sameText ? null : (
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr))]">
          {([['Before', before], ['Now', after]] as const).map(([title, v]) => (
            <div key={title} className="flex min-w-0 flex-col gap-1.5 rounded-[10px] border border-border p-3.5">
              <span className="kicker">{title}</span>
              <span className="max-h-[240px] overflow-y-auto text-[13px] break-words whitespace-pre-wrap">{v.description || 'No description'}</span>
            </div>
          ))}
        </div>
      )}
      {labels[0].text === labels[1].text ? null : (
        <span className="flex flex-wrap items-center gap-2 text-[13px]">
          <span className="text-muted-foreground">Safety label</span>
          <span className={labels[0].cls}>{labels[0].text}</span>
          <span aria-label="changed to">→</span>
          <span className={labels[1].cls}>{labels[1].text}</span>
        </span>
      )}
      {parameters.length ? (
        <span className="text-[13px]">
          <span className="text-muted-foreground">Inputs: </span>
          {parameters.join(' · ')}
        </span>
      ) : null}
      {sameText && labels[0].text === labels[1].text && parameters.length === 0 && before.inputSchema ? (
        <span className="text-[13px] text-muted-foreground">Input details changed. The parameters are the same.</span>
      ) : null}
    </div>
  )
}

/**
 * A connector's Changes tab (ADR-0015): what its server changed since the last review.
 * Risky changes on tools someone can call ask for a decision; the rest is listed below.
 * Keeping a tool only marks the change reviewed; denying it also writes an ordinary policy rule.
 */
export function ToolChanges({
  slug,
  name,
  changes,
  error: loadError,
  onReviewed,
}: {
  slug: string
  name: string
  changes: ToolChange[] | null
  error: string | null
  onReviewed: () => Promise<unknown>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  async function review(items: ToolChange[], effect: 'keep' | 'deny') {
    setBusy(true)
    setError(null)
    setDone(null)
    try {
      // The rule first: if it fails, the change stays open.
      if (effect === 'deny') {
        for (const c of items) {
          await apiFetch('/v1/tool-policy/rules', {
            method: 'POST',
            body: JSON.stringify({ mcpServerId: slug, selectorKind: 'name', toolName: c.toolName, subjectKind: 'all_members', effect: 'deny' }),
          })
        }
      }
      await apiFetch('/v1/tool-catalog-changes/acknowledge', {
        method: 'POST',
        body: JSON.stringify({ mcpServerId: slug, changeIds: items.flatMap((c) => c.changeIds) }),
      })
      const what = items.length === 1 ? items[0]!.toolName : plural(items.length, 'tool')
      setDone(
        effect === 'keep'
          ? `${what} marked reviewed.`
          : items.some((c) => c.hasException)
            ? `${what} denied, except for the Teams or AI tools with their own rule. Change those in Policies.`
            : `${what} denied for everyone.`,
      )
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Request failed')
    }
    try {
      await onReviewed()
    } catch {
      setError('This page did not refresh. Reload it to see the latest changes.')
    } finally {
      setBusy(false)
    }
  }

  if (!changes) return loadError ? <p className="text-denied">Changes did not load: {loadError}</p> : <p className="m-0 text-muted-foreground">Loading changes…</p>

  const first = changes.filter((c) => c.firstSeen).sort((a, b) => Number(b.needsDecision) - Number(a.needsDecision) || a.toolName.localeCompare(b.toolName))
  const firstNeedsYou = first.some((c) => c.needsDecision)
  const decide = changes.filter((c) => c.needsDecision && !c.firstSeen).sort((a, b) => b.detectedAt.localeCompare(a.detectedAt) || a.toolName.localeCompare(b.toolName))
  const info = changes.filter((c) => !c.needsDecision && !(c.firstSeen && firstNeedsYou)).sort((a, b) => a.toolName.localeCompare(b.toolName))
  const unblocked = decide.filter(unblocks).length
  const denyButton = (c: ToolChange) => (
    <button type="button" className="btn btn-sm btn-danger" disabled={busy} aria-label={`Deny ${c.toolName} for everyone`} onClick={() => void review([c], 'deny')}>
      Deny
    </button>
  )

  return (
    <div className="flex flex-col gap-6">
      <p className="m-0 max-w-[720px] text-muted-foreground">
        What {name} changed in its tools since they were last reviewed. Changes are already live under your policy: keep a tool as it is, or
        deny it for everyone.
      </p>
      {error ? <p role="alert" className="m-0 text-denied">{error}</p> : null}
      <p aria-live="polite" className={done ? 'm-0 text-allowed' : 'sr-only'}>
        {done}
      </p>

      {changes.length === 0 ? (
        <div className="card card-dashed p-10 text-center text-muted-foreground">Nothing to review. New, edited and removed tools show here.</div>
      ) : !firstNeedsYou && decide.length === 0 ? (
        <div className="card card-dashed p-6 text-center text-muted-foreground">No change needs a decision.</div>
      ) : null}

      {firstNeedsYou ? (
        <section className="card flex flex-col gap-4 p-5" aria-labelledby="first-seen">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex flex-[1_1_360px] flex-col gap-1">
              <h2 id="first-seen" className="m-0 text-base font-semibold">
                {plural(first.length, 'tool')} seen for the first time
              </h2>
              <span className="text-[13px] text-muted-foreground">
                Nobody has reviewed {name}’s tools yet. Deny any you don’t want used, then accept the rest. Tools that can change data come first.
              </span>
            </div>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void review(first, 'keep')}>
              Accept {first.length === 1 ? 'this tool' : `these ${first.length} tools`}
            </button>
          </div>
          <div className="max-h-[520px] overflow-auto">
            <table className="tbl tbl-tight min-w-[720px]">
              <thead>
                <tr>
                  <th>Tool</th>
                  <th>Safety label</th>
                  <th>What it does</th>
                  <th>Now</th>
                  <th>
                    <span className="sr-only">Decision</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {first.map((c) => (
                  <tr key={c.toolName}>
                    <td className="mono text-[13px]">{c.toolName}</td>
                    <td>
                      <span className={label(c.after!).cls}>{label(c.after!).text}</span>
                    </td>
                    <td className="max-w-[420px] text-[13px] text-muted-foreground">
                      <span className="line-clamp-2" title={c.after!.description}>
                        {c.after!.description || '—'}
                      </span>
                    </td>
                    <td>
                      <span className={REACH[c.reachNow].cls}>{REACH[c.reachNow].text}</span>
                    </td>
                    <td className="text-right">{c.reachNow === 'nobody' ? null : denyButton(c)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {decide.length ? (
        <section className="flex flex-col gap-3" aria-labelledby="needs-decision">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="needs-decision" className="m-0 text-base font-semibold">
              Needs a decision · {decide.length}
            </h2>
            {decide.length > 1 ? (
              <span className="flex flex-wrap items-center gap-3">
                {unblocked ? <span className="text-[13px] text-muted-foreground">Unblocks {plural(unblocked, 'tool')}</span> : null}
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void review(decide, 'keep')}>
                  {unblocked ? 'Allow' : 'Keep'} all {decide.length}
                </button>
              </span>
            ) : null}
          </div>
          {decide.map((c) => (
            <article key={c.toolName} className="card flex flex-col gap-4 p-5" aria-label={c.toolName}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 flex-[1_1_360px] flex-col gap-1.5">
                  <span className="flex flex-wrap items-center gap-2">
                    <b className="mono text-sm break-all">{c.toolName}</b>
                    <span className={KIND[c.kind].cls}>{KIND[c.kind].text}</span>
                    {c.kind === 'added' && c.after ? <span className={label(c.after).cls}>{label(c.after).text}</span> : null}
                    <span className={REACH[c.reachNow].cls}>{REACH[c.reachNow].text}</span>
                  </span>
                  <span className="text-[13px] text-muted-foreground">
                    {c.reasons.map((r) => REASON[r]).join(' ')} Seen {new Date(c.detectedAt).toLocaleDateString()}.
                  </span>
                  {unblocks(c) ? (
                    <span className="text-[13px]">CheckRail keeps the strictest label until you decide, so this tool is denied. Allowing it applies the new label.</span>
                  ) : null}
                </div>
                <div className="flex gap-2">
                  {denyButton(c)}
                  <button type="button" className="btn btn-sm btn-primary" disabled={busy} aria-label={`${unblocks(c) ? 'Allow' : 'Keep'} ${c.toolName}`} onClick={() => void review([c], 'keep')}>
                    {unblocks(c) ? 'Allow' : 'Keep allowed'}
                  </button>
                </div>
              </div>
              {c.before && c.after ? (
                <BeforeAfter before={c.before} after={c.after} />
              ) : (
                <span className="max-h-[240px] overflow-y-auto text-[13px] break-words whitespace-pre-wrap">{c.after?.description || 'No description'}</span>
              )}
            </article>
          ))}
        </section>
      ) : null}

      {info.length ? (
        <details className="card p-5">
          <summary className="cursor-pointer font-semibold">For information · {info.length}</summary>
          <div className="flex flex-col gap-3 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-[13px] text-muted-foreground">Low risk, or your policy already denies the tool. No decision needed.</span>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void review(info, 'keep')}>
                Mark {info.length === 1 ? 'it' : `all ${info.length}`} reviewed
              </button>
            </div>
            <ul className="m-0 flex max-h-[480px] list-none flex-col overflow-y-auto p-0">
              {info.map((c) => (
                <li key={c.toolName} className="flex flex-col gap-2 border-t border-border py-3">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="mono text-[13px] break-all">{c.toolName}</span>
                    <span className={KIND[c.kind].cls}>{KIND[c.kind].text}</span>
                    {c.after ? <span className={REACH[c.reachNow].cls}>{REACH[c.reachNow].text}</span> : null}
                    <span className="text-xs text-muted-foreground">{new Date(c.detectedAt).toLocaleDateString()}</span>
                  </span>
                  {c.before && c.after ? <BeforeAfter before={c.before} after={c.after} /> : null}
                </li>
              ))}
            </ul>
          </div>
        </details>
      ) : null}
    </div>
  )
}
