'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Check, Plus, Search, Sparkles, X } from 'lucide-react'
import { parse as parseYaml, stringify } from 'yaml'
import { AudiencePicker, isNobody, reach, whoText, type Audience } from '@/components/audience-picker'
import { STATUS_LABEL, type CatalogConnector, type CatalogSkill, type Connector } from '@/components/connectors/types'
import { VendorLogo } from '@/components/connectors/vendor-logo'
import { YamlEditor } from '@/components/yaml-editor'
import { apiFetch, ApiError } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { useSession } from '@/lib/session'
import {
  addableVersion,
  CLIENTS,
  editPath,
  emptyManifest,
  entryId,
  manifestChanges,
  slugify,
  withServers,
  withSkills,
  type AudienceOptions,
  type Manifest,
  type ManifestIssue,
  type PackRow,
  type Rollout,
} from './bundle'

const STEPS = [
  ['What’s in it', 'Skills and connectors'],
  ['Who gets it', 'Teams and apps'],
  ['Check & send', 'One review for all of it'],
] as const

const NOBODY: Audience = { allMembers: false, teamIds: [] }
/** Marketplace entries shown before "Show all"; a search shows every match. */
const PREVIEW = 6

export interface ComposerDraft {
  bundle: { id: string; slug: string; displayName: string; description: string | null; rollout: Rollout }
  version: { id: string; version: number; manifest: Manifest }
  /** What people have now, when this draft replaces it. */
  live: { version: number; manifest: Manifest } | null
  /** The reviewer's note when it was sent back. */
  sentBack: string | null
}

type Pick = {
  key: string
  name: string
  description: string
  icon: string | null
  skill: boolean
  on: boolean
  badge: [string, string] | null
  blocked?: string
  toggle: () => void | Promise<void>
}

/**
 * Building a Bundle, start to finish: what's in it → who gets it → check and send (ADR-0033).
 * The draft is saved each time a step is finished, so leaving halfway keeps the work. A skill or
 * connector picked from the Marketplace is added to the org on the spot.
 */
