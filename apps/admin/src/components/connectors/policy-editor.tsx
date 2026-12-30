'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import {
  evaluateToolPolicy,
  presetOf,
  presetRules,
  recommendedPreset,
  type PolicyPreset,
  type PolicyRule,
  type PolicySubject,
} from '@checkrail-ai/mcp-governance/policy'
import { apiFetch, ApiError } from '@/lib/api'
import type { CatalogTool, TeamRef } from './types'

export interface ApiRule extends PolicyRule {
  id: string
  reason?: string | null
  createdBy: { memberId: string | null; name: string | null }
  createdAt?: string
  updatedAt?: string
}

export interface AgentClientRef {
  id: string
  label: string | null
  value: string
}

const EVERYONE: PolicySubject = { teamIds: [], agentClientIds: [] }

export const asTool = (t: CatalogTool) => ({
  name: t.name,
  offByDefault: t.offByDefault,
  annotations: { readOnlyHint: t.readOnlyHint ?? undefined, destructiveHint: t.destructiveHint ?? undefined },
})

export function annotation(t: CatalogTool) {
  if (t.unannotated) return { text: 'no annotation', cls: 'badge b-pend' }
  if (t.destructiveHint) return { text: 'destructive', cls: 'badge b-deny' }
  if (t.readOnlyHint) return { text: 'readOnly', cls: 'badge' }
  return { text: 'write', cls: 'badge' }
}

/** One phrase per rule: "every tool", "read-only tools", a tool name. */
export function describeRule(rule: PolicyRule, teams: TeamRef[], clients: AgentClientRef[]) {
  const selector =
    rule.selectorKind === 'name'
      ? rule.toolName!
      : rule.selectorKind === 'any'
        ? 'Every tool'
        : rule.selectorKind === 'readOnly'
          ? 'Read-only tools'
          : 'Destructive tools'
  const subject =
    rule.subjectKind === 'all_members'
      ? 'Everyone'
      : rule.subjectKind === 'team'
        ? `${teams.find((t) => t.id === rule.subjectId)?.name ?? 'A'} team`
        : (clients.find((c) => c.id === rule.subjectId)?.label ?? clients.find((c) => c.id === rule.subjectId)?.value ?? 'An AI tool')
  return { selector, subject }
}

function useRules(slug: string, onChange?: (rules: ApiRule[]) => void) {
  const [rules, setRules] = useState<ApiRule[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    const r = await apiFetch<{ rules: ApiRule[] }>(`/v1/tool-policy/rules?mcpServerId=${encodeURIComponent(slug)}`)
    setRules(r.rules)
    onChange?.(r.rules)
  }, [slug, onChange])
  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : 'Failed to load rules'))
  }, [load])
  const run = useCallback(
    async (action: () => Promise<unknown>) => {
      setBusy(true)
      setError(null)
      try {
        await action()
        await load()
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Request failed')
      } finally {
        setBusy(false)
      }
    },
    [load],
  )
  return { rules, error, busy, run }
}

/** Flip a tool for everyone with the fewest rules: drop our name rule if that already flips it. */
function flipForEveryone(slug: string, rules: ApiRule[], tool: CatalogTool) {
  const now = evaluateToolPolicy(rules, slug, asTool(tool), EVERYONE).effect
  const next = now === 'allow' ? 'deny' : 'allow'
  const own = rules.find((r) => r.selectorKind === 'name' && r.toolName === tool.name && r.subjectKind === 'all_members')
  if (own && evaluateToolPolicy(rules.filter((r) => r !== own), slug, asTool(tool), EVERYONE).effect === next) {
    return apiFetch(`/v1/tool-policy/rules/${own.id}`, { method: 'DELETE' })
  }
  if (own) return apiFetch(`/v1/tool-policy/rules/${own.id}`, { method: 'PATCH', body: JSON.stringify({ effect: next }) })
  return apiFetch('/v1/tool-policy/rules', {
    method: 'POST',
    body: JSON.stringify({ mcpServerId: slug, selectorKind: 'name', toolName: tool.name, subjectKind: 'all_members', effect: next }),
  })
}

