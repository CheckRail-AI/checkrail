'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { BadgeCheck, Plus, Search, Sparkles } from 'lucide-react'
import { openDraft } from '@/components/bundles/bundle'
import { ConnectorStatusBadge } from '@/components/connectors/status'
import { SIGN_IN, entryOf, type CatalogConnector, type CatalogSkill, type Connector } from '@/components/connectors/types'
import { VendorLogo } from '@/components/connectors/vendor-logo'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { apiFetch, ApiError } from '@/lib/api'
import { useSession } from '@/lib/session'

type Tab = 'connectors' | 'skills'
type Catalog = { categories: string[]; connectors: CatalogConnector[]; skills: CatalogSkill[] }
type BundleRow = { id: string; displayName: string; latestVersion: { status: string } | null }
type PackRow = { id: string; slug: string; latestVersion: { id: string; status: string } | null }

const PACK_STATUS: Record<string, [string, string]> = {
  draft: ['Draft', 'badge b-pend'],
  pending_security: ['In review', 'badge b-pend'],
  approved: ['Approved', 'badge b-allow'],
  published: ['Published', 'badge b-allow'],
  rejected: ['Rejected', 'badge b-deny'],
}

/**
 * Marketplace: curated connectors and skills with everything filled in.
 * Adding one creates a draft that still goes to review. Starter kits join in phase 3.
 */