export function BundleComposer({ draft }: { draft: ComposerDraft | null }) {
  const router = useRouter()
  const params = useSearchParams()
  const { hasRole } = useSession()
  const isAdmin = hasRole('admin')
  const live = draft?.bundle.rollout.live ?? false

  const [step, setStep] = useState(() => (draft ? Math.min(Math.max(Number(params.get('step') ?? 1) - 1, 0), 2) || 0 : 0))
  const [name, setName] = useState(draft?.bundle.displayName ?? '')
  const [description, setDescription] = useState(draft?.bundle.description ?? '')
  const [manifest, setManifest] = useState<Manifest>(() => draft?.version.manifest ?? emptyManifest())
  const [audience, setAudience] = useState<Audience>(draft?.bundle.rollout.audience ?? NOBODY)
  const [yaml, setYaml] = useState<string | null>(null)
  const [yamlError, setYamlError] = useState<string | null>(null)

  const [packs, setPacks] = useState<PackRow[]>([])
  const [connectors, setConnectors] = useState<Connector[]>([])
  const [market, setMarket] = useState<{ connectors: CatalogConnector[]; skills: CatalogSkill[] }>({ connectors: [], skills: [] })
  const [options, setOptions] = useState<AudienceOptions>({ teams: [], members: 0 })
  const [loaded, setLoaded] = useState(false)

  const [tab, setTab] = useState<'skills' | 'connectors'>('skills')
  const [query, setQuery] = useState('')
  const [showAll, setShowAll] = useState(false)
  const [issues, setIssues] = useState<ManifestIssue[]>([])
  const [adding, setAdding] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadConnectors = useCallback(() => apiFetch<{ connectors: Connector[] }>('/v1/connectors').then((r) => setConnectors(r.connectors)), [])
  useEffect(() => {
    Promise.all([
      loadConnectors(),
      apiFetch<{ skillPacks: PackRow[] }>('/v1/skill-packs').then((r) => setPacks(r.skillPacks)),
      apiFetch<{ connectors: CatalogConnector[]; skills: CatalogSkill[] }>('/v1/marketplace').then(setMarket),
      apiFetch<AudienceOptions>('/v1/bundles/audience-options').then(setOptions),
    ])
      .then(() => setLoaded(true))
      .catch((e) => setError(formatApiError(e)))
  }, [loadConnectors])
  // A connector set up in another tab is ready when you come back to this one.
  useEffect(() => {
    const refresh = () => void loadConnectors().catch(() => undefined)
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [loadConnectors])

  // The same checks the API makes on save, while you pick.
  useEffect(() => {
    let stale = false
    const timer = setTimeout(() => {
      apiFetch<{ issues: ManifestIssue[] }>('/v1/bundles/validate-manifest', { method: 'POST', body: JSON.stringify({ manifest }) })
        .then((r) => !stale && setIssues(r.issues))
        .catch(() => undefined) // Saving checks again and says what is wrong.
    }, 300)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [manifest])

  // A change made outside the YAML editor (cart, notices, apps) shows up in its text; otherwise the next keystroke would undo it.
  const typed = useRef(manifest)
  useEffect(() => {
    if (yaml === null || manifest === typed.current) return
    typed.current = manifest
    setYaml(stringify(manifest))
    setYamlError(null)
  }, [manifest, yaml])

  const servers = manifest.spec.mcpServers ?? []
  const skills = manifest.spec.skillPackRefs ?? []
  const packOf = (ref: string) => packs.find((p) => p.slug === ref || p.id === ref)
  const connectorOf = (slug: string) => connectors.find((c) => c.slug === slug)
  const hasSkill = (p: PackRow) => skills.some((r) => r.skillPackId === p.slug || r.skillPackId === p.id)
  const nameOf = (id: string) => connectorOf(id)?.name ?? packOf(id)?.displayName ?? id

  const addServer = (slug: string) =>
    setManifest((m) => ((m.spec.mcpServers ?? []).some((e) => entryId(e) === slug) ? m : withServers(m, [...(m.spec.mcpServers ?? []), { connectorRef: slug }])))
  const removeServer = (id: string) => setManifest((m) => withServers(m, (m.spec.mcpServers ?? []).filter((e) => entryId(e) !== id)))
  const addSkillRef = (skillPackId: string, version: number) =>
    setManifest((m) =>
      (m.spec.skillPackRefs ?? []).some((r) => r.skillPackId === skillPackId) ? m : withSkills(m, [...(m.spec.skillPackRefs ?? []), { skillPackId, version }]),
    )
  const removeSkill = (ref: string) => setManifest((m) => withSkills(m, (m.spec.skillPackRefs ?? []).filter((r) => r.skillPackId !== ref)))

  async function whileAdding(key: string, action: () => Promise<void>) {
    setAdding(key)
    setError(null)
    try {
      await action()
    } catch (e) {
      setError(formatApiError(e))
    } finally {
      setAdding(null)
    }
  }

  const importSkill = (slug: string) =>
    whileAdding(`skill:${slug}`, async () => {
      const r = await apiFetch<{ skillPackVersion: { version: number } }>(`/v1/marketplace/skills/${encodeURIComponent(slug)}`, { method: 'POST', body: '{}' })
      setPacks((await apiFetch<{ skillPacks: PackRow[] }>('/v1/skill-packs')).skillPacks)
      addSkillRef(slug, r.skillPackVersion.version)
    })
  const importConnector = (c: CatalogConnector) =>
    whileAdding(`connector:${c.slug}`, async () => {
      const type = c.signIn === 'headers' ? 'static_headers' : c.signIn === 'none' ? 'none' : 'oauth'
      await apiFetch('/v1/connectors', {
        method: 'POST',
        body: JSON.stringify({
          slug: c.slug,
          name: c.name,
          url: c.url,
          transport: c.transport,
          auth: type === 'oauth' ? { type, scopes: c.scopes.split(/[\s,]+/).filter(Boolean) } : { type },
        }),
      })
      await loadConnectors()
      addServer(c.slug)
    })
  const canAddSkill = (slug: string) => {
    const pack = packOf(slug)
    return pack ? addableVersion(pack) !== null : market.skills.some((s) => s.slug === slug)
  }
  /** By slug or skill name, from the org first, then the Marketplace. False when neither has it. */
  function addSkill(slug: string) {
    const pack = packOf(slug)
    const version = pack ? addableVersion(pack) : null
    if (pack && version) addSkillRef(pack.slug, version)
    else if (!pack && market.skills.some((s) => s.slug === slug)) void importSkill(slug)
    else return false
    return true
  }

  // Arriving from "Add to a bundle" in the Marketplace: that item is already in.
  const preset = useRef(false)
  useEffect(() => {
    if (!loaded || preset.current) return
    preset.current = true
    const slug = params.get('skill')
    if (!slug) return
    if (!addSkill(slug)) setError(`${slug} can’t be added right now: it is archived, or in another review.`)
    window.history.replaceState(null, '', window.location.pathname)
    // Once, when the catalog is here.
  }, [loaded])

  // --- What can be picked ------------------------------------------------------

  const needle = query.trim().toLowerCase()
  const hit = (...xs: (string | null | undefined)[]) => !needle || xs.join(' ').toLowerCase().includes(needle)
  const marketSkill = new Map(market.skills.map((s) => [s.slug, s]))

  const orgSkills: Pick[] = packs
    .filter((p) => p.latestVersion && hit(p.displayName, p.slug, p.description))
    .map((p) => {
      const version = addableVersion(p)
      // An approved version is published with the bundle; a draft is reviewed with it.
      const reviewed = Boolean(p.latestPublishedVersion) || p.latestVersion!.status === 'approved'
      return {
        key: `skill:${p.slug}`,
        name: p.displayName,
        description: p.description ?? '',
        icon: marketSkill.get(p.slug)?.icon ?? null,
        skill: true,
        on: hasSkill(p),
        badge: reviewed ? [`v${version}`, 'badge'] : version ? ['New · reviewed with this bundle', 'badge b-pend'] : ['In another review', 'badge b-pend'],
        blocked: version || hasSkill(p) ? undefined : 'Wait for its current review to finish',
        toggle: () => (hasSkill(p) ? (removeSkill(p.slug), removeSkill(p.id)) : addSkillRef(p.slug, version!)),
      }
    })
  const marketSkills: Pick[] = market.skills
    .filter((s) => !packs.some((p) => p.slug === s.slug) && hit(s.slug, s.publisher, s.category, s.description))
    .map((s) => ({
      key: `skill:${s.slug}`,
      name: s.slug,
      description: s.description,
      icon: s.icon ?? null,
      skill: true,
      on: false,
      badge: null,
      toggle: () => importSkill(s.slug),
    }))
  const orgConnectors: Pick[] = connectors
    .filter((c) => c.status !== 'disabled' && hit(c.name, c.slug, c.description))
    .map((c) => {
      const on = servers.some((e) => entryId(e) === c.slug)
      return {
        key: `connector:${c.slug}`,
        name: c.name,
        description: c.description ?? '',
        icon: c.icon ?? null,
        skill: false,
        on,
        badge: c.status === 'enabled' ? ['Enabled', 'badge b-allow'] : [STATUS_LABEL[c.status], 'badge b-key'],
        toggle: () => (on ? removeServer(c.slug) : addServer(c.slug)),
      }
    })
  const marketConnectors: Pick[] = market.connectors
    .filter((c) => !c.unavailable && !connectors.some((x) => x.slug === c.slug) && hit(c.name, c.publisher, c.category, c.description))
    .map((c) => ({
      key: `connector:${c.slug}`,
      name: c.name,
      description: c.description,
      icon: c.icon ?? null,
      skill: false,
      on: false,
      badge: ['Needs setup', 'badge b-key'],
      toggle: () => importConnector(c),
    }))
  const [mine, fromMarket] = tab === 'skills' ? [orgSkills, marketSkills] : [orgConnectors, marketConnectors]
  const shownMarket = needle || showAll ? fromMarket : fromMarket.slice(0, PREVIEW)

  // --- Checks ------------------------------------------------------------------

  const missing = [...new Set(issues.flatMap((i) => (i.dependency ? [i.dependency] : [])))]
  const otherIssues = issues.filter((i) => !i.dependency)
  const notEnabled = servers.flatMap((e) => {
    const c = 'connectorRef' in e ? connectorOf(e.connectorRef) : undefined
    return c && c.status !== 'enabled' ? [c] : []
  })
  const newSkills = skills.filter((r) => {
    const p = packOf(r.skillPackId)
    return p && r.version !== p.latestPublishedVersion && r.version === p.latestVersion?.version && ['draft', 'rejected'].includes(p.latestVersion.status)
  })
  const outdated = skills.flatMap((r) => {
    const p = packOf(r.skillPackId)
    return p?.latestPublishedVersion && p.latestPublishedVersion > r.version ? [{ ref: r.skillPackId, name: p.displayName, from: r.version, to: p.latestPublishedVersion }] : []
  })
  const count = servers.length + skills.length
  const changes = useMemo(
    () => (draft?.live ? manifestChanges(draft.live.manifest, manifest, nameOf) : null),
    // nameOf reads the two catalogs.
    [draft, manifest, connectors, packs],
  )
  const nobody = isNobody(audience)
  const contentsBlocker = !name.trim()
    ? 'Give it a name'
    : count === 0
      ? 'Pick at least one skill or connector'
      : yamlError
        ? 'Fix the YAML'
        : missing.length
          ? 'Add the missing skills'
          : otherIssues.length
            ? 'Fix the problems above'
            : null
  const audienceBlocker = nobody ? 'Choose who gets it' : manifest.spec.clientTargets.length === 0 ? 'Choose at least one app' : null
  const blockers = [contentsBlocker, audienceBlocker, contentsBlocker ?? audienceBlocker]
  const who = whoText(audience, options.teams)
  const reached = reach(audience, options.teams, options.members)

  // --- Saving ------------------------------------------------------------------

  /** Saves everything and returns where the draft lives; a new Bundle and its first version are created together. */
  async function save(): Promise<{ bundleId: string; versionId: string }> {
    const fields = { displayName: name.trim(), description: description.trim() }
    const named = (slug: string): Manifest => ({
      ...manifest,
      metadata: { ...manifest.metadata, name: slug, displayName: fields.displayName.slice(0, 120), description: fields.description || undefined },
    })
    if (draft) {
      await apiFetch(`/v1/bundle-versions/${draft.version.id}`, { method: 'PATCH', body: JSON.stringify({ manifest: named(manifest.metadata.name) }) })
      await apiFetch(`/v1/bundles/${draft.bundle.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ ...fields, ...(live ? {} : { audience }) }),
      })
      return { bundleId: draft.bundle.id, versionId: draft.version.id }
    }
    const base = slugify(name)
    for (let n = 1; ; n++) {
      const slug = n === 1 ? base : `${base}-${n}`
      try {
        const r = await apiFetch<{ bundle: { id: string }; bundleVersion: { id: string } }>('/v1/bundles', {
          method: 'POST',
          body: JSON.stringify({ slug, ...fields, audience, manifest: named(slug) }),
        })
        return { bundleId: r.bundle.id, versionId: r.bundleVersion.id }
      } catch (e) {
        // Another bundle has this id: the name may repeat, the id gets a number.
        if (!(e instanceof ApiError && e.message === 'slug_taken' && n < 20)) throw e
      }
    }
  }

  /** Stays busy after a success that leaves the page, so a second click cannot save or send twice. */
  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (e) {
      setError(formatApiError(e))
      setBusy(false)
    }
  }
  const goTo = (next: number) =>
    run(async () => {
      const { bundleId, versionId } = await save()
      router.replace(`${editPath(bundleId, versionId)}?step=${next + 1}`, { scroll: false })
      window.scrollTo({ top: 0 })
      // A new bundle's page takes over from here; moving on before it does would lose what is picked meanwhile.
      if (!draft) return
      setStep(next)
      setBusy(false)
    })
  const saveAndClose = () =>
    run(async () => {
      const { bundleId } = await save()
      router.push(`/bundles/${bundleId}`)
    })
  const send = () =>
    run(async () => {
      const { bundleId, versionId } = await save()
      await apiFetch('/v1/review-requests', { method: 'POST', body: JSON.stringify({ bundleVersionId: versionId }) })
      router.push(`/bundles/${bundleId}`)
    })

  function editYaml(text: string) {
    setYaml(text)
    try {
      const next = parseYaml(text) as Manifest | null
      if (!next?.spec || !next.metadata || !Array.isArray(next.spec.clientTargets)) throw new Error('needs metadata, spec and spec.clientTargets')
      setYamlError(null)
      typed.current = next
      setManifest(next)
    } catch (e) {
      setYamlError(e instanceof Error ? e.message : 'Not valid YAML')
    }
  }

  const canOpen = (i: number) => i <= step || blockers.slice(0, i).every((b) => !b)
  const pickButton = (p: Pick) => (
    <button
      key={p.key}
      type="button"
      className={`${p.on ? 'pick pick-on' : 'pick'} items-start disabled:cursor-not-allowed disabled:opacity-60`}
      aria-pressed={p.on}
      disabled={adding !== null || Boolean(p.blocked)}
      title={p.blocked}
      onClick={() => void p.toggle()}
    >
      <ItemLogo skill={p.skill} name={p.name} icon={p.icon} />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <b className="truncate font-semibold">{p.name}</b>
        {p.description ? <span className="line-clamp-2 text-[13px] text-muted-foreground">{p.description}</span> : null}
        {p.badge ? <span className={`${p.badge[1]} self-start`}>{p.badge[0]}</span> : null}
      </span>
      <span className={`num ${p.on ? 'num-done' : ''}`} aria-hidden>
        {p.on ? <Check className="size-3.5" /> : <Plus className={`size-3.5 ${adding === p.key ? 'animate-spin' : ''}`} />}
      </span>
    </button>
  )
  const grid = 'grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(260px,100%),1fr))]'

  return (
    <>
      <div className="flex flex-col gap-1">
        <Link href={draft ? `/bundles/${draft.bundle.id}` : '/bundles'} className="text-[13px] no-underline">
          ← {draft ? draft.bundle.displayName : 'Bundles'}
        </Link>
        <h1 className="m-0 text-[28px] leading-9 font-semibold">{draft?.live ? `Change ${draft.bundle.displayName}` : draft ? draft.bundle.displayName : 'New bundle'}</h1>
        {draft?.live ? (
          <p className="m-0 text-muted-foreground">
            You’re preparing v{draft.version.version}. {capital(who)} keep{audience.allMembers || audience.teamIds.length !== 1 ? '' : 's'} v{draft.live.version} until this one goes live.
          </p>
        ) : null}
      </div>
      {draft?.sentBack ? (
        <div role="status" className="rounded-[10px] border border-denied-line bg-denied-soft px-4 py-3.5">
          <b>Sent back by the reviewer:</b> {draft.sentBack}
        </div>
      ) : null}

      <div className="flex flex-wrap items-start gap-6">
        <div className="flex max-w-[300px] flex-[1_1_240px] flex-col gap-4 max-md:max-w-none">
          <ol aria-label="Steps" className="card m-0 flex list-none flex-col gap-0.5 p-3">
            {STEPS.map(([title, sub], i) => (
              <li key={title} aria-current={i === step ? 'step' : undefined}>
                <button
                  type="button"
                  className={`step w-full cursor-pointer border-0 text-left text-foreground disabled:cursor-default ${i === step ? 'bg-allowed-soft' : 'bg-transparent'}`}
                  disabled={busy || i === step || !canOpen(i)}
                  onClick={() => void goTo(i)}
                >
                  <span className={`num ${i < step ? 'num-done' : i === step ? 'num-next' : ''}`}>{i < step ? '✓' : i + 1}</span>
                  <span className="flex flex-col">
                    <b className="font-medium">{title}</b>
                    <span className="text-xs leading-4 text-muted-foreground">{sub}</span>
                  </span>
                </button>
              </li>
            ))}
          </ol>
          <section className="card flex flex-col gap-1 p-4" aria-label="In this bundle" aria-live="polite">
            <span className="kicker pb-1">In this bundle · {count}</span>
            {count === 0 ? <span className="text-[13px] text-muted-foreground">Nothing yet. What you pick shows up here.</span> : null}
            {skills.map((r) => (
              <CartRow key={`s-${r.skillPackId}`} name={packOf(r.skillPackId)?.displayName ?? r.skillPackId} note={`skill · v${r.version}`} disabled={Boolean(yamlError)} onRemove={() => removeSkill(r.skillPackId)} />
            ))}
            {servers.map((e) => (
              <CartRow
                key={`m-${entryId(e)}`}
                name={e.displayName ?? nameOf(entryId(e))}
                note={'connectorRef' in e ? 'connector' : 'laptop only'}
                disabled={Boolean(yamlError)}
                onRemove={() => removeServer(entryId(e))}
              />
            ))}
          </section>
        </div>

        <section className="card flex min-w-0 flex-[999_1_520px] flex-col gap-6 p-7 max-sm:p-5">
          {error ? (
            <p role="alert" className="m-0 text-denied">
              {error}
            </p>
          ) : null}

          {step === 0 ? (
            <>
              <Heading n={1} title="What’s in it?">
                Pick the skills and connectors these people need. Anything from the Marketplace is added to your organization for you.
              </Heading>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="bundle-name">
                    Name
                  </label>
                  <input id="bundle-name" className="input" maxLength={120} placeholder="Engineering baseline" value={name} onChange={(e) => setName(e.target.value)} />
                </div>
                <div>
                  <label className="label" htmlFor="bundle-description">
                    What it’s for (optional)
                  </label>
                  <input
                    id="bundle-description"
                    className="input"
                    maxLength={2000}
                    placeholder="Everything an engineer needs on day one"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                </div>
              </div>

              {yaml !== null ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="label m-0">Manifest (YAML)</span>
                    <button type="button" className="btn btn-sm" disabled={Boolean(yamlError)} onClick={() => setYaml(null)}>
                      Back to picking
                    </button>
                  </div>
                  <YamlEditor value={yaml} onChange={editYaml} skillPackCatalog={packs} />
                  {yamlError ? <p className="m-0 text-denied">{yamlError}</p> : null}
                </div>
              ) : (
                <div className="flex flex-col gap-4">
                  <div className="relative">
                    <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                    <label htmlFor="bundle-search" className="sr-only">
                      Search skills and connectors
                    </label>
                    <input
                      id="bundle-search"
                      className="input pl-9"
                      type="search"
                      placeholder="Search skills and connectors, yours and the Marketplace’s"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                  </div>
                  <div className="tabs" role="tablist" aria-label="Kind">
                    {(
                      [
                        ['skills', 'Skills', orgSkills.length + marketSkills.length],
                        ['connectors', 'Connectors', orgConnectors.length + marketConnectors.length],
                      ] as const
                    ).map(([t, label, n]) => (
                      <button
                        key={t}
                        type="button"
                        role="tab"
                        aria-selected={tab === t}
                        className={tab === t ? 'tab tab-on' : 'tab'}
                        onClick={() => {
                          setTab(t)
                          setShowAll(false)
                        }}
                      >
                        {label} <span className="font-normal text-muted-foreground">{loaded ? n : ''}</span>
                      </button>
                    ))}
                  </div>
                  {!loaded && !error ? <div className="h-32 animate-pulse rounded-xl bg-secondary" aria-label="Loading what you can pick" /> : null}
                  {mine.length ? (
                    <div className="flex flex-col gap-2.5" role="group" aria-label="In your organization">
                      <span className="kicker">In your organization</span>
                      <div className={grid}>{mine.map(pickButton)}</div>
                    </div>
                  ) : null}
                  {fromMarket.length ? (
                    <div className="flex flex-col gap-2.5" role="group" aria-label="From the Marketplace">
                      <span className="kicker">From the Marketplace</span>
                      <div className={grid}>{shownMarket.map(pickButton)}</div>
                      {shownMarket.length < fromMarket.length ? (
                        <button type="button" className="btn btn-sm self-start" onClick={() => setShowAll(true)}>
                          Show all {fromMarket.length}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  {loaded && mine.length + fromMarket.length === 0 ? (
                    <p className="m-0 text-muted-foreground">
                      {needle ? `No ${tab} match “${query.trim()}”. ` : `No ${tab} yet. `}
                      {tab === 'skills' ? (
                        <Link href="/skill-packs/new" target="_blank">
                          Upload or import a skill
                        </Link>
                      ) : (
                        <Link href="/connectors/new?template=custom" target="_blank">
                          Add a connector by URL
                        </Link>
                      )}
                    </p>
                  ) : null}
                  <button type="button" className="btn btn-ghost btn-sm self-start" title="For laptop-only servers and per-app settings" onClick={() => {
                      typed.current = manifest
                      setYaml(stringify(manifest))
                    }}>
                    Advanced: edit as YAML
                  </button>
                </div>
              )}

              {(yamlError ? [] : missing).map((dep) => (
                <Notice key={dep} action={canAddSkill(dep) ? { label: `Add ${dep}`, busy: adding !== null, run: () => void addSkill(dep) } : undefined}>
                  A skill you picked also needs <b>{dep}</b>.{' '}
                  {canAddSkill(dep) ? null : packOf(dep) ? (
                    'It is in another review: add it when that finishes.'
                  ) : (
                    <>
                      It isn’t in your organization or the Marketplace: open the skill under <Link href="/skill-packs">Skill packs</Link> and import its missing dependencies.
                    </>
                  )}
                </Notice>
              ))}
              {otherIssues.map((i) => (
                <p key={`${i.path}-${i.message}`} className="m-0 text-denied">
                  {i.message}
                </p>
              ))}
              {(yamlError ? [] : outdated).map((o) => (
                <Notice
                  key={o.ref}
                  action={{
                    label: `Use v${o.to}`,
                    run: () => setManifest((m) => withSkills(m, (m.spec.skillPackRefs ?? []).map((r) => (r.skillPackId === o.ref ? { ...r, version: o.to } : r)))),
                  }}
                >
                  <b>{o.name}</b> has a newer version: this bundle uses v{o.from}, v{o.to} is published.
                </Notice>
              ))}
            </>
          ) : null}

          {step === 1 ? (
            <>
              <Heading n={2} title="Who gets it?">
                {live ? 'This version replaces the current one for the same people.' : 'Chosen once, here. It goes live for them as soon as it’s approved and an admin confirms.'}
              </Heading>
              {live ? (
                <div className="rounded-[10px] border border-allowed-line bg-allowed-soft px-4 py-3.5">
                  <b>{capital(who)}</b> · {reached.text}.{' '}
                  {isAdmin ? <Link href={`/bundles/${draft!.bundle.id}`}>Change who has it on the bundle page</Link> : 'An admin can change this on the bundle page.'}
                </div>
              ) : (
                <>
                  <AudiencePicker value={audience} onChange={setAudience} teams={options.teams} members={options.members} legend="People" />
                  {nobody ? null : (
                    <div className="rounded-[10px] border border-allowed-line bg-allowed-soft px-4 py-3.5">
                      <b>{reached.text}</b> will get this bundle on their laptops.
                    </div>
                  )}
                </>
              )}
              <fieldset className="m-0 flex flex-col gap-2.5 border-0 p-0">
                <legend className="label">Apps to set up on their laptops</legend>
                <div className="flex flex-wrap gap-2">
                  {Object.entries(CLIENTS)
                    .filter(([id]) => id !== 'gemini-cli' || manifest.spec.clientTargets.includes(id))
                    .map(([id, c]) => {
                      const on = manifest.spec.clientTargets.includes(id)
                      return (
                        <button
                          key={id}
                          type="button"
                          className={on ? 'chip chip-on' : 'chip'}
                          aria-pressed={on}
                          onClick={() =>
                            setManifest((m) => ({
                              ...m,
                              spec: { ...m.spec, clientTargets: on ? m.spec.clientTargets.filter((t) => t !== id) : [...m.spec.clientTargets, id] },
                            }))
                          }
                        >
                          {on ? <Check className="size-3.5" aria-hidden /> : null}
                          {c.name}
                        </button>
                      )
                    })}
                </div>
              </fieldset>
            </>
          ) : null}

          {step === 2 ? (
            <>
              <Heading n={3} title="Check & send">
                One review covers the bundle and every new skill in it.
              </Heading>
              <div className="flex flex-col">
                <SummaryRow label="Bundle" onEdit={() => setStep(0)}>
                  <b>{name}</b>
                </SummaryRow>
                <SummaryRow label="What’s in it" onEdit={() => setStep(0)}>
                  {[...skills.map((r) => packOf(r.skillPackId)?.displayName ?? r.skillPackId), ...servers.map((e) => e.displayName ?? nameOf(entryId(e)))].join(', ') || 'Nothing yet'}
                </SummaryRow>
                <SummaryRow label="Who gets it" onEdit={() => setStep(1)}>
                  {capital(who)} {nobody ? '' : `· ${reached.text}`}
                </SummaryRow>
                <SummaryRow label="Apps" onEdit={() => setStep(1)}>
                  {manifest.spec.clientTargets.map((t) => CLIENTS[t]?.name ?? t).join(', ')}
                </SummaryRow>
                {changes ? (
                  <SummaryRow label={`Changes from v${draft!.live!.version}`}>
                    {changes.length === 0 ? 'None yet: this is the same as what people have now.' : null}
                    {changes.map((c) => (
                      <span key={`${c.kind}-${c.what}`} className="block">
                        <span className={c.kind === 'removed' ? 'text-denied' : 'text-allowed'}>{capital(c.kind)}</span> {c.what}
                      </span>
                    ))}
                  </SummaryRow>
                ) : null}
              </div>
              {notEnabled.map((c) => (
                <Notice key={c.slug} link={{ label: `Set up ${c.name}`, href: `/connectors/${encodeURIComponent(c.slug)}` }}>
                  <b>{c.name}</b> isn’t enabled yet ({STATUS_LABEL[c.status].toLowerCase()}). You can send the bundle now; it can’t go live until {c.name} is enabled.
                </Notice>
              ))}
              {newSkills.length ? (
                <p className="m-0 text-muted-foreground">
                  New in your organization, reviewed as part of this bundle: {newSkills.map((r) => packOf(r.skillPackId)?.displayName ?? r.skillPackId).join(', ')}.
                </p>
              ) : null}
              <div className="flex flex-col gap-2 rounded-[10px] border border-border bg-secondary px-4 py-3.5">
                <b>What happens next</b>
                <ol className="steps">
                  <li>
                    <span>A security reviewer checks it.</span>
                  </li>
                  <li>
                    <span>
                      An admin puts it live for {who}. Publishing and assigning happen together.
                    </span>
                  </li>
                  <li>
                    <span>Laptops pick it up at their next sync.</span>
                  </li>
                </ol>
              </div>
            </>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-5">
            {step > 0 ? (
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setStep(step - 1)}>
                Back
              </button>
            ) : (
              <Link className="btn btn-ghost" href={draft ? `/bundles/${draft.bundle.id}` : '/bundles'}>
                Cancel
              </Link>
            )}
            <div className="flex flex-wrap items-center justify-end gap-3">
              {blockers[step] ? <span className="text-[13px] text-muted-foreground">{blockers[step]}</span> : null}
              <button type="button" className="btn" disabled={busy || adding !== null || Boolean(contentsBlocker)} onClick={() => void saveAndClose()}>
                Save draft & close
              </button>
              {step < 2 ? (
                <button type="button" className="btn btn-primary" disabled={busy || adding !== null || Boolean(blockers[step])} onClick={() => void goTo(step + 1)}>
                  {busy ? 'Saving…' : 'Continue'}
                </button>
              ) : (
                <button type="button" className="btn btn-primary" disabled={busy || Boolean(blockers[2]) || changes?.length === 0} onClick={() => void send()}>
                  {busy ? 'Sending…' : 'Send for review'}
                </button>
              )}
            </div>
          </div>
        </section>
      </div>
    </>
  )
}

export const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export function ItemLogo({ skill, name, icon }: { skill: boolean; name: string; icon?: string | null }) {
  if (!skill || icon) return <VendorLogo name={name} icon={icon} className="logo" />
  return (
    <span className="logo bg-allowed-soft text-allowed" aria-hidden>
      <Sparkles className="size-4" />
    </span>
  )
}

function Heading({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="kicker">Step {n} of 3</span>
      <h2 className="m-0 text-xl font-semibold">{title}</h2>
      <p className="m-0 max-w-[640px] text-muted-foreground">{children}</p>
    </div>
  )
}

/** Disabled while the YAML has an error: a change now would replace the text being fixed. */
function CartRow({ name, note, disabled, onRemove }: { name: string; note: string; disabled: boolean; onRemove: () => void }) {
  return (
    <div className="flex items-center gap-2 py-1">
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{name}</span>
        <span className="block text-xs text-muted-foreground">{note}</span>
      </span>
      <button
        type="button"
        className="inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
        aria-label={`Remove ${name}`}
        disabled={disabled}
        onClick={onRemove}
      >
        <X className="size-4" aria-hidden />
      </button>
    </div>
  )
}

function SummaryRow({ label, onEdit, children }: { label: string; onEdit?: () => void; children: React.ReactNode }) {
  return (
    <div className="kv items-start">
      <span className="w-[130px] flex-none text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1">{children}</span>
      {onEdit ? (
        <button type="button" className="btn btn-ghost btn-sm -my-1.5" aria-label={`Edit ${label}`} onClick={onEdit}>
          Edit
        </button>
      ) : null}
    </div>
  )
}

/** Something to know, with the one thing that fixes it. */
export function Notice({
  children,
  action,
  link,
}: {
  children: React.ReactNode
  action?: { label: string; busy?: boolean; run: () => void }
  link?: { label: string; href: string }
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-[10px] border border-credential-line bg-credential-soft px-4 py-3">
      <span className="min-w-0 flex-[1_1_280px]">{children}</span>
      {action ? (
        <button type="button" className="btn btn-sm" disabled={action.busy} onClick={action.run}>
          {action.label}
        </button>
      ) : null}
      {link ? (
        <Link className="btn btn-sm" href={link.href} target="_blank">
          {link.label} ↗
        </Link>
      ) : null}
    </div>
  )
}
