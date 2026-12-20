'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { KeyRound } from 'lucide-react'
import { apiFetch, ApiError } from '@/lib/api'
import { safeHttpUrl } from '@/lib/utils'
import { type CatalogTool, type Connector } from './types'
import { VendorLogo } from './vendor-logo'

type TestResult =
  | { status: 'ok'; tools: CatalogTool[]; overCap: boolean }
  | { status: 'not_linked'; linkUrl?: string }
  | { status: 'error'; code: string; message: string }

export function toolCounts(tools: CatalogTool[]) {
  return {
    total: tools.length,
    readOnly: tools.filter((t) => t.readOnlyHint === true).length,
    destructive: tools.filter((t) => t.destructiveHint === true).length,
    unannotated: tools.filter((t) => t.unannotated).length,
    write: tools.filter((t) => t.readOnlyHint === false && t.destructiveHint !== true).length,
  }
}

function Stat({ value, label, tone }: { value: number; label: string; tone?: 'deny' | 'dashed' }) {
  return (
    <div className={`card bg-secondary p-4 ${tone === 'dashed' ? 'border-dashed' : ''}`}>
      <div className={`text-2xl font-bold ${tone === 'deny' ? 'text-denied' : ''}`}>{value}</div>
      <div className="text-muted-foreground">{label}</div>
    </div>
  )
}

/**
 * "Test with your account": the gateway lists the connector's tools
 * as you, never calling one. The listing becomes its catalog, so policy is set
 * against real tool names. Not linked yet: link in a new window, then it re-tests
 * when you come back.
 */
export function TestPanel({
  slug,
  name,
  icon,
  authType,
  onTools,
}: {
  slug: string
  name: string
  icon?: string | null
  authType?: Connector['auth']['type']
  onTools?: (tools: CatalogTool[]) => void
}) {
  const [result, setResult] = useState<TestResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // A ref, not a dep: a caller's inline onTools that reloads the page would otherwise re-run the test forever.
  const latestOnTools = useRef(onTools)
  useEffect(() => {
    latestOnTools.current = onTools
  })

  const run = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await apiFetch<TestResult>(`/v1/connectors/${encodeURIComponent(slug)}/test`, { method: 'POST', body: '{}' })
      setResult(r)
      if (r.status === 'ok') latestOnTools.current?.(r.tools)
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { detail?: string } | undefined) : undefined
      // A bare network error (TypeError) means the API itself, or a proxy in front of it, did not answer.
      setError(body?.detail ?? (err instanceof TypeError ? 'Could not reach the CheckRail API.' : err instanceof Error ? err.message : 'Test failed'))
    } finally {
      setBusy(false)
    }
  }, [slug])

  useEffect(() => {
    void run()
  }, [run])

  // Back from the provider's sign-in window: test again.
  useEffect(() => {
    if (result?.status !== 'not_linked') return
    const again = () => void run()
    window.addEventListener('focus', again)
    return () => window.removeEventListener('focus', again)
  }, [result, run])

  if (!result && busy) return <p className="m-0 text-muted-foreground">Asking {name} which tools it offers…</p>

  return (
    <div className="flex flex-col gap-4">
      {error ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="badge b-deny">failed</span>
          <span>{error}</span>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run()}>
            {busy ? 'Testing…' : 'Test again'}
          </button>
        </div>
      ) : null}
      {result?.status === 'not_linked' ? (
        <div className="flex flex-wrap items-center gap-4 rounded-xl border border-dashed border-credential-line p-5">
          <VendorLogo name={name} icon={icon} className="logo" />
          <span className="flex-[1_1_260px] text-muted-foreground">
            Opens {name}’s sign-in in a new window. You’ll see the scopes your organization’s app asks for.
          </span>
          {(() => {
            const linkHref = safeHttpUrl(result.linkUrl)
            return linkHref ? (
              <a className="btn btn-key" href={linkHref} target="_blank" rel="noopener noreferrer">
                <KeyRound className="size-4" aria-hidden />
                Link my {name}
              </a>
            ) : (
              <span className="text-credential">Set up sign-in first.</span>
            )
          })()}
        </div>
      ) : null}
      {result?.status === 'error' ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="badge b-deny">failed</span>
          <span>{result.message}</span>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run()}>
            Test again
          </button>
        </div>
      ) : null}
      {result?.status === 'ok' ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <span className="badge b-key">{authType === 'none' ? 'tested' : 'linked'}</span>
            <span>
              {authType === 'static_headers' || authType === 'client_credentials'
                ? 'Tested with your organization’s credentials.'
                : authType === 'none'
                  ? 'Tested.'
                  : 'Tested with your own account.'}
            </span>
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void run()}>
              {busy ? 'Testing…' : 'Test again'}
            </button>
          </div>
          {(() => {
            const n = toolCounts(result.tools)
            return (
              <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr))]">
                <Stat value={n.total} label="tools found" />
                <Stat value={n.readOnly} label="read-only" />
                <Stat value={n.write} label="write" />
                <Stat value={n.destructive} label="destructive" tone="deny" />
                <Stat value={n.unannotated} label="no annotation" tone="dashed" />
              </div>
            )
          })()}
          {result.overCap ? (
            <p className="m-0 text-credential">More tools than an AI tool sees at once (100): grant it narrowly or block some tools.</p>
          ) : null}
          <span className="text-[13px] text-muted-foreground">
            Only tool names, descriptions and schemas are kept (the tool catalog). No data from {name} is read.
          </span>
        </>
      ) : null}
    </div>
  )
}