function UnannotatedNote({ tools, connector, allowed }: { tools: CatalogTool[]; connector: string; allowed: boolean }) {
  const flagged = tools.filter((t) => t.unannotated)
  if (flagged.length === 0) return null
  return (
    <div className="flex items-start gap-3 rounded-[10px] border border-dashed border-input px-4 py-3.5">
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span>
        <b>
          {flagged.length} tool{flagged.length === 1 ? ' has' : 's have'} no safety annotation from {connector}.
        </b>{' '}
        <span className="text-muted-foreground">
          {allowed ? 'They’re allowed until you decide, and flagged for you to decide one by one' : 'Presets do not cover them'} — for
          example
        </span>{' '}
        {flagged.slice(0, 2).map((t, i) => (
          <span key={t.name}>
            {i ? ', ' : ''}
            <span className="mono text-[13px]">{t.name}</span>
          </span>
        ))}
        .
      </span>
    </div>
  )
}

function OffByDefaultNote({ tools }: { tools: CatalogTool[] }) {
  const off = tools.filter((t) => t.offByDefault)
  if (off.length === 0) return null
  return (
    <p className="m-0 text-[13px] text-muted-foreground">
      Sending is off until you allow it, whichever preset you pick:{' '}
      <span className="mono">{off.map((t) => t.name).join(', ')}</span>.
    </p>
  )
}

const PRESETS: { id: PolicyPreset | 'custom'; name: string; desc: string }[] = [
  { id: 'read_only', name: 'Read-only', desc: 'Allow read-only tools. Deny everything else.' },
  { id: 'block_destructive', name: 'Block destructive', desc: 'Allow everything except tools marked destructive.' },
  { id: 'everything', name: 'Everything', desc: 'Allow every tool the server offers.' },
  { id: 'custom', name: 'Custom', desc: 'Start from Block destructive and choose per tool.' },
]

/** The rules after applying `preset`, as the API does: name rules and Team or AI tool exceptions stay. */
function withPreset(rules: PolicyRule[], slug: string, preset: PolicyPreset): PolicyRule[] {
  const kept = rules.filter((r) => !(r.mcpServerId === slug && r.subjectKind === 'all_members' && r.selectorKind !== 'name'))
  return [...kept, ...(presetRules(preset, slug) as PolicyRule[])]
}

function PresetCards({
  slug,
  rules,
  tools,
  options,
  current,
  disabled,
  onPick,
  hosted,
}: {
  slug: string
  rules: PolicyRule[]
  tools: CatalogTool[]
  hosted: boolean
  options: typeof PRESETS
  current: PolicyPreset | 'custom' | null
  disabled: boolean
  onPick: (id: PolicyPreset | 'custom') => void
}) {
  const counts = (preset: PolicyPreset) => {
    const ps = withPreset(rules, slug, preset)
    const allowed = tools.filter((t) => evaluateToolPolicy(ps, slug, asTool(t), EVERYONE).effect === 'allow')
    const flagged = allowed.filter((t) => t.unannotated).length
    return `${allowed.length} allowed · ${tools.length - allowed.length} denied${flagged ? ` · ${flagged} flagged` : ''}`
  }
  return (
    <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(200px,100%),1fr))]" role="group" aria-label="Preset">
      {options.map((p) => {
        const on = current === p.id
        return (
          <button
            key={p.id}
            type="button"
            className={`pick flex-col items-start gap-1.5 ${on ? 'pick-on' : ''}`}
            aria-pressed={on}
            disabled={disabled}
            onClick={() => onPick(p.id)}
          >
            <span className="flex flex-wrap items-center gap-2">
              <b>{p.name}</b>
              {p.id === recommendedPreset(tools.length, hosted) ? <span className="badge b-allow">recommended</span> : null}
            </span>
            <span className="text-[13px] text-muted-foreground">{p.desc}</span>
            <span className="mono text-xs text-muted-foreground">{p.id === 'custom' ? 'you decide' : tools.length ? counts(p.id) : 'test first to count'}</span>
          </button>
        )
      })}
    </div>
  )
}

/**
 * Add connector step 4: pick a starting point, then tick or untick
 * any tool (search, filter, bulk for what is shown). Each preset and each tick
 * writes ordinary rules; a tick off a preset makes it Custom. Counts and effects
 * come from the same evaluator the gateway runs.
 */
