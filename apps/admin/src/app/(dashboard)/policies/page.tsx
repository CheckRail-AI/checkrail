'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Plus } from 'lucide-react'
import { presetOf, presetRules, type PolicyPreset } from '@checkrail-ai/mcp-governance/policy'
import { describeRule, type AgentClientRef, type ApiRule } from '@/components/connectors/policy-editor'
import type { Connector, TeamRef } from '@/components/connectors/types'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { apiFetch, ApiError } from '@/lib/api'
import { useSession } from '@/lib/session'

interface Subjects {
  teams: TeamRef[]
  members: { id: string; name: string | null; email: string }[]
  agentClients: AgentClientRef[]
}

interface CheckResult {
  effect: 'allow' | 'deny'
  rule: (ApiRule & { id: string }) | null
  matching: string[]
  tool: { name: string; inCatalog: boolean }
}

const PRESET_NAME: Record<Exclude<PolicyPreset, 'everything'>, string> = { read_only: 'Read-only', block_destructive: 'Block destructive' }
const RANK = { name: 3, readOnly: 2, destructive: 2, any: 1 } as const

/** "Why it exists": the author's reason, or the preset that wrote the rule. */
function why(rule: ApiRule, rules: ApiRule[]) {
  if (rule.reason) return rule.reason
  const own = rules.filter((r) => r.mcpServerId === rule.mcpServerId)
  const preset = presetOf(own, rule.mcpServerId)
  if (preset) return `Preset: ${PRESET_NAME[preset]}`
  const fromPreset = (['read_only', 'block_destructive'] as const).find((p) =>
    presetRules(p, rule.mcpServerId).some((x) => x.selectorKind === rule.selectorKind && x.subjectKind === rule.subjectKind && x.effect === rule.effect),
  )
  return rule.subjectKind === 'all_members' && rule.selectorKind !== 'name' && fromPreset ? `Preset: ${PRESET_NAME[fromPreset]} (edited)` : '—'
}

const EMPTY_RULE = { connector: '', selector: 'name', toolName: '', subject: 'all_members', effect: 'deny', reason: '' }

