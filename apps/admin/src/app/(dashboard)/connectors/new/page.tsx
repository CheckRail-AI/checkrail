'use client'

import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { AccessEditor, reach, type Access } from '@/components/connectors/access-editor'
import { recommendedPreset } from '@checkrail-ai/mcp-governance/policy'
import { PresetPicker, type AgentClientRef } from '@/components/connectors/policy-editor'
import { ClientCredentialsSetup, HeadersSetup, LockDownPanel, SetupSteps, SignInReady, SignInSetup, afterRegisterSteps, type Overview } from '@/components/connectors/sign-in-setup'
import { VendorLogo } from '@/components/connectors/vendor-logo'
import { TestPanel } from '@/components/connectors/test-panel'
import { SIGN_IN, copyId, entryDefaults, entryOf, hostOf, type CatalogConnector, type CatalogTool, type Connector, type TeamRef } from '@/components/connectors/types'
import { apiFetch, ApiError } from '@/lib/api'
import { useSession } from '@/lib/session'

const STEPS = [
  ['Pick', 'Marketplace or URL'],
  ['Sign-in', 'Credentials'],
  ['Test', 'Discover tools'],
  ['What it may do', 'Policy preset'],
  ['Who can use it', 'Teams, AI tools'],
  ['Lock it down', 'Optional'],
  ['Review & enable', 'Risk report'],
] as const

type AuthChoice = 'oauth' | 'static_headers' | 'client_credentials' | 'none'
type Form = { slug: string; name: string; url: string; transport: string; authType: AuthChoice; scopes: string }
const EMPTY: Form = { slug: '', name: '', url: '', transport: 'http', authType: 'oauth', scopes: '' }

interface RiskFinding {
  severity: 'high' | 'medium' | 'low' | 'info'
  code: string
  title: string
  detail?: string
}
const SEVERITY_CLS: Record<RiskFinding['severity'], string> = {
  high: 'badge b-deny',
  medium: 'badge b-key',
  low: 'badge b-pend',
  info: 'badge',
}

/** A Marketplace entry's draft defaults; `taken` ids are stepped over. */
function fromCatalog(t: CatalogConnector, taken: ReadonlySet<string>): Form {
  const authType: AuthChoice = t.signIn === 'headers' ? 'static_headers' : t.signIn === 'none' ? 'none' : 'oauth'
  return { ...entryDefaults(t, taken), url: t.url, transport: t.transport, authType, scopes: t.scopes }
}

/** A custom URL's draft defaults: the host's main label as id and name, SSE when the path says so. */
function fromUrl(url: string): Form {
  try {
    const u = new URL(url)
    const label = u.hostname.split('.').filter((p) => !['mcp', 'api', 'www'].includes(p)).at(-2) ?? u.hostname.split('.')[0]!
    const slug = label.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+/, '').slice(0, 63) || 'custom'
    return { ...EMPTY, url, slug, name: slug[0]!.toUpperCase() + slug.slice(1), transport: /\/sse\/?$/.test(u.pathname) ? 'sse' : 'http' }
  } catch {
    return { ...EMPTY, url }
  }
}

/**
 * Add connector: Pick → Sign-in → Test with your account → What it may
 * do → Who can use it → Lock it down (optional) → Review & enable. The connector is a draft from step 1,
 * so leaving halfway keeps the work; nobody can use it until it is enabled.
 */