export function PresetPicker({ slug, name, tools, hosted = false }: { slug: string; name: string; tools: CatalogTool[]; hosted?: boolean }) {
  const { rules, error, busy, run } = useRules(slug)
  const [custom, setCustom] = useState(false)
  const [filter, setFilter] = useState<Exclude<Filter, 'changed'>>('all')
  const [query, setQuery] = useState('')
  // A tick shows at once; the row settles to the evaluator's answer once the rules reload.
  const [ticking, setTicking] = useState<Record<string, boolean>>({})
  if (!rules) return error ? <p className="text-denied">{error}</p> : <p className="m-0 text-muted-foreground">Loading rules…</p>
  const current = custom ? 'custom' : (presetOf(rules, slug) ?? (rules.length === 0 ? 'everything' : 'custom'))
  // Per-tool ticks for everyone. Picking a preset here starts over, so they go (the Policy tab keeps them instead).
  const ticks = rules.filter((r) => r.mcpServerId === slug && r.subjectKind === 'all_members' && r.selectorKind === 'name')
  const apply = (preset: PolicyPreset) =>
    run(async () => {
      await Promise.all(ticks.map((r) => apiFetch(`/v1/tool-policy/rules/${r.id}`, { method: 'DELETE' })))
      await apiFetch('/v1/tool-policy/presets', { method: 'POST', body: JSON.stringify({ mcpServerId: slug, preset }) })
    })

  const rows = tools.map((t) => {
    const allowed = ticking[t.name] ?? evaluateToolPolicy(rules, slug, asTool(t), EVERYONE).effect === 'allow'
    return { t, allowed, flagged: allowed && t.unannotated }
  })
  const matches = (f: typeof filter) => (r: (typeof rows)[number]) =>
    f === 'all' ? true : f === 'allowed' ? r.allowed : f === 'denied' ? !r.allowed : r.flagged
  const q = query.trim().toLowerCase()
  const shown = rows.filter(matches(filter)).filter((r) => !q || r.t.name.toLowerCase().includes(q) || r.t.description?.toLowerCase().includes(q))
  // ponytail: one rule request per tool, in parallel — fine for a server's tool list; upgrade path: a batch rules endpoint.
  const setShown = (allow: boolean) =>
    run(() => Promise.all(shown.filter((r) => r.allowed !== allow).map((r) => flipForEveryone(slug, rules, r.t))))
  const toFlip = (allow: boolean) => shown.filter((r) => r.allowed !== allow).length
  const tick = (t: CatalogTool, allow: boolean) => {
    setTicking((prev) => ({ ...prev, [t.name]: allow }))
    void run(() => flipForEveryone(slug, rules, t)).finally(() =>
      setTicking(({ [t.name]: _, ...rest }) => rest),
    )
  }

  return (
    <div className="flex flex-col gap-6">
      {error ? <p className="m-0 text-denied">{error}</p> : null}
      <PresetCards
        slug={slug}
        rules={rules.filter((r) => !ticks.includes(r))}
        tools={tools}
        hosted={hosted}
        options={PRESETS}
        current={current}
        disabled={busy}
        onPick={(id) => {
          if (id === 'custom') {
            setCustom(true)
            if (presetOf(rules, slug) !== 'block_destructive' && rules.length === 0) void apply('block_destructive')
          } else {
            setCustom(false)
            void apply(id)
          }
        }}
      />
      {ticks.length ? (
        <p className="m-0 -mt-3 text-[13px] text-muted-foreground">
          {ticks.length} tool{ticks.length === 1 ? '' : 's'} set by hand. Picking a preset resets {ticks.length === 1 ? 'it' : 'them'}.
        </p>
      ) : null}
      <OffByDefaultNote tools={tools} />
      {current !== 'read_only' ? <UnannotatedNote tools={tools} connector={name} allowed /> : null}
      {tools.length ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-2" role="group" aria-label="Filter tools">
              {(['all', 'allowed', 'denied', 'flagged'] as const).map((f) => (
                <button key={f} type="button" className={filter === f ? 'chip chip-on' : 'chip'} aria-pressed={filter === f} onClick={() => setFilter(f)}>
                  {f[0]!.toUpperCase() + f.slice(1)} <span className="mono text-xs">{rows.filter(matches(f)).length}</span>
                </button>
              ))}
            </div>
            <div className="w-[280px] max-w-full">
              <label htmlFor={`${slug}-tool-search`} className="sr-only">
                Search tools
              </label>
              <input
                id={`${slug}-tool-search`}
                className="input"
                type="search"
                placeholder={`Search ${tools.length} tools`}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
            <span className="text-[13px] text-muted-foreground" aria-live="polite">
              {shown.length === tools.length ? `All ${tools.length} tools` : `${shown.length} of ${tools.length} tools`}
              {busy ? ' · saving…' : ''}
            </span>
            <div className="flex gap-2">
              <button type="button" className="btn btn-sm" disabled={busy || toFlip(true) === 0} onClick={() => void setShown(true)}>
                Allow {shown.length === tools.length ? 'all' : 'shown'}
                {toFlip(true) ? ` (${toFlip(true)})` : ''}
              </button>
              <button type="button" className="btn btn-sm btn-danger" disabled={busy || toFlip(false) === 0} onClick={() => void setShown(false)}>
                Deny {shown.length === tools.length ? 'all' : 'shown'}
                {toFlip(false) ? ` (${toFlip(false)})` : ''}
              </button>
            </div>
          </div>
          <div className="max-h-[480px] overflow-y-auto pr-1" role="group" aria-label="Tools">
            {shown.length === 0 ? <p className="m-0 py-3 text-muted-foreground">No tools match.</p> : null}
            {shown.map(({ t, allowed, flagged }) => {
              const a = annotation(t)
              return (
                <label key={t.name} className="tool cursor-pointer" style={{ gridTemplateColumns: 'auto minmax(0, 1fr) auto auto' }}>
                  <input
                    type="checkbox"
                    className="size-4"
                    style={{ accentColor: 'var(--allowed)' }}
                    checked={allowed}
                    disabled={t.name in ticking}
                    onChange={(e) => tick(t, e.target.checked)}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="mono truncate text-[13px]">{t.name}</span>
                    {t.description ? <span className="truncate text-xs text-muted-foreground">{t.description}</span> : null}
                  </span>
                  <span className={a.cls}>{a.text}</span>
                  <span className={allowed ? 'badge b-allow' : 'badge b-deny'}>{allowed ? (flagged ? 'allowed · flagged' : 'allowed') : 'denied'}</span>
                </label>
              )
            })}
          </div>
          <span className="text-[13px] text-muted-foreground">
            Tick to allow a tool for everyone, untick to deny it. Changing a tool turns the preset into Custom; Team and AI tool exceptions are
            added later from Policies.
          </span>
        </div>
      ) : (
        <p className="m-0 text-muted-foreground">
          No tools captured yet. Rules apply to whatever the server lists on each call, so Read-only blocks every tool the
          server doesn’t mark read-only until you allow it. When a member first uses the connector, its tools show on Home as
          tool changes to review.
        </p>
      )}
    </div>
  )
}

