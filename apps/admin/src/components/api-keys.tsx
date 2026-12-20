'use client'

import Link from 'next/link'
import { KeyRound } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { VendorLogo, aiToolIcon } from '@/components/connectors/vendor-logo'
import { Switch } from '@/components/ui/switch'
import { apiFetch, ApiError } from '@/lib/api'

/** Member API keys (ADR-0025): for AI tools that cannot sign in with OAuth. */
interface ApiKey {
  id: string
  name: string
  prefix: string
  expiresAt: string | null
  lastUsedAt: string | null
  createdAt: string
  memberName?: string | null
  memberEmail?: string
}

const day = (iso: string) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })
const used = (k: ApiKey) => (k.lastUsedAt ? `last used ${day(k.lastUsedAt)}` : 'never used')
const expiry = (k: ApiKey) => (k.expiresAt ? `expires ${day(k.expiresAt)}` : 'never expires')

function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    const detail = (err.body as { detail?: unknown } | undefined)?.detail
    return typeof detail === 'string' ? detail : err.message
  }
  return 'Request failed'
}

function useRunner(load: () => Promise<void>) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  async function run(action: () => Promise<string>) {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      setMessage(await action())
      await load()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, message, run }
}

const EXPIRY_CHOICES = [30, 60, 90]

interface MyKeys {
  enabled: boolean
  maxDays: number | null
  orgEndpoint: string | null
  keys: ApiKey[]
}

function CopyButton({ value, label = 'Copy', className = 'btn' }: { value: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button type="button" className={className} onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}>
      {copied ? 'Copied' : label}
    </button>
  )
}