/** Policies: every rule on every connector, the resolution order, and "Check a call". */
export default function PoliciesPage() {
  const { hasRole, loading } = useSession()
  const router = useRouter()
  const params = useSearchParams()
  const filterConnector = params.get('connector')
  const [rules, setRules] = useState<ApiRule[] | null>(null)
  const [subjects, setSubjects] = useState<Subjects>({ teams: [], members: [], agentClients: [] })
  const [connectors, setConnectors] = useState<Connector[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [check, setCheck] = useState({ member: '', aiTool: '', target: '' })
  const [catalog, setCatalog] = useState<{ server: string; tool: string }[]>([])
  const [result, setResult] = useState<CheckResult | null>(null)
  const [adding, setAdding] = useState(Boolean(filterConnector))
  const [draft, setDraft] = useState({ ...EMPTY_RULE, connector: filterConnector ?? '' })

  const load = useCallback(async () => {
    const [r, s, c] = await Promise.all([
      apiFetch<{ rules: ApiRule[] }>('/v1/tool-policy/rules'),
      apiFetch<Subjects>('/v1/tool-policy/subjects'),
      apiFetch<{ connectors: Connector[] }>('/v1/connectors'),
    ])
    setRules(r.rules)
    setSubjects(s)
    setConnectors(c.connectors)
    const lists = await Promise.all(
      c.connectors.map((cn) =>
        apiFetch<{ tools: { toolName: string }[] }>(`/v1/mcp-servers/${encodeURIComponent(cn.slug)}/tool-catalog`)
          .then((x) => x.tools.map((t) => ({ server: cn.slug, tool: t.toolName })))
          .catch(() => []),
      ),
    )
    setCatalog(lists.flat())
  }, [])

  useEffect(() => {
    if (loading) return
    if (!hasRole('security')) {
      router.replace('/')
      return
    }
    load().catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [hasRole, load, loading, router])

  // Defaults for "Check a call": the first member, any AI tool, the first captured tool.
  useEffect(() => {
    setCheck((c) => ({
      member: c.member || subjects.members[0]?.id || '',
      aiTool: c.aiTool,
      target: c.target || (catalog[0] ? `${catalog[0].server}/${catalog[0].tool}` : ''),
    }))
  }, [subjects, catalog])

  useEffect(() => {
    const [server, tool] = check.target.split('/')
    if (!server || !tool) return
    const ac = new AbortController()
    apiFetch<CheckResult>('/v1/tool-policy/check', {
      method: 'POST',
      signal: ac.signal,
      body: JSON.stringify({
        mcpServerId: server,
        toolName: tool,
        ...(check.member ? { memberId: check.member } : {}),
        ...(check.aiTool ? { agentClientEntryId: check.aiTool } : {}),
      }),
    })
      .then(setResult)
      .catch(() => undefined)
    return () => ac.abort()
  }, [check, rules])

  async function run(action: () => Promise<unknown>) {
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
  }

  // CheckRail's own tools on the Org endpoint (ADR-0023): a policy target with no connector page.
  const targets = [...connectors.map((c) => ({ slug: c.slug, name: c.name })), { slug: 'checkrail', name: 'CheckRail (admin tools)' }]
  const nameOf = (slug: string) => targets.find((c) => c.slug === slug)?.name ?? slug
  const all = rules ?? []
  const number = new Map(all.map((r, i) => [r.id, i + 1]))
  const shown = filterConnector ? all.filter((r) => r.mcpServerId === filterConnector) : all
  const who = subjects.members.find((m) => m.id === check.member)
  const whoName = who ? (who.name ?? who.email).split(' ')[0] : 'Everyone'
  const aiName = subjects.agentClients.find((a) => a.id === check.aiTool)
  const aiLabel = aiName ? (aiName.label ?? aiName.value) : 'their AI tool'
  const describe = (r: ApiRule) => {
    const d = describeRule(r, subjects.teams, subjects.agentClients)
    return { selector: r.selectorKind === 'name' ? d.selector : r.selectorKind === 'any' ? 'all tools' : r.selectorKind, subject: d.subject }
  }
  const subjectText = (r: ApiRule) => {
    const d = describe(r)
    return r.subjectKind === 'all_members' ? 'All members' : r.subjectKind === 'team' ? `Team · ${d.subject.replace(/ team$/, '')}` : `AI tool · ${d.subject}`
  }
  const matches = result ? all.filter((r) => result.matching.includes(r.id)) : []
  const winner = result?.rule ? all.find((r) => r.id === result.rule!.id) : null
  const draftTools = catalog.filter((c) => c.server === draft.connector)

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex max-w-[680px] flex-col gap-1">
          <h1 className="m-0 text-[28px] leading-9 font-semibold">Policies</h1>
          <p className="m-0 text-muted-foreground">
            Every rule on every connector. Denied tools disappear from the AI tool’s list, and any call to one is refused and logged.
          </p>
        </div>
        <button type="button" className="btn btn-primary" aria-expanded={adding} onClick={() => setAdding(!adding)}>
          <Plus className="size-4" aria-hidden />
          Add rule
        </button>
      </div>
      {error ? <p className="m-0 text-denied">{error}</p> : null}

      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr))]">
        {[
          ['The most specific rule wins.', 'A tool name beats an annotation, which beats all tools. A Team or AI tool beats all members.'],
          ['Deny wins a tie.', 'Two rules equally specific and in conflict: the call is denied.'],
          ['No rule means allowed.', 'Presets add deny rules so new connectors start safe. Sending from Gmail is the exception: it needs a rule that allows the tool by name.'],
        ].map(([title, body], i) => (
          <div key={title} className="card flex items-start gap-3 px-4 py-3.5">
            <span className="mono text-[13px] text-allowed">{i + 1}</span>
            <span>
              <b className="font-semibold">{title}</b> <span className="text-muted-foreground">{body}</span>
            </span>
          </div>
        ))}
      </div>

      {adding ? (
        <section className="card flex flex-col gap-4 px-6 py-5" aria-label="Add rule">
          <h2 className="m-0 text-base font-semibold">Add rule</h2>
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(200px,100%),1fr))]">
            <div>
              <label className="label" htmlFor="r-connector">
                Connector
              </label>
              <SearchableSelect
                id="r-connector"
                value={draft.connector}
                onValueChange={(next) => setDraft({ ...draft, connector: next, toolName: '' })}
                placeholder="Choose…"
                searchPlaceholder="Search connectors…"
                options={targets.map((c) => ({ value: c.slug, label: c.name }))}
              />
            </div>
            <div>
              <label className="label" htmlFor="r-selector">
                Tools
              </label>
              <select id="r-selector" className="select" value={draft.selector} onChange={(e) => setDraft({ ...draft, selector: e.target.value })}>
                <option value="name">One tool</option>
                <option value="readOnly">Read-only tools</option>
                <option value="destructive">Destructive tools</option>
                <option value="any">All tools</option>
              </select>
            </div>
            {draft.selector === 'name' ? (
              <div>
                <label className="label" htmlFor="r-tool">
                  Tool
                </label>
                {draftTools.length ? (
                  <SearchableSelect
                    id="r-tool"
                    mono
                    value={draft.toolName}
                    onValueChange={(next) => setDraft({ ...draft, toolName: next })}
                    placeholder="Choose…"
                    searchPlaceholder="Search tools…"
                    options={draftTools.map((t) => ({ value: t.tool, label: t.tool }))}
                  />
                ) : (
                  <input id="r-tool" className="input mono text-[13px]" value={draft.toolName} onChange={(e) => setDraft({ ...draft, toolName: e.target.value })} placeholder="tool_name" />
                )}
              </div>
            ) : null}
            <div>
              <label className="label" htmlFor="r-subject">
                Applies to
              </label>
              <SearchableSelect
                id="r-subject"
                value={draft.subject}
                onValueChange={(next) => setDraft({ ...draft, subject: next || 'all_members' })}
                searchPlaceholder="Search teams or AI tools…"
                options={[
                  { value: 'all_members', label: 'All members' },
                  ...subjects.teams.map((t) => ({ value: `team:${t.id}`, label: `Team · ${t.name}` })),
                  ...subjects.agentClients.map((a) => ({ value: `agent_client:${a.id}`, label: `AI tool · ${a.label ?? a.value}` })),
                ]}
              />
            </div>
            <div>
              <label className="label" htmlFor="r-effect">
                Effect
              </label>
              <select id="r-effect" className="select" value={draft.effect} onChange={(e) => setDraft({ ...draft, effect: e.target.value })}>
                <option value="deny">Deny</option>
                <option value="allow">Allow</option>
              </select>
            </div>
          </div>
          <div>
            <label className="label" htmlFor="r-reason">
              Why it exists
            </label>
            <input id="r-reason" className="input" maxLength={500} value={draft.reason} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} placeholder="e.g. Release managers merge pull requests" />
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || !draft.connector || (draft.selector === 'name' && !draft.toolName.trim())}
              onClick={() =>
                void run(async () => {
                  const [kind, id] = draft.subject.split(':')
                  await apiFetch('/v1/tool-policy/rules', {
                    method: 'POST',
                    body: JSON.stringify({
                      mcpServerId: draft.connector,
                      selectorKind: draft.selector,
                      ...(draft.selector === 'name' ? { toolName: draft.toolName.trim() } : {}),
                      subjectKind: kind,
                      ...(id ? { subjectId: id } : {}),
                      effect: draft.effect,
                      ...(draft.reason.trim() ? { reason: draft.reason.trim() } : {}),
                    }),
                  })
                  setDraft({ ...EMPTY_RULE, connector: draft.connector })
                  setAdding(false)
                })
              }
            >
              Add rule
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </section>
      ) : null}

      <section className="card flex flex-col gap-4 px-6 py-5">
        <div className="flex flex-wrap justify-between gap-3">
          <h2 className="m-0 text-base font-semibold">Check a call</h2>
          <span className="text-[13px] text-muted-foreground">Test before a member hits it</span>
        </div>
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr))]">
          <div>
            <label className="label" htmlFor="check-member">
              Member
            </label>
            <SearchableSelect
              id="check-member"
              value={check.member}
              onValueChange={(next) => setCheck({ ...check, member: next })}
              emptyOptionLabel="Everyone (no Team)"
              searchPlaceholder="Search members…"
              options={subjects.members.map((m) => ({
                value: m.id,
                label: m.name ?? m.email,
                hint: m.name ? m.email : undefined,
              }))}
            />
          </div>
          <div>
            <label className="label" htmlFor="check-ai">
              AI tool
            </label>
            <SearchableSelect
              id="check-ai"
              value={check.aiTool}
              onValueChange={(next) => setCheck({ ...check, aiTool: next })}
              emptyOptionLabel="Any"
              searchPlaceholder="Search AI tools…"
              options={subjects.agentClients.map((a) => ({ value: a.id, label: a.label ?? a.value }))}
            />
          </div>
          <div>
            <label className="label" htmlFor="check-tool">
              Tool
            </label>
            <SearchableSelect
              id="check-tool"
              mono
              value={check.target}
              onValueChange={(next) => setCheck({ ...check, target: next })}
              placeholder={catalog.length === 0 ? 'Test a connector to list its tools' : 'Choose a tool…'}
              searchPlaceholder="Search tools…"
              disabled={catalog.length === 0}
              options={catalog.map((c) => ({
                value: `${c.server}/${c.tool}`,
                label: `${c.server} · ${c.tool}`,
              }))}
            />
          </div>
        </div>
        {result ? (
          <div
            role="status"
            className={`flex flex-wrap items-center gap-3.5 rounded-[10px] border px-4 py-3.5 ${result.effect === 'allow' ? 'border-allowed-line bg-allowed-soft' : 'border-denied-line bg-denied-soft'}`}
          >
            <span className={`${result.effect === 'allow' ? 'badge b-allow' : 'badge b-deny'} h-7 px-3 text-[13px]`}>{result.effect === 'allow' ? 'allowed' : 'denied'}</span>
            <span className="flex-[1_1_320px]">
              {winner
                ? `${result.effect === 'allow' ? 'Allowed' : 'Denied'} by rule #${number.get(winner.id)}: ${describe(winner).selector} for ${subjectText(winner).toLowerCase()}. `
                : result.effect === 'deny'
                  ? 'This tool is off until a rule allows it by name. '
                  : 'No rule matches, so it is allowed. '}
              {result.effect === 'allow' ? `${whoName} sees it in ${aiLabel}.` : `${whoName} won’t see it in ${aiLabel}.`}
              {result.tool.inCatalog ? '' : ' This tool is not in the captured catalog, so only name and all-tools rules can match it.'}
            </span>
          </div>
        ) : null}
        {matches.length ? (
          <div className="flex flex-col gap-1.5">
            <span className="kicker">Rules that match</span>
            {[...matches]
              .sort((a, b) => RANK[b.selectorKind] - RANK[a.selectorKind])
              .map((r) => (
                <div key={r.id} className={`flex flex-wrap items-center gap-2.5 ${r.id === winner?.id ? '' : 'opacity-70'}`}>
                  <span className="mono text-xs text-muted-foreground">#{number.get(r.id)}</span>
                  <span className={r.effect === 'allow' ? 'badge b-allow' : 'badge b-deny'}>{r.effect}</span>
                  <span>
                    {describe(r).selector} · {subjectText(r)}
                  </span>
                  <span className="text-[13px] text-muted-foreground">{r.id === winner?.id ? 'wins — most specific' : 'less specific'}</span>
                </div>
              ))}
          </div>
        ) : null}
      </section>

      {filterConnector ? (
        <div className="flex items-center gap-3">
          <span className="chip chip-on">{nameOf(filterConnector)}</span>
          <Link href="/policies" className="text-[13px]">
            Show every connector
          </Link>
        </div>
      ) : null}

      {rules === null ? (
        <div className="card h-40 animate-pulse" aria-label="Loading rules" />
      ) : shown.length === 0 ? (
        <div className="card card-dashed p-10 text-center text-muted-foreground">No rules yet: every tool is allowed. Presets on a connector add the first ones.</div>
      ) : (
        <div className="card overflow-x-auto">
          <table className="tbl min-w-[900px]">
            <thead>
              <tr>
                <th>#</th>
                <th>Connector</th>
                <th>Tools</th>
                <th>Applies to</th>
                <th>Effect</th>
                <th>Why it exists</th>
                <th>Changed</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const d = describe(r)
                return (
                  <tr key={r.id} className={r.id === winner?.id ? 'bg-secondary' : ''}>
                    <td className="mono text-xs text-muted-foreground">{number.get(r.id)}</td>
                    <td>
                      <Link
                        href={r.mcpServerId === 'checkrail' ? '/ai-tools#checkrail-mcp' : `/connectors/${r.mcpServerId}?tab=policy`}
                        className="font-medium text-foreground no-underline hover:text-allowed">
                        {nameOf(r.mcpServerId)}
                      </Link>
                    </td>
                    <td>
                      <span className={r.selectorKind === 'name' ? 'mono text-[13px]' : r.selectorKind === 'destructive' ? 'badge b-deny' : 'badge'}>{d.selector}</span>
                    </td>
                    <td>{subjectText(r)}</td>
                    <td>
                      <span className={r.effect === 'allow' ? 'badge b-allow' : 'badge b-deny'}>{r.effect}</span>
                    </td>
                    <td className="text-muted-foreground">{why(r, all)}</td>
                    <td className="text-[13px] text-muted-foreground">
                      {r.updatedAt ? new Date(r.updatedAt).toLocaleDateString([], { day: 'numeric', month: 'short' }) : ''}
                      {r.createdBy.name ? ` · ${r.createdBy.name}` : ''}
                    </td>
                    <td className="text-right">
                      <button type="button" className="btn btn-sm btn-ghost" disabled={busy} aria-label={`Remove rule ${number.get(r.id)}`} onClick={() => void run(() => apiFetch(`/v1/tool-policy/rules/${r.id}`, { method: 'DELETE' }))}>
                        Remove
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <span className="text-[13px] text-muted-foreground">
        Rules are edited here or on a connector’s Policy tab — never through an AI tool. Every change is in the audit log.
      </span>
    </>
  )
}