type Filter = 'all' | 'allowed' | 'denied' | 'flagged' | 'changed'

const PRESET_NAME: Record<PolicyPreset, string> = { read_only: 'Read-only', block_destructive: 'Block destructive', everything: 'Everything' }

/**
 * A connector's Policy tab: every captured tool with its result for
 * everyone (click to flip) and the Team or AI tool exceptions, from the evaluator.
 * Changing preset previews its effect in the same table; nothing is saved until Apply.
 */
export function ToolPolicyTable({
  slug,
  name,
  tools,
  teams,
  clients,
  canEdit,
  changed,
  onRulesChange,
  hosted = false,
}: {
  slug: string
  name: string
  tools: CatalogTool[]
  /** A connector-host entry (ADR-0027): Read-only is recommended even once its tools are known. */
  hosted?: boolean
  teams: TeamRef[]
  clients: AgentClientRef[]
  canEdit: boolean
  changed: { at: string; name: string | null } | null
  onRulesChange?: (rules: ApiRule[]) => void
}) {
  const { rules, error, busy, run } = useRules(slug, onRulesChange)
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [presets, setPresets] = useState(false)
  const [pending, setPending] = useState<PolicyPreset | null>(null)
  if (!rules) return error ? <p className="text-denied">{error}</p> : <p className="m-0 text-muted-foreground">Loading rules…</p>

  const preset = presetOf(rules, slug)
  const own = rules.filter((r) => r.mcpServerId === slug)
  const current: PolicyPreset | null = preset ?? (own.length === 0 ? 'everything' : null)
  const effective = pending ? withPreset(rules, slug, pending) : rules
  const closePresets = () => {
    setPresets(false)
    setPending(null)
    if (filter === 'changed') setFilter('all')
  }
  const subjects: { label: string; subject: PolicySubject }[] = [
    ...new Map(
      own
        .filter((r) => r.subjectKind !== 'all_members')
        .map((r) => [
          `${r.subjectKind}:${r.subjectId}`,
          {
            label: describeRule(r, teams, clients).subject,
            subject: r.subjectKind === 'team' ? { teamIds: [r.subjectId], agentClientIds: [] } : { teamIds: [], agentClientIds: [r.subjectId] },
          },
        ]),
    ).values(),
  ]
  const rows = tools.map((t) => {
    const effect = evaluateToolPolicy(effective, slug, asTool(t), EVERYONE).effect
    const was = pending ? evaluateToolPolicy(rules, slug, asTool(t), EVERYONE).effect : effect
    const flagged = effect === 'allow' && t.unannotated
    const exceptions = subjects
      .map((s) => ({ label: s.label, effect: evaluateToolPolicy(effective, slug, asTool(t), s.subject).effect }))
      .filter((x) => x.effect !== effect)
      .map((x) => `${x.label}: ${x.effect === 'allow' ? 'allowed' : 'denied'}`)
    return { t, effect, changed: was !== effect, flagged, key: (flagged ? 'flagged' : effect === 'allow' ? 'allowed' : 'denied') as Filter, exceptions }
  })
  const matches = (f: Filter) => (r: (typeof rows)[number]) =>
    f === 'all' ? true : f === 'allowed' ? r.effect === 'allow' : f === 'changed' ? r.changed : r.key === f
  const n = (f: Filter) => rows.filter(matches(f)).length
  const q = query.trim().toLowerCase()
  const shown = rows.filter(matches(filter)).filter((r) => !q || r.t.name.toLowerCase().includes(q) || r.t.description?.toLowerCase().includes(q))
  const changes = n('changed')
  const apply = () =>
    run(async () => {
      await apiFetch('/v1/tool-policy/presets', { method: 'POST', body: JSON.stringify({ mcpServerId: slug, preset: pending }) })
      closePresets()
    })

  return (
    <div className="flex flex-col gap-5">
      {error ? <p className="m-0 text-denied">{error}</p> : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-muted-foreground">{preset || own.length === 0 ? 'Using' : 'Started from'}</span>
          <b>{preset === 'read_only' ? 'Read-only' : preset === 'block_destructive' ? 'Block destructive' : own.length === 0 ? 'Everything' : 'custom rules'}</b>
          {changed ? (
            <>
              <span className="text-muted-foreground">·</span>
              <span className="text-muted-foreground">
                last changed {new Date(changed.at).toLocaleDateString()}
                {changed.name ? ` by ${changed.name}` : ''}
              </span>
            </>
          ) : null}
          {canEdit && !presets ? (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setPresets(true)} aria-expanded={presets}>
              Change preset
            </button>
          ) : null}
        </div>
      </div>
      <OffByDefaultNote tools={tools} />
      {presets ? (
        <div className="card flex flex-col gap-4 p-5">
          <div className="flex flex-col gap-1">
            <b>Change preset</b>
            <span className="text-[13px] text-muted-foreground">
              Pick a preset to preview it in the table below. Nothing changes until you apply it. Per-tool rules and exceptions stay.
            </span>
          </div>
          <PresetCards
            slug={slug}
            rules={rules}
            tools={tools}
            hosted={hosted}
            options={PRESETS.filter((p) => p.id !== 'custom')}
            current={pending ?? current}
            disabled={busy}
            onPick={(id) => {
              const next = id === 'custom' || id === current ? null : id
              setPending(next)
              setFilter(next ? 'changed' : filter === 'changed' ? 'all' : filter)
            }}
          />
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <span className="text-[13px]" aria-live="polite">
              {pending ? (
                <>
                  <b>{PRESET_NAME[pending]}</b>{' '}
                  <span className="text-muted-foreground">
                    changes {changes} tool{changes === 1 ? '' : 's'} for everyone. Review below, then apply.
                  </span>
                </>
              ) : (
                <span className="text-muted-foreground">No changes yet.</span>
              )}
            </span>
            <div className="flex gap-2">
              <button type="button" className="btn btn-sm btn-ghost" onClick={closePresets} disabled={busy}>
                Cancel
              </button>
              <button type="button" className="btn btn-sm btn-primary" onClick={() => void apply()} disabled={!pending || busy}>
                {busy ? 'Applying…' : pending ? `Apply ${PRESET_NAME[pending]}` : 'Apply preset'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      <UnannotatedNote tools={tools} connector={name} allowed={(pending ?? preset) !== 'read_only'} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filter tools">
          {(['all', 'allowed', 'denied', 'flagged', ...(pending ? (['changed'] as const) : [])] as const).map((f) => (
            <button key={f} type="button" className={filter === f ? 'chip chip-on' : 'chip'} aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {f === 'changed' ? 'Will change' : f[0]!.toUpperCase() + f.slice(1)} <span className="mono text-xs">{n(f)}</span>
            </button>
          ))}
        </div>
        <div className="w-[280px] max-w-full">
          <label htmlFor="tool-search" className="sr-only">
            Search tools
          </label>
          <input id="tool-search" className="input" type="search" placeholder="Search tools" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
      </div>
      {tools.length === 0 ? (
        <p className="m-0 text-muted-foreground">No tools captured yet: test the connector with your account to list them.</p>
      ) : (
        <div className="card overflow-x-auto">
          <table className="tbl min-w-[860px]">
            <thead>
              <tr>
                <th>Tool</th>
                <th>Annotation</th>
                <th>What it does</th>
                <th>Everyone{pending ? ' (preview)' : ''}</th>
                <th>Exceptions</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 ? (
                <tr>
                  <td colSpan={5} className="text-muted-foreground">
                    {filter === 'changed' && !q ? `No tool changes under ${PRESET_NAME[pending!]}.` : 'No tools match.'}
                  </td>
                </tr>
              ) : null}
              {shown.map(({ t, effect, changed, flagged, exceptions }) => {
                const a = annotation(t)
                const label = effect === 'allow' ? (flagged ? 'allowed · flagged' : 'allowed') : 'denied'
                const cls = effect === 'allow' ? 'badge b-allow' : 'badge b-deny'
                return (
                  <tr key={t.name}>
                    <td className="mono text-[13px]">{t.name}</td>
                    <td>
                      <span className={a.cls}>{a.text}</span>
                    </td>
                    <td className="max-w-[420px] text-muted-foreground">
                      <span className="line-clamp-2">{t.description || '—'}</span>
                    </td>
                    <td>
                      {pending ? (
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className={cls}>{label}</span>
                          {changed ? <span className="text-xs text-muted-foreground">was {effect === 'allow' ? 'denied' : 'allowed'}</span> : null}
                        </span>
                      ) : canEdit ? (
                        <button
                          type="button"
                          className={cls}
                          disabled={busy}
                          aria-label={`${effect === 'allow' ? 'Deny' : 'Allow'} ${t.name} for everyone`}
                          onClick={() => void run(() => flipForEveryone(slug, rules, t))}
                        >
                          {label}
                        </button>
                      ) : (
                        <span className={cls}>{label}</span>
                      )}
                    </td>
                    <td className="text-[13px] text-muted-foreground">{exceptions.length ? exceptions.join(' · ') : '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <span className="text-[13px] text-muted-foreground">
        {canEdit && !pending ? 'Click an effect to change it for everyone. ' : ''}Exceptions for a Team or an AI tool are added from{' '}
        <Link href={`/policies?connector=${encodeURIComponent(slug)}`}>Policies</Link>. Every change is in the audit log.
      </span>
    </div>
  )
}