/** How to add the Org endpoint with a key, per AI tool. `key` is the real key right after it is created, else a placeholder. */
const SETUPS: { id: string; name: string; where: string; snippet: (url: string, key: string) => string }[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    where: 'Run in a terminal. Add --scope user to use it in every project.',
    snippet: (url, key) => `claude mcp add --transport http checkrail \\\n  ${url} \\\n  --header "Authorization: Bearer ${key}"`,
  },
  {
    id: 'cursor',
    name: 'Cursor',
    where: 'Add to ~/.cursor/mcp.json (every project) or .cursor/mcp.json (one project).',
    snippet: (url, key) =>
      JSON.stringify({ mcpServers: { checkrail: { url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
  },
  {
    id: 'vscode',
    name: 'VS Code',
    where: 'Add to .vscode/mcp.json, or run “MCP: Open User Configuration”.',
    snippet: (url, key) =>
      JSON.stringify({ servers: { checkrail: { type: 'http', url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
  },
  {
    id: 'other',
    name: 'Other MCP clients',
    where:
      'Any client that supports remote (Streamable HTTP) MCP servers: use the URL and send the header Authorization: Bearer <your key>. For a client that only runs local (stdio) servers, bridge it with mcp-remote:',
    snippet: (url, key) =>
      JSON.stringify(
        {
          mcpServers: {
            checkrail: {
              command: 'npx',
              args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${CHECKRAIL_AUTH}'],
              env: { CHECKRAIL_AUTH: `Bearer ${key}` },
            },
          },
        },
        null,
        2,
      ),
  },
]

function KeySetup({ url, apiKey }: { url: string; apiKey: string | null }) {
  const [tab, setTab] = useState(SETUPS[0]!.id)
  const s = SETUPS.find((x) => x.id === tab)!
  const snippet = s.snippet(url, apiKey ?? '<your key>')
  return (
    <div className="card flex flex-col gap-3 px-5 pt-1 pb-[18px]">
      <div className="tabs" role="tablist" aria-label="AI tool">
        {SETUPS.map((x) => (
          <button
            key={x.id}
            type="button"
            role="tab"
            id={`setup-${x.id}`}
            aria-selected={x.id === tab}
            aria-controls="setup-panel"
            className={x.id === tab ? 'tab tab-on inline-flex items-center gap-2' : 'tab inline-flex items-center gap-2'}
            onClick={() => setTab(x.id)}
          >
            {x.id === 'other' ? null : <VendorLogo name={x.name} icon={aiToolIcon(x.name)} className="logo size-5 text-[9px]" />}
            {x.name}
          </button>
        ))}
      </div>
      <div id="setup-panel" role="tabpanel" aria-labelledby={`setup-${tab}`} className="flex flex-col gap-2.5">
        <span className="text-[13px] text-muted-foreground">{s.where}</span>
        <div className="relative">
          <pre className="mono m-0 overflow-x-auto rounded-[10px] border border-border bg-background py-3.5 pr-24 pl-4 text-[13px]">{snippet}</pre>
          <CopyButton key={`${tab}-${apiKey ?? ''}`} value={snippet} className="btn btn-sm absolute top-2.5 right-2.5" />
        </div>
        <span className="text-[13px] text-muted-foreground">
          {apiKey ? 'Your new key is filled in above. ' : 'Replace <your key> with a key from step 1. '}
          Restart the AI tool if it doesn’t pick the server up. It then sees the same connectors and rules as when you sign in.
        </span>
      </div>
    </div>
  )
}

function useMyKeys() {
  const [state, setState] = useState<MyKeys | null | undefined>(undefined)
  const load = useCallback(async () => setState(await apiFetch<MyKeys>('/v1/me/api-keys')), [])
  useEffect(() => {
    load().catch(() => setState(null))
  }, [load])
  return { state, load }
}

/** My access: points to the API keys page while the org has keys on. */
export function ApiKeysPointer() {
  const { state } = useMyKeys()
  if (!state?.enabled) return null
  const n = state.keys.length
  return (
    <Link href="/me/api-keys" className="card card-dashed flex flex-wrap items-center gap-3.5 px-[18px] py-4 text-foreground no-underline hover:border-primary">
      <span className="logo logo-sm" aria-hidden>
        <KeyRound className="size-4" />
      </span>
      <span className="flex min-w-0 flex-[1_1_320px] flex-col gap-0.5">
        <b>AI tool can’t sign in? Use an API key.</b>
        <span className="text-[13px] text-muted-foreground">
          Create a key and add it as a header, with setup for Claude Code, Cursor, VS Code and other MCP clients.
          {n ? ` You have ${n} key${n === 1 ? '' : 's'}.` : ''}
        </span>
      </span>
      <span className="btn btn-sm">Manage API keys →</span>
    </Link>
  )
}

/** API keys page (ADR-0025): create, copy once, set up in an AI tool, and revoke my own keys. */
export function MyApiKeys() {
  const { state, load } = useMyKeys()
  const [name, setName] = useState('')
  const [days, setDays] = useState<string>('30')
  const [created, setCreated] = useState<{ key: string; name: string } | null>(null)
  const { busy, error, message, run } = useRunner(load)

  if (state === undefined) return <div className="card h-48 animate-pulse" aria-label="Loading" />
  if (state === null) return <p className="m-0 text-denied">Couldn’t load your API keys.</p>
  if (!state.enabled)
    return (
      <div className="card card-dashed flex flex-col gap-1 px-5 py-[18px]">
        <b>API keys are off in your organization.</b>
        <span className="text-[13px] text-muted-foreground">
          Connect your AI tools from <Link href="/me/access">My access</Link> by signing in, or ask your admins to turn API keys on.
        </span>
      </div>
    )

  const choices = EXPIRY_CHOICES.filter((d) => state.maxDays === null || d <= state.maxDays)
  if (state.maxDays !== null && !choices.includes(state.maxDays)) choices.push(state.maxDays)
  // The pick may not be offered (a cap under 30 days, or "never" after a cap is set): fall back to the first choice.
  const selected = days === 'never' ? (state.maxDays === null ? 'never' : String(choices[0])) : choices.includes(Number(days)) ? days : String(choices[0])

  return (
    <>
      {message ? <p className="m-0 text-allowed">{message}</p> : null}
      {error ? <p className="m-0 text-denied">{error}</p> : null}

      <section className="flex flex-col gap-3" aria-labelledby="create-key">
        <h2 id="create-key" className="kicker m-0 font-normal">
          1 · Create a key
        </h2>
        {created ? (
          <div className="card flex flex-col gap-2.5 border-allowed-line px-5 py-[18px]">
            <b>Copy your key for {created.name} now. You won’t see it again.</b>
            <div className="flex gap-2">
              <label htmlFor="new-api-key" className="sr-only">
                New API key
              </label>
              <input id="new-api-key" className="input mono text-[13px]" readOnly value={created.key} />
              <CopyButton key={created.key} value={created.key} />
            </div>
            <span className="text-[13px] text-muted-foreground">It is filled into the setup below until you press Done.</span>
            <button type="button" className="btn btn-sm btn-ghost self-start px-0" onClick={() => setCreated(null)}>
              Done
            </button>
          </div>
        ) : (
          <form
            className="card grid gap-2 px-5 py-[18px] sm:grid-cols-[1fr_180px_auto] sm:items-end"
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                const res = await apiFetch<{ key: string; apiKey: ApiKey }>('/v1/me/api-keys', {
                  method: 'POST',
                  body: JSON.stringify({ name: name.trim(), expiresInDays: selected === 'never' ? null : Number(selected) }),
                })
                setCreated({ key: res.key, name: res.apiKey.name })
                setName('')
                return 'Key created.'
              })
            }}
          >
            <div>
              <label className="label" htmlFor="api-key-name">
                Name
              </label>
              <input id="api-key-name" className="input" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} placeholder="The AI tool it is for" />
            </div>
            <div>
              <label className="label" htmlFor="api-key-expiry">
                Expires
              </label>
              <select id="api-key-expiry" className="select" value={selected} onChange={(e) => setDays(e.target.value)}>
                {choices.map((d) => (
                  <option key={d} value={String(d)}>
                    In {d} days
                  </option>
                ))}
                {state.maxDays === null ? <option value="never">Never</option> : null}
              </select>
            </div>
            <button type="submit" className="btn btn-key" disabled={busy || !name.trim()}>
              Create key
            </button>
          </form>
        )}
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="setup-key">
        <h2 id="setup-key" className="kicker m-0 font-normal">
          2 · Add it to your AI tool
        </h2>
        {state.orgEndpoint ? (
          <KeySetup url={state.orgEndpoint} apiKey={created?.key ?? null} />
        ) : (
          <p className="m-0 text-muted-foreground">Your connector URL isn’t set up yet. Ask your admins.</p>
        )}
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="your-keys">
        <h2 id="your-keys" className="kicker m-0 font-normal">
          Your keys
        </h2>
        {state.keys.length === 0 ? <p className="m-0 text-muted-foreground">No keys yet.</p> : null}
        {state.keys.map((k) => (
          <div key={k.id} className="card flex flex-wrap items-center gap-3.5 px-[18px] py-4">
            <div className="flex min-w-0 flex-[1_1_360px] flex-col gap-0.5">
              <b>{k.name}</b>
              <span className="text-[13px] text-muted-foreground">
                <span className="mono">{k.prefix}…</span> · {expiry(k)} · {used(k)}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-danger"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await apiFetch(`/v1/me/api-keys/${k.id}`, { method: 'DELETE' })
                  return `${k.name} key revoked.`
                })
              }
            >
              Revoke
            </button>
          </div>
        ))}
      </section>
    </>
  )
}