export default function NewConnectorPage() {
  const { hasRole, loading, me } = useSession()
  const router = useRouter()
  const params = useSearchParams()
  const isSecurity = hasRole('security')
  const isAdmin = hasRole('admin')
  const [step, setStep] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [picked, setPicked] = useState<string>(() => params.get('template') ?? 'github')
  const [form, setForm] = useState<Form>(EMPTY)
  const [catalog, setCatalog] = useState<CatalogConnector[]>([])
  const [filter, setFilter] = useState('')
  // What the org had on arrival. ?another=1 is "Add another" in the Marketplace: name the copy, then create it.
  const [existing, setExisting] = useState<Connector[]>([])
  const [another, setAnother] = useState(params.get('another') === '1')
  const [idEdited, setIdEdited] = useState(false)
  const [connector, setConnector] = useState<Connector | null>(null)
  const [overview, setOverview] = useState<Overview | null>(null)
  const [tools, setTools] = useState<CatalogTool[]>([])
  const [teams, setTeams] = useState<TeamRef[]>([])
  const [clients, setClients] = useState<AgentClientRef[]>([])
  const [members, setMembers] = useState(0)
  const [presetReady, setPresetReady] = useState(false)
  const [report, setReport] = useState<{ severity: RiskFinding['severity']; findings: RiskFinding[] } | null>(null)
  const [done, setDone] = useState<'enabled' | 'submitted' | null>(null)
  const [changeApp, setChangeApp] = useState(false)

  useEffect(() => {
    if (loading) return
    if (!hasRole('editor') && !isSecurity) router.replace('/')
  }, [hasRole, isSecurity, loading, router])

  // Effects run twice in development: create the Marketplace draft only once.
  const autoCreated = useRef(false)
  const [autoEntry, setAutoEntry] = useState<Form | null>(null)
  // Only once the session says this person may add connectors (the API enforces it too).
  useEffect(() => {
    if (!autoEntry || loading || !(hasRole('editor') || isSecurity) || autoCreated.current) return
    autoCreated.current = true
    const slug = encodeURIComponent(autoEntry.slug)
    apiFetch(`/v1/connectors/${slug}`).then(
      // Already added (a reload, or a second click): open it instead of failing on the id.
      () => router.replace(`/connectors/${slug}`),
      (err) => {
        if (err instanceof ApiError && err.status === 404) void create(autoEntry)
        else setError(err instanceof Error ? err.message : 'Could not check whether this connector exists')
      },
    )
    // create is recreated each render; the ref makes this run once.
  }, [autoEntry, loading, hasRole, isSecurity, router])
  // The catalog arrives once; the entry named in ?template= fills the form.
  useEffect(() => {
    Promise.all([
      apiFetch<{ connectors: CatalogConnector[] }>('/v1/marketplace'),
      // Without the list, suggestions may clash; the API still refuses a taken id.
      apiFetch<{ connectors: Connector[] }>('/v1/connectors').catch(() => ({ connectors: [] })),
    ])
      .then(([r, { connectors }]) => {
        const addable = r.connectors.filter((x) => !x.unavailable)
        setCatalog(addable)
        setExisting(connectors)
        const t = addable.find((x) => x.slug === picked)
        // An entry this deployment doesn't list (a hosted one without connector-host, or a stale link) opens the custom form.
        if (t) {
          const f = fromCatalog(t, new Set(connectors.map((c) => c.slug)))
          // A URL typed while this loaded stays.
          setForm((typed) => (typed === EMPTY ? f : typed))
          // The entry's id belongs to another service's connector: ask for one instead of opening that.
          const clash = connectors.find((c) => c.slug === t.slug)
          const elsewhere = clash !== undefined && entryOf(clash, addable) !== t
          if (elsewhere) setAnother(true)
          // Clicked in the Marketplace: the service is chosen, so create the draft and open on Sign-in.
          // A bare ?template= link (pasted, bookmarked) still lands here on Pick and creates nothing by itself.
          if (params.get('from') === 'marketplace' && !another && !elsewhere) setAutoEntry({ ...f, slug: t.slug, name: t.name })
        } else {
          setPicked('custom')
          setAnother(false)
        }
      })
      .catch(() => {
        setPicked('custom')
        setAnother(false)
      })
    // Once, with the starting pick.
  }, [])

  useEffect(() => {
    if (!isSecurity) return
    apiFetch<{ teams: TeamRef[]; members: unknown[]; agentClients: AgentClientRef[] }>('/v1/tool-policy/subjects')
      .then((r) => {
        setTeams(r.teams)
        setClients(r.agentClients)
        setMembers(r.members.length)
      })
      .catch(() => undefined)
  }, [isSecurity])

  const slug = connector?.slug ?? ''
  const reload = useCallback(async () => {
    if (!slug) return
    const r = await apiFetch<{ connector: Connector }>(`/v1/connectors/${encodeURIComponent(slug)}`)
    setConnector(r.connector)
    if ((r.connector.auth.type === 'oauth' || r.connector.auth.type === 'client_credentials') && isAdmin) {
      setOverview(await apiFetch<Overview>('/v1/upstream-oauth-apps'))
    }
  }, [slug, isAdmin])

  // A connector-host entry (ADR-0027): its send tools carry no destructive hint, so it starts Read-only.
  const hosted = catalog.some((c) => c.hosted && c.url === connector?.url)
  const preset = recommendedPreset(tools.length, hosted)
  // Step 4 starts from the recommended preset the first time a security reviewer gets there: Read-only
  // while no tools are captured (it fails closed for unseen tools) or for a hosted connector, else Block destructive.
  useEffect(() => {
    if (step !== 3 || presetReady || !isSecurity || !slug) return
    apiFetch<{ rules: unknown[] }>(`/v1/tool-policy/rules?mcpServerId=${encodeURIComponent(slug)}`)
      .then((r) =>
        r.rules.length === 0
          ? apiFetch('/v1/tool-policy/presets', { method: 'POST', body: JSON.stringify({ mcpServerId: slug, preset }) })
          : undefined,
      )
      .catch(() => undefined)
      .finally(() => setPresetReady(true))
  }, [step, presetReady, isSecurity, slug, preset])

  useEffect(() => {
    if (step !== 6 || !slug) return
    setReport(null)
    apiFetch<{ report: { severity: RiskFinding['severity']; findings: RiskFinding[] } }>(`/v1/connectors/${encodeURIComponent(slug)}/risk-report`)
      .then((r) => setReport(r.report))
      .catch(() => undefined)
  }, [step, slug])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { detail?: string; error?: string } | undefined) : undefined
      setError(body?.error === 'slug_taken' ? `A connector with the id “${form.slug}” already exists.` : (body?.detail ?? (err instanceof Error ? err.message : 'Request failed')))
    } finally {
      setBusy(false)
    }
  }

  const create = (f: Form = form) =>
    run(async () => {
      const scopes = f.scopes.split(/[\s,]+/).filter(Boolean)
      const auth =
        f.authType === 'oauth'
          ? { type: 'oauth', scopes }
          : f.authType === 'client_credentials'
            ? { type: 'client_credentials', scopes }
            : f.authType === 'static_headers'
              ? { type: 'static_headers' }
              : { type: 'none' }
      const fields = { name: f.name.trim(), url: f.url.trim(), transport: f.transport, auth }
      // Back on step 1 with a draft: save what changed instead of creating another (the id stays).
      const r = connector
        ? await apiFetch<{ connector: Connector }>(`/v1/connectors/${encodeURIComponent(connector.slug)}`, {
            method: 'PATCH',
            body: JSON.stringify(fields),
          })
        : await apiFetch<{ connector: Connector }>('/v1/connectors', {
            method: 'POST',
            body: JSON.stringify({ slug: f.slug.trim(), ...fields }),
          })
      setConnector(r.connector)
      setTools([])
      if ((r.connector.auth.type === 'oauth' || r.connector.auth.type === 'client_credentials') && isAdmin) {
        setOverview(await apiFetch<Overview>('/v1/upstream-oauth-apps'))
      }
      setStep(1)
    })

  const finish = (action: 'enable' | 'submit') =>
    run(async () => {
      await apiFetch(`/v1/connectors/${encodeURIComponent(slug)}/${action}`, { method: 'POST', body: '{}' })
      setDone(action === 'enable' ? 'enabled' : 'submitted')
      await reload()
    })

  const serverRow = overview?.servers.find((s) => s.serverId === slug)
  const urlValid = (() => {
    try {
      return ['https:', 'http:'].includes(new URL(form.url.trim()).protocol)
    } catch {
      return false
    }
  })()
  // The API enforces https (http only for local development); this only catches typos early.
  const taken = new Set(existing.map((c) => c.slug))
  const idTaken = !connector && taken.has(form.slug.trim())
  const pickValid = /^[a-z0-9][a-z0-9-]{0,62}$/.test(form.slug.trim()) && !idTaken && form.name.trim() && urlValid
  const name = connector?.name ?? form.name
  const access: Access = connector?.access ?? { allMembers: false, teamIds: [] }
  const who = access.allMembers ? 'all members' : teams.filter((t) => access.teamIds.includes(t.id)).map((t) => t.name).join(', ')
  const reached = reach(access, teams, members)
  const signInMissing = connector?.status === 'needs_sign_in_setup'
  // The detail GET carries the admin's lock-down ticks; the wizard's Connector type leaves them out.
  const lockdownConfirmed = (connector as { signInDetail?: { lockdownConfirmed?: string[] } | null } | null)?.signInDetail?.lockdownConfirmed ?? []
  const blocked =
    (step === 0 && !pickValid) ||
    (step === 2 && tools.length === 0) ||
    (step === 4 && isSecurity && !access.allMembers && access.teamIds.length === 0)
  const nextLabel =
    step === 0
      ? 'Continue'
      : step === 2 && tools.length === 0
        ? connector?.auth.type === 'oauth'
          ? 'Link your account to continue'
          : 'Test to continue'
        : 'Continue'
  const custom = picked === 'custom'
  const entry = custom ? undefined : catalog.find((t) => t.slug === picked)
  const siblings = entry ? existing.filter((c) => entryOf(c, catalog) === entry) : []
  // Another connector for a service the org already has (or whose id is taken): it needs its own name and id.
  const copying = entry !== undefined && (another || siblings.length > 0 || taken.has(entry.slug))

  if (done) {
    return (
      <>
        <div className="flex flex-col gap-1">
          <Link href="/connectors" className="text-[13px] no-underline">
            ← Connectors
          </Link>
          <h1 className="m-0 text-[28px] leading-9 font-semibold">Add connector · {name}</h1>
        </div>
        <section className="card flex max-w-[760px] flex-col gap-4 p-10">
          <span className={done === 'enabled' ? 'badge b-allow self-start' : 'badge b-pend self-start'}>{done === 'enabled' ? 'enabled' : 'in review'}</span>
          <h2 className="m-0 text-2xl leading-8 font-semibold">
            {done === 'enabled' ? `${name} is live for ${reached.text.toLowerCase()}` : `${name} is waiting for review`}
          </h2>
          <p className="m-0 text-muted-foreground">
            {done === 'enabled'
              ? connector?.auth.type === 'oauth'
                ? `Members see ${name} tools in their AI tools right away. Each one links their own ${name} account — on the consent screen, or the first time a tool needs it.`
                : `Members see ${name} tools in their AI tools right away. Calls are authenticated by CheckRail at the gateway and logged per member.`
              : 'Someone with the security role will see it in Review. Nothing reaches members until it is enabled.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Link className="btn btn-primary" href={`/connectors/${slug}`}>
              Open {name}
            </Link>
            <Link className="btn" href="/">
              Back to Home
            </Link>
          </div>
        </section>
      </>
    )
  }

  return (
    <>
      <div className="flex flex-col gap-1">
        <Link href="/connectors" className="text-[13px] no-underline">
          ← Connectors
        </Link>
        <h1 className="m-0 text-[28px] leading-9 font-semibold">{step === 0 ? 'Add connector' : `Add connector · ${name}`}</h1>
      </div>

      <div className="flex flex-wrap items-start gap-6">
        <ol aria-label="Steps" className="card m-0 flex max-w-[300px] flex-[1_1_240px] list-none flex-col gap-0.5 p-3">
          {STEPS.map(([title, sub], i) => (
            <li key={title} className={`step ${i === step ? 'bg-allowed-soft' : ''}`} aria-current={i === step ? 'step' : undefined}>
              <span className={`num ${i < step ? 'num-done' : i === step ? 'num-next' : ''}`}>{i < step ? '✓' : i + 1}</span>
              <span className="flex flex-col">
                <b className="font-medium">{title}</b>
                <span className="text-xs leading-4 text-muted-foreground">{sub}</span>
              </span>
            </li>
          ))}
        </ol>

        <section className="card flex min-w-0 flex-[999_1_520px] flex-col gap-6 p-7">
          {error ? <p className="m-0 text-denied">{error}</p> : null}

          {step === 0 ? (
            <>
              <div className="flex flex-col gap-1.5">
                <span className="kicker">Step 1 of 7</span>
                <h2 className="m-0 text-xl font-semibold">{another ? `Add another ${entry?.name ?? 'connector'}` : 'Which service?'}</h2>
                <p className="m-0 max-w-[640px] text-muted-foreground">
                  {another ? (
                    'Name this one so people can tell them apart. It gets its own credentials, access and tool policy; the connectors you already have stay as they are.'
                  ) : (
                    <>
                      Marketplace entries come with the server URL, sign-in type and provider lock-down steps filled in.{' '}
                      <Link href="/marketplace">Browse the Marketplace</Link>
                    </>
                  )}
                </p>
              </div>
              {another ? null : (
                <>
                <div className="max-w-[360px]">
                  <label htmlFor="catalog-filter" className="sr-only">
                    Filter the Marketplace
                  </label>
                  <input
                    id="catalog-filter"
                    className="input"
                    type="search"
                    placeholder="Filter by name"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                  />
                </div>
                <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr))]" role="group" aria-label="Marketplace">
                  {catalog
                    .filter((t) => t.slug === picked || `${t.name} ${t.publisher}`.toLowerCase().includes(filter.trim().toLowerCase()))
                    .map((t) => (
                    <button
                      key={t.slug}
                      type="button"
                      className={picked === t.slug ? 'pick pick-on' : 'pick'}
                      aria-pressed={picked === t.slug}
                      disabled={Boolean(connector)}
                      onClick={() => {
                        setPicked(t.slug)
                        setIdEdited(false)
                        setForm(fromCatalog(t, taken))
                      }}
                    >
                      <VendorLogo name={t.name} icon={t.icon} className="logo" />
                      <span className="flex flex-col">
                        <b>{t.name}</b>
                        <span className="text-xs text-muted-foreground">{SIGN_IN[t.signIn].label} · {t.description}</span>
                      </span>
                    </button>
                  ))}
                </div>
                <div className="flex max-w-[560px] flex-col gap-1.5">
                  <label className="label m-0" htmlFor="custom-url">
                    Or paste a remote MCP server URL
                  </label>
                  <input
                    id="custom-url"
                    className="input mono"
                    type="url"
                    placeholder="https://mcp.example.com/mcp"
                    disabled={Boolean(connector) && !custom}
                    value={custom ? form.url : ''}
                    onChange={(e) => {
                      // A draft keeps its name, id and sign-in when only the URL is corrected.
                      if (connector) return setForm({ ...form, url: e.target.value.trim() })
                      setPicked('custom')
                      setForm(fromUrl(e.target.value.trim()))
                    }}
                  />
                </div>
                </>
              )}
              {another && !entry ? <div className="h-16 max-w-[560px] animate-pulse rounded-xl bg-secondary" aria-label="Loading the service" /> : null}
              {copying && siblings.length ? (
                <p className="m-0 text-[13px] text-muted-foreground">
                  Already added:{' '}
                  {siblings.map((c, i) => (
                    <span key={c.id}>
                      {i ? ', ' : ''}
                      {c.name} (<span className="mono">{c.slug}</span>)
                    </span>
                  ))}
                </p>
              ) : null}
              {(custom && form.url) || copying ? (
                <div className="grid max-w-[560px] gap-3 sm:grid-cols-2">
                  <div>
                    <label className="label" htmlFor="c-name">
                      Name
                    </label>
                    <input
                      id="c-name"
                      className="input"
                      value={form.name}
                      onChange={(e) => {
                        const name = e.target.value
                        // A copy's id follows its name until the id is edited by hand.
                        setForm({ ...form, name, slug: entry && !connector && !idEdited ? copyId(name, entry.slug, taken) : form.slug })
                      }}
                    />
                  </div>
                  <div>
                    <label className="label" htmlFor="c-slug">
                      Id (used in tool names)
                    </label>
                    <input
                      id="c-slug"
                      className="input mono"
                      disabled={Boolean(connector)}
                      title={connector ? 'Fixed once the draft exists — delete the draft to use another id' : undefined}
                      value={form.slug}
                      aria-invalid={idTaken || undefined}
                      aria-describedby="c-slug-help"
                      onChange={(e) => {
                        setIdEdited(e.target.value !== '')
                        setForm({ ...form, slug: e.target.value.toLowerCase() })
                      }}
                    />
                    <p id="c-slug-help" className={`m-0 pt-1 text-[13px] ${idTaken ? 'text-denied' : 'text-muted-foreground'}`} aria-live="polite">
                      {idTaken ? `A connector with the id “${form.slug.trim()}” already exists.` : connector ? 'Fixed once the draft exists.' : 'Lowercase letters, digits and dashes. It can’t change later.'}
                    </p>
                  </div>
                  {custom ? (
                    <>
                    <div>
                      <label className="label" htmlFor="c-transport">
                        Transport
                      </label>
                      <select id="c-transport" className="select" value={form.transport} onChange={(e) => setForm({ ...form, transport: e.target.value })}>
                        <option value="http">Streamable HTTP</option>
                        <option value="sse">SSE</option>
                      </select>
                    </div>
                    <div>
                      <label className="label" htmlFor="c-auth">
                        Sign-in
                      </label>
                      <select
                        id="c-auth"
                        className="select"
                        value={form.authType}
                        onChange={(e) => setForm({ ...form, authType: e.target.value as AuthChoice })}
                      >
                        <option value="oauth">Each member signs in (OAuth)</option>
                        <option value="static_headers">Shared credential (token, password or API key)</option>
                        <option value="client_credentials">Shared OAuth client credentials</option>
                        <option value="none">None</option>
                      </select>
                    </div>
                    {form.authType === 'oauth' || form.authType === 'client_credentials' ? (
                      <div className="sm:col-span-2">
                        <label className="label" htmlFor="c-scopes">
                          Scopes (optional, space- or comma-separated)
                        </label>
                        <input
                          id="c-scopes"
                          className="input mono text-[13px]"
                          placeholder="read write"
                          value={form.scopes}
                          onChange={(e) => setForm({ ...form, scopes: e.target.value })}
                        />
                      </div>
                    ) : null}
                    </>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}

          {step === 1 ? (
            <>
              <div className="flex flex-col gap-1.5">
                <span className="kicker">Step 2 of 7</span>
                <h2 className="m-0 text-xl font-semibold">
                  {connector?.auth.type === 'static_headers'
                    ? `Shared credential for ${name}`
                    : connector?.auth.type === 'client_credentials'
                      ? `Shared OAuth client credentials for ${name}`
                      : `How members sign in to ${name}`}
                </h2>
                <p className="m-0 max-w-[640px] text-muted-foreground">
                  {connector?.auth.type === 'static_headers'
                    ? `One credential your organization owns — a token, a username and password, or an API key. CheckRail adds it at the gateway to every allowed member’s call to ${name}; AI tools and laptops never see it.`
                    : connector?.auth.type === 'client_credentials'
                      ? `CheckRail exchanges this OAuth client ID and secret for a short-lived organization token at the gateway — AI tools and laptops never see them.`
                      : `CheckRail signs each member in with an OAuth app that ${me?.organization?.name ?? 'your organization'} owns. Their tokens stay inside CheckRail — AI tools never see them.`}
                </p>
              </div>
              {connector?.auth.type === 'none' ? (
                <p className="m-0">No sign-in: the server is called without a credential.</p>
              ) : !isAdmin ? (
                <p className="m-0 text-credential">An admin sets up the credentials this connector uses. You can continue; enabling waits for it.</p>
              ) : connector?.auth.type === 'static_headers' ? (
                <HeadersSetup
                  credential={entryOf(connector, catalog)?.credential}
                  slug={slug}
                  displayName={name}
                  existingNames={connector.auth.headerNames}
                  onSaved={async () => {
                    setError(null)
                    await reload()
                  }}
                  onError={setError}
                />
              ) : connector?.auth.type === 'client_credentials' ? (
                serverRow ? (
                  <>
                    {serverRow.app?.secretConfigured ? (
                      <div className="flex items-center gap-3">
                        <span className="badge b-key">encrypted</span>
                        <span>Client credentials saved. You can change them below.</span>
                      </div>
                    ) : null}
                    <ClientCredentialsSetup
                      server={serverRow}
                      onSaved={async () => {
                        setError(null)
                        await reload()
                        setStep(2)
                      }}
                      onError={setError}
                    />
                  </>
                ) : (
                  <p className="m-0 text-muted-foreground">Loading client credentials…</p>
                )
              ) : serverRow && overview ? (
                serverRow.app && !changeApp ? (
                  <>
                    <SignInReady provider={name} source={serverRow.app.source} onChange={() => setChangeApp(true)} />
                    {serverRow.app.source !== 'admin' && afterRegisterSteps(serverRow, overview.callbackUrl).length ? (
                      <div className="flex flex-col gap-3">
                        <b>One step left at {name}</b>
                        <SetupSteps id={`${slug}-after`} steps={afterRegisterSteps(serverRow, overview.callbackUrl)} />
                      </div>
                    ) : null}
                  </>
                ) : (
                  <SignInSetup
                    server={serverRow}
                    callbackUrl={overview.callbackUrl}
                    onSaved={async () => {
                      setError(null)
                      setChangeApp(false)
                      await reload()
                    }}
                    onError={setError}
                    onCancel={serverRow.app ? () => setChangeApp(false) : undefined}
                  />
                )
              ) : (
                <p className="m-0 text-muted-foreground">Loading sign-in…</p>
              )}
            </>
          ) : null}

          {step === 2 && slug ? (
            <>
              <div className="flex flex-col gap-1.5">
                <span className="kicker">Step 3 of 7</span>
                <h2 className="m-0 text-xl font-semibold">
                  {connector?.auth.type === 'oauth' ? 'Test with your own account' : `Test ${name}`}
                </h2>
                <p className="m-0 max-w-[640px] text-muted-foreground">
                  {connector?.auth.type === 'oauth'
                    ? `Link your ${name} account through the new app. CheckRail then asks the server which tools it offers, so the next step shows real tools instead of a blank form.`
                    : `CheckRail asks ${name} which tools it offers using the configured credentials, so the next step shows real tools instead of a blank form.`}
                </p>
              </div>
              {signInMissing ? (
                <p className="m-0 text-credential">Set up credentials first (step 2).</p>
              ) : (
                <TestPanel slug={slug} name={name} icon={connector?.icon} authType={connector?.auth.type} onTools={setTools} />
              )}
              {connector?.auth.type === 'oauth' && !signInMissing && tools.length === 0 ? (
                <HandOff slug={slug} name={name} onTools={setTools} />
              ) : null}
            </>
          ) : null}

          {step === 3 && slug ? (
            <>
              <div className="flex flex-col gap-1.5">
                <span className="kicker">Step 4 of 7</span>
                <h2 className="m-0 text-xl font-semibold">What may it do?</h2>
                <p className="m-0 max-w-[640px] text-muted-foreground">
                  Pick a starting point. Each preset writes ordinary rules you can change tool by tool later.
                </p>
              </div>
              {isSecurity ? (
                presetReady ? (
                  <PresetPicker slug={slug} name={name} tools={tools} hosted={hosted} />
                ) : (
                  <p className="m-0 text-muted-foreground">Applying {preset === 'read_only' ? 'Read-only' : 'Block destructive'}…</p>
                )
              ) : (
                <p className="m-0">Security sets tool policy when they review it. New connectors start from Block destructive, or Read-only when nobody has tested them yet or CheckRail hosts them.</p>
              )}
            </>
          ) : null}

          {step === 4 && connector ? (
            <>
              <div className="flex flex-col gap-1.5">
                <span className="kicker">Step 5 of 7</span>
                <h2 className="m-0 text-xl font-semibold">Who can use it?</h2>
                <p className="m-0 text-muted-foreground">Only these members will see {name} tools in their AI tools.</p>
              </div>
              {isSecurity ? (
                <>
                  <AccessEditor slug={slug} teams={teams} members={members} initial={access} onSaved={() => void reload()} />
                  <fieldset className="m-0 flex flex-col gap-2.5 border-0 p-0">
                    <legend className="label">AI tools</legend>
                    <div className="flex items-center gap-3 rounded-[10px] border border-border px-3.5 py-3">
                      <span className="flex-1">
                        Every approved AI tool{' '}
                        <span className="text-muted-foreground">
                          — {clients.length ? clients.map((c) => c.label ?? c.value).join(', ') : 'none approved yet'}
                        </span>
                      </span>
                    </div>
                    <span className="text-[13px] text-muted-foreground">
                      To limit one AI tool on this connector, add a rule for it in <Link href="/policies">Policies</Link>.
                    </span>
                  </fieldset>
                  <div className="rounded-[10px] border border-allowed-line bg-allowed-soft px-4 py-3.5">
                    <b>{reached.text}</b> will be able to use {name} through CheckRail.
                  </div>
                </>
              ) : (
                <p className="m-0">Security grants access when they enable it.</p>
              )}
            </>
          ) : null}

          {step === 5 && connector ? (
            <>
              <div className="flex flex-col gap-1.5">
                <span className="kicker">Step 6 of 7 · Optional</span>
                <h2 className="m-0 text-xl font-semibold">Lock {name} down to CheckRail</h2>
                <p className="m-0 max-w-[640px] text-muted-foreground">
                  These settings make CheckRail the only way AI tools reach {name}. Do them once sign-in works, or skip for now: they stay on the
                  connector’s Lock-down tab.
                </p>
              </div>
              <LockDownPanel
                slug={slug}
                url={connector.url}
                name={name}
                initial={lockdownConfirmed}
                canConfirm={isAdmin && connector.auth.type === 'oauth' && Boolean(serverRow?.app)}
                providerSide={connector.auth.type === 'oauth'}
                onError={setError}
              />
            </>
          ) : null}

          {step === 6 && connector ? (
            <>
              <div className="flex flex-col gap-1.5">
                <span className="kicker">Step 7 of 7</span>
                <h2 className="m-0 text-xl font-semibold">Review &amp; enable</h2>
                <p className="m-0 text-muted-foreground">Check the risk report, then turn it on.</p>
              </div>
              <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr))]">
                <div className="card flex flex-col gap-3 bg-secondary p-[18px]">
                  <div className="flex items-center justify-between">
                    <b>Risk report</b>
                    {report ? <span className={SEVERITY_CLS[report.severity]}>{report.severity}</span> : null}
                  </div>
                  {report ? (
                    report.findings.map((f) => (
                      <div key={`${f.code}-${f.title}`} className="flex gap-2.5">
                        <span className={`${SEVERITY_CLS[f.severity]} flex-none`}>{f.severity === 'info' ? 'info' : f.severity}</span>
                        <span>
                          {f.title}
                          {f.detail ? <span className="block text-[13px] text-muted-foreground">{f.detail}</span> : null}
                        </span>
                      </div>
                    ))
                  ) : (
                    <span className="text-muted-foreground">Building the report…</span>
                  )}
                </div>
                <div className="card flex flex-col gap-2.5 p-[18px]">
                  <b>Summary</b>
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">Server</span>
                    <span className="mono truncate text-[13px]">{hostOf(connector.url)}</span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">Sign-in</span>
                    <span>
                      {connector.auth.type === 'oauth' ? (
                        connector.signIn?.configured ? (
                          <>
                            Your OAuth app <span className="badge b-key">encrypted</span>
                          </>
                        ) : (
                          <span className="text-credential">Needs setup</span>
                        )
                      ) : connector.auth.type === 'client_credentials' ? (
                        connector.signIn?.configured ? (
                          <>
                            Client credentials <span className="badge b-key">encrypted</span>
                          </>
                        ) : (
                          <span className="text-credential">Needs setup</span>
                        )
                      ) : connector.auth.type === 'static_headers' ? (
                        connector.signIn?.configured ? (
                          <>
                            Headers ({connector.auth.headerNames.join(', ')}) <span className="badge b-key">encrypted</span>
                          </>
                        ) : (
                          <span className="text-credential">Needs setup</span>
                        )
                      ) : (
                        'None'
                      )}
                    </span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">Tools tested</span>
                    <span>{tools.length || 'not yet'}</span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">Who</span>
                    <span>{who || 'nobody yet'}</span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">AI tools</span>
                    <span>{clients.length ? clients.map((c) => c.label ?? c.value).join(', ') : '—'}</span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">Members</span>
                    <span>{isSecurity ? reached.text : '—'}</span>
                  </div>
                </div>
              </div>
              {signInMissing ? <p className="m-0 text-credential">Set up sign-in first (step 2).</p> : null}
              <p className="m-0 text-muted-foreground">
                {isSecurity
                  ? 'You have the security role, so you can enable it now. It’s logged in the audit log under your name.'
                  : 'Enabling needs the security role. Submitting sends it to the Review inbox; you’ll see the decision here.'}
              </p>
            </>
          ) : null}

          <div className="flex flex-wrap justify-between gap-3 border-t border-border pt-5">
            {step > 0 ? (
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setStep(step - 1)}>
                Back
              </button>
            ) : (
              <Link className="btn btn-ghost" href="/connectors">
                Cancel
              </Link>
            )}
            <div className="flex flex-wrap gap-2">
              {step === 2 && tools.length === 0 ? (
                // The risk report records "never tested"; the reviewer sees it.
                <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setStep(3)}>
                  Skip for now
                </button>
              ) : null}
              {step === 5 ? (
                <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setStep(6)}>
                  Skip for now
                </button>
              ) : null}
              {step < 6 ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || blocked}
                  onClick={() => (step === 0 ? void create() : setStep(step + 1))}
                >
                  {nextLabel}
                </button>
              ) : isSecurity ? (
                <>
                  <button type="button" className="btn" disabled={busy || signInMissing} onClick={() => void finish('submit')}>
                    Submit for review instead
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy || signInMissing || (!access.allMembers && access.teamIds.length === 0)}
                    onClick={() => void finish('enable')}
                  >
                    Enable for {who || 'nobody'}
                  </button>
                </>
              ) : (
                <button type="button" className="btn btn-primary" disabled={busy || signInMissing} onClick={() => void finish('submit')}>
                  Submit for review
                </button>
              )}
            </div>
          </div>
        </section>
      </div>
    </>
  )
}