export default function MarketplacePage() {
  const { hasRole, loading, me } = useSession()
  const router = useRouter()
  const params = useSearchParams()
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [added, setAdded] = useState<Connector[]>([])
  const [packs, setPacks] = useState<Map<string, PackRow>>(new Map())
  const [bundles, setBundles] = useState<BundleRow[]>([])
  const [error, setError] = useState<string | null>(null)
  // The URL is the source of truth, so links to ?tab=skills and back/forward switch tabs.
  const tab: Tab = params.get('tab') === 'skills' ? 'skills' : 'connectors'
  const [cat, setCat] = useState('All')
  const [q, setQ] = useState('')
  const [adding, setAdding] = useState<string | null>(null)
  const allowed = hasRole('editor') || hasRole('security')
  const isEditor = hasRole('editor')
  // Bundles belong to CheckRail Agent; without it, connectors are all there is to add.
  const canBundle = isEditor && (me?.entitlements?.checkrailAgent ?? true)

  useEffect(() => {
    if (loading) return
    if (!allowed) {
      router.replace('/')
      return
    }
    Promise.all([
      apiFetch<Catalog>('/v1/marketplace'),
      apiFetch<{ connectors: Connector[] }>('/v1/connectors'),
      // Skill packs are editor-only; a security reviewer browses without per-org state.
      isEditor ? apiFetch<{ skillPacks: PackRow[] }>('/v1/skill-packs') : Promise.resolve({ skillPacks: [] as PackRow[] }),
      canBundle ? apiFetch<{ bundles: BundleRow[] }>('/v1/bundles') : Promise.resolve({ bundles: [] as BundleRow[] }),
    ])
      .then(([m, c, s, b]) => {
        setBundles(b.bundles)
        setCatalog(m)
        setAdded(c.connectors)
        setPacks(new Map(s.skillPacks.map((p) => [p.slug, p])))
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load the marketplace'))
  }, [allowed, isEditor, canBundle, loading, router])

  async function addSkill(slug: string) {
    setAdding(slug)
    setError(null)
    try {
      const r = await apiFetch<{ skillPackId: string; skillPackVersion: { id: string } }>(`/v1/marketplace/skills/${encodeURIComponent(slug)}`, {
        method: 'POST',
        body: '{}',
      })
      router.push(`/skill-packs/${r.skillPackId}/versions/${r.skillPackVersion.id}`)
    } catch (e) {
      const body = e instanceof ApiError ? (e.body as { detail?: string } | undefined) : undefined
      setError(body?.detail ?? (e instanceof Error ? e.message : 'Could not add the skill'))
      setAdding(null)
    }
  }

  /** Opens the bundle's draft with the skill already in it. */
  async function addToBundle(bundleId: string, slug: string) {
    setAdding(slug)
    setError(null)
    try {
      const href = await openDraft(bundleId)
      if (!href) throw new Error('That bundle is in review. Change it once the review is done.')
      router.push(`${href}?skill=${encodeURIComponent(slug)}`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not open the bundle')
      setAdding(null)
    }
  }

  const needle = q.trim().toLowerCase()
  const hit = (...xs: string[]) => !needle || xs.join(' ').toLowerCase().includes(needle)
  const connectorName = new Map((catalog?.connectors ?? []).map((c) => [c.slug, c.name]))
  const connectors = (catalog?.connectors ?? [])
    .filter((c) => hit(c.name, c.publisher, c.category, c.description))
    .sort((a, b) => Number(Boolean(a.unavailable)) - Number(Boolean(b.unavailable)))
  const skills = (catalog?.skills ?? []).filter((s) => hit(s.slug, s.publisher, s.category, s.description, ...s.uses.map((u) => connectorName.get(u) ?? u)))
  const items: { category: string; alsoIn?: string[] }[] = tab === 'connectors' ? connectors : skills
  // An entry belongs to its primary category and any it is also listed in.
  const inCategory = (x: { category: string; alsoIn?: string[] }, c: string) => x.category === c || Boolean(x.alsoIn?.includes(c))
  // Chips only for categories this tab has entries in.
  const used = (catalog?.categories ?? []).filter((x) => items.some((i) => inCategory(i, x)))
  const cats = ['All', ...used]
  // All: one section per category, so an entry can show under several. A chip shows just its section.
  const sections = (cat === 'All' ? used : [cat]).map((c) => ({ category: c, count: items.filter((i) => inCategory(i, c)).length }))
  const inSection = <T extends { category: string; alsoIn?: string[] }>(xs: T[], c: string) => xs.filter((x) => inCategory(x, c))
  const pickTab = (t: Tab) => {
    router.push(t === 'skills' ? '/marketplace?tab=skills' : '/marketplace', { scroll: false })
    setCat('All')
  }

  const connectorCard = (c: CatalogConnector) => {
                  const mine = added.filter((x) => entryOf(x, catalog?.connectors ?? []) === c)
                  if (c.unavailable) {
                    return (
                      <div key={c.slug} className="tile items-start opacity-60" aria-disabled="true">
                        <VendorLogo name={c.name} icon={c.icon} />
                        <span className="flex min-w-0 flex-col gap-1">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <b className="font-semibold">{c.name}</b>
                            <span className="badge b-pend">Not yet available</span>
                          </span>
                          <span className="line-clamp-2 text-muted-foreground">{c.description}</span>
                          <span className="text-xs text-muted-foreground">
                            By {c.publisher} · {c.unavailable}
                          </span>
                        </span>
                      </div>
                    )
                  }
                  const addHref = `/connectors/new?template=${encodeURIComponent(c.slug)}`
                  const only = mine.length === 1 ? mine[0]! : null
                  return (
                    <div key={c.slug} className="tile relative items-start">
                      <VendorLogo name={c.name} icon={c.icon} />
                      <div className={`flex min-w-0 flex-1 flex-col gap-1 ${mine.length ? '' : 'pr-10'}`}>
                        <span className="flex flex-wrap items-center gap-1.5">
                          {mine.length > 1 ? (
                            <b className="font-semibold">{c.name}</b>
                          ) : (
                            // Stretched over the tile: a click anywhere but "Add another" follows it.
                            <Link
                              className="font-semibold text-foreground no-underline after:absolute after:inset-0 after:rounded-xl"
                              href={only ? `/connectors/${encodeURIComponent(only.slug)}` : `${addHref}&from=marketplace`}
                            >
                              {c.name}
                            </Link>
                          )}
                          <BadgeCheck className="size-4 text-allowed" aria-label="Curated" />
                          {c.status === 'preview' ? <span className="badge b-pend">Preview</span> : null}
                          {only ? (
                            <span className="ml-auto">
                              <ConnectorStatusBadge status={only.status} />
                            </span>
                          ) : null}
                        </span>
                        <span className="line-clamp-2 text-muted-foreground">{c.description}</span>
                        <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          By {c.publisher}
                          <span className={SIGN_IN[c.signIn].cls}>{SIGN_IN[c.signIn].label}</span>
                        </span>
                        {mine.length > 1 ? (
                          <ul className="m-0 flex list-none flex-col gap-1.5 p-0 pt-1.5" aria-label={`Your ${c.name} connectors`}>
                            {mine.map((x) => (
                              <li key={x.id} className="flex items-center justify-between gap-2">
                                <Link className="name-link min-w-0 truncate" href={`/connectors/${encodeURIComponent(x.slug)}`}>
                                  {x.name}
                                </Link>
                                <ConnectorStatusBadge status={x.status} />
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        {/* Without a sign-in there are no keys to tell copies apart. */}
                        {mine.length && c.signIn !== 'none' ? (
                          <Link className="btn btn-sm relative z-10 mt-1.5 self-start" href={`${addHref}&another=1`} aria-label={`Add another ${c.name}`}>
                            <Plus className="size-3.5" aria-hidden />
                            Add another
                          </Link>
                        ) : null}
                      </div>
                      {mine.length ? null : (
                        <span className="logo logo-sm absolute top-3.5 right-3.5 bg-card" aria-hidden>
                          <Plus className="size-4" />
                        </span>
                      )}
                    </div>
                  )
  }

  const skillCard = (s: CatalogSkill) => {
                  const mine = packs.get(s.slug)
                  const status = mine?.latestVersion ? PACK_STATUS[mine.latestVersion.status] : undefined
                  const uses = s.uses.map((u) => connectorName.get(u) ?? u)
                  return (
                    <div key={s.slug} className="tile relative items-start">
                      {s.icon ? (
                        <VendorLogo name={s.publisher} icon={s.icon} />
                      ) : (
                        <span className="logo logo-md bg-allowed-soft text-allowed" aria-hidden>
                          <Sparkles className="size-[18px]" />
                        </span>
                      )}
                      <span className="flex min-w-0 flex-col gap-1 pr-10">
                        <span className="flex flex-wrap items-center gap-1.5">
                          {mine ? (
                            <Link className="mono font-medium name-link" href={`/skill-packs/${mine.id}`}>
                              {s.slug}
                            </Link>
                          ) : (
                            <b className="mono font-medium">{s.slug}</b>
                          )}
                          <BadgeCheck className="size-4 text-allowed" aria-label="Curated" />
                        </span>
                        <span className="line-clamp-2 text-muted-foreground">{s.description}</span>
                        <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          By {s.publisher}
                          <span className="badge">{s.license}</span>
                          {status ? <span className={status[1]}>{status[0]}</span> : null}
                          {uses.length ? <span>Uses {uses.join(', ')}</span> : null}
                        </span>
                      </span>
                      <span className="absolute top-3.5 right-3.5">
                        {canBundle || (isEditor && !mine) ? (
                          <DropdownMenu>
                            <DropdownMenuTrigger
                              className="logo logo-sm cursor-pointer bg-card hover:border-allowed-line disabled:cursor-wait disabled:opacity-50"
                              aria-label={`Add ${s.slug}`}
                              disabled={adding !== null}
                            >
                              <Plus className={adding === s.slug ? 'size-4 animate-pulse' : 'size-4'} aria-hidden />
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-64">
                              {canBundle ? (
                                <DropdownMenuGroup>
                                  <DropdownMenuLabel>Add to a bundle</DropdownMenuLabel>
                                  <DropdownMenuItem render={<Link href={`/bundles/new?skill=${encodeURIComponent(s.slug)}`} />}>New bundle with this skill</DropdownMenuItem>
                                  {bundles.map((b) => {
                                    const inReview = b.latestVersion?.status === 'pending_security'
                                    return (
                                      <DropdownMenuItem key={b.id} disabled={inReview} onClick={() => void addToBundle(b.id, s.slug)}>
                                        <span className="min-w-0 flex-1 truncate">{b.displayName}</span>
                                        {inReview ? <span className="text-xs text-muted-foreground">in review</span> : null}
                                      </DropdownMenuItem>
                                    )
                                  })}
                                </DropdownMenuGroup>
                              ) : null}
                              {canBundle && !mine ? <DropdownMenuSeparator /> : null}
                              {mine ? null : <DropdownMenuItem onClick={() => void addSkill(s.slug)}>Only add it to Skill packs</DropdownMenuItem>}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        ) : null}
                      </span>
                    </div>
                  )
  }

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex max-w-[640px] flex-col gap-1">
          <span className="kicker">Curated by CheckRail</span>
          <h1 className="m-0 text-[28px] leading-9 font-semibold">Marketplace</h1>
          <p className="m-0 text-muted-foreground">
            Connectors with the server URL and sign-in filled in, and skills pinned to a reviewed version. Everything you add
            is reviewed before anyone gets it. To give a team several at once, build a bundle.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link className="btn" href="/connectors/new?template=custom">
            Paste a server URL
          </Link>
          {canBundle ? (
            <Link className="btn btn-primary" href="/bundles/new">
              Build a bundle
            </Link>
          ) : null}
        </div>
      </div>

      <div className="relative max-w-[640px]">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <label htmlFor="marketplace-search" className="sr-only">
          Search the marketplace
        </label>
        <input
          id="marketplace-search"
          className="input pl-9"
          type="search"
          placeholder="Search Supabase, PR review, spreadsheets…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>

      <div className="tabs" role="tablist" aria-label="Marketplace sections">
        {(
          [
            ['connectors', 'Connectors', connectors.length],
            ['skills', 'Skills', skills.length],
          ] as const
        ).map(([t, label, n]) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className={tab === t ? 'tab tab-on' : 'tab'} onClick={() => pickTab(t)}>
            {label} <span className="font-normal text-muted-foreground">{catalog ? n : ''}</span>
          </button>
        ))}
      </div>

      {error ? <p className="m-0 text-denied">{error}</p> : null}
      {!catalog && !error ? <div className="card h-40 animate-pulse" aria-label="Loading the marketplace" /> : null}

      {catalog ? (
        <section className="flex flex-col gap-3" aria-label={tab === 'connectors' ? 'Connectors' : 'Skills'}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-[13px] text-muted-foreground">
              {tab === 'connectors' ? 'Remote MCP servers hosted by the vendor.' : 'Synced to laptops as Skill packs. Third-party skills are fetched from a pinned commit.'}
            </span>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by category">
              {cats.map((c) => (
                <button key={c} type="button" className={cat === c ? 'chip chip-on' : 'chip'} aria-pressed={cat === c} onClick={() => setCat(c)}>
                  {c}
                </button>
              ))}
            </div>
          </div>

          {sections.map(({ category, count }) => (
            <section key={category} className="flex flex-col gap-3" aria-labelledby={`cat-${category}`}>
              <h2 id={`cat-${category}`} className="m-0 text-base font-semibold">
                {category} <span className="font-normal text-muted-foreground">{count}</span>
              </h2>
              <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(320px,100%),1fr))]">
                {tab === 'connectors' ? inSection(connectors, category).map(connectorCard) : inSection(skills, category).map(skillCard)}
              </div>
            </section>
          ))}

          {sections.length === 0 ? (
            <p className="m-0 text-muted-foreground">
              Nothing in the catalog matches.{' '}
              {tab === 'connectors' ? (
                <Link href="/connectors/new?template=custom">Paste any remote MCP server URL</Link>
              ) : (
                <Link href="/skill-packs/new">Import a skill from Git or a zip</Link>
              )}{' '}
              instead.
            </p>
          ) : null}
        </section>
      ) : null}
    </>
  )
}