/** AI tools (admin): turn keys on or off, cap their expiry, and revoke anyone's key. */
export function OrgApiKeys() {
  const [state, setState] = useState<{ enabled: boolean; maxDays: number | null; keys: ApiKey[] } | null>(null)
  const load = useCallback(async () => setState(await apiFetch('/v1/api-keys')), [])
  const { busy, error, message, run } = useRunner(load)

  useEffect(() => {
    load().catch(() => setState(null))
  }, [load])

  if (!state) return null
  const patch = (body: Record<string, unknown>) =>
    apiFetch<{ revokedKeys: number }>('/v1/api-keys/settings', { method: 'PATCH', body: JSON.stringify(body) })

  return (
    <section id="api-keys" className="card flex flex-col gap-3 p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <b>Let members create API keys</b>
          <span className="text-[13px] text-muted-foreground">
            For AI tools that can’t sign in with OAuth. A key acts as the member who made it, with the same connectors, policies and
            role. It is not an AI tool on the allowlist, so rules for a specific AI tool don’t apply to it. Turning this off revokes every key.
          </span>
        </div>
        <Switch
          aria-label="Let members create API keys"
          checked={state.enabled}
          disabled={busy}
          onCheckedChange={(checked) =>
            void run(async () => {
              const r = await patch({ enabled: checked })
              return checked ? 'API keys on.' : `API keys off.${r.revokedKeys ? ` ${r.revokedKeys} key(s) revoked.` : ''}`
            })
          }
        />
      </div>
      {message ? <p className="m-0 text-allowed">{message}</p> : null}
      {error ? <p className="m-0 text-denied">{error}</p> : null}
      <div className="max-w-[260px]">
        <label className="label" htmlFor="api-key-max">
          Longest expiry a member can pick
        </label>
        <select
          id="api-key-max"
          className="select"
          disabled={busy}
          value={state.maxDays === null ? 'none' : String(state.maxDays)}
          onChange={(e) =>
            void run(async () => {
              await patch({ maxDays: e.target.value === 'none' ? null : Number(e.target.value) })
              return 'Expiry limit saved. It applies to new keys.'
            })
          }
        >
          {[...new Set([30, 60, 90, 180, 365, ...(state.maxDays === null ? [] : [state.maxDays])])]
            .sort((a, b) => a - b)
            .map((d) => (
              <option key={d} value={String(d)}>
                {d} days
              </option>
            ))}
          <option value="none">No limit (keys may never expire)</option>
        </select>
      </div>
      {state.keys.length ? (
        <div className="flex flex-col">
          {state.keys.map((k) => (
            <div key={k.id} className="kv items-center">
              <span>
                <b className="font-medium">{k.memberName ?? k.memberEmail}</b>{' '}
                <span className="text-muted-foreground">
                  · {k.name} · <span className="mono">{k.prefix}…</span> · {expiry(k)} · {used(k)}
                </span>
              </span>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await apiFetch(`/v1/api-keys/${k.id}`, { method: 'DELETE' })
                    return 'Key revoked.'
                  })
                }
              >
                Revoke
              </button>
            </div>
          ))}
        </div>
      ) : state.enabled ? (
        <span className="text-[13px] text-muted-foreground">No keys yet. Members create them on API keys (/me/api-keys).</span>
      ) : null}
    </section>
  )
}