/**
 * No account at the vendor: a colleague who has one opens this link, links their own
 * account and tests. The tools they capture are the org's, so this wizard picks them up.
 */
function HandOff({ slug, name, onTools }: { slug: string; name: string; onTools: (tools: CatalogTool[]) => void }) {
  const [copied, setCopied] = useState(false)
  const [checking, setChecking] = useState(false)
  const [none, setNone] = useState(false)
  const link = typeof window === 'undefined' ? '' : `${window.location.origin}/connectors/${encodeURIComponent(slug)}?tab=policy&test=1`
  async function check() {
    setChecking(true)
    setNone(false)
    try {
      const r = await apiFetch<{ tools: (Omit<CatalogTool, 'name'> & { toolName: string })[] }>(`/v1/mcp-servers/${encodeURIComponent(slug)}/tool-catalog`)
      const tools = r.tools.map((t) => ({ ...t, name: t.toolName }))
      setNone(tools.length === 0)
      if (tools.length) onTools(tools)
    } finally {
      setChecking(false)
    }
  }
  return (
    <div className="card card-dashed flex flex-col gap-3 p-4">
      <b className="font-semibold">No {name} account?</b>
      <p className="m-0 text-muted-foreground">
        Send this link to a colleague who has one and the editor, security or admin role. They link their own account and
        test; the tools they list show up here. Or skip for now: until tools are known, step 4 starts from Read-only.
      </p>
      <div className="flex flex-wrap gap-2">
        <input className="input mono min-w-0 flex-[1_1_320px]" readOnly value={link} aria-label="Link to test this connector" />
        <button
          type="button"
          className="btn"
          onClick={() => {
            void navigator.clipboard?.writeText(link)
            setCopied(true)
          }}
        >
          {copied ? 'Copied' : 'Copy link'}
        </button>
        <button type="button" className="btn" disabled={checking} onClick={() => void check()}>
          {checking ? 'Checking…' : 'They tested it: check again'}
        </button>
      </div>
      {none ? <p className="m-0 text-[13px] text-muted-foreground">No tools captured yet.</p> : null}
    </div>
  )
}
