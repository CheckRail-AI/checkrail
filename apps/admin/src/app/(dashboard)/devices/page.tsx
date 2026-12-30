'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { useRbacGuard } from '@/lib/use-rbac-guard'

interface DeviceRow {
  id: string
  hostname: string
  os: string
  agentVersion: string
  agentOutdated: boolean
  lastSeenAt: string | null
  driftCount: number
  inventoryCapturedAt: string | null
  member: { email: string | null; name: string | null }
}

interface Source {
  clientDetected: boolean
  mcpServers: { name: string; proxyRouted: boolean }[]
}
interface Detail {
  id: string
  latestInventory: {
    payload: { clientTargets?: Record<string, { sources: Source[] }>; drift?: { type: string; mcpName?: string; mcpServerId?: string }[] }
  } | null
}

const STALE_MS = 7 * 24 * 60 * 60 * 1000
const CLIENT_NAMES: Record<string, string> = {
  cursor: 'Cursor',
  'claude-code': 'Claude Code',
  vscode: 'VS Code',
  antigravity: 'Antigravity',
  'gemini-cli': 'Gemini CLI (deprecated)',
  'copilot-cli': 'Copilot CLI',
  codex: 'Codex',
  opencode: 'OpenCode',
}

function status(d: DeviceRow) {
  if (d.driftCount > 0) return { text: 'drift', cls: 'badge b-deny' }
  if (!d.lastSeenAt || Date.now() - new Date(d.lastSeenAt).getTime() > STALE_MS) return { text: 'not seen', cls: 'badge b-pend' }
  if (!d.inventoryCapturedAt) return { text: 'no inventory', cls: 'badge b-pend' }
  return { text: 'in sync', cls: 'badge b-allow' }
}

function seen(iso: string | null) {
  if (!iso) return 'never'
  const min = (Date.now() - new Date(iso).getTime()) / 60000
  if (min < 2) return 'just now'
  if (min < 60) return `${Math.floor(min)} min ago`
  if (min < 1440) return `${Math.floor(min / 60)} h ago`
  return `${Math.floor(min / 1440)} days ago`
}

/** Devices (CheckRail Agent): laptops, what is on them, and whether it matches the managed configuration. */
export default function DevicesPage() {
  const { allowed, loading } = useRbacGuard('admin')
  const [devices, setDevices] = useState<DeviceRow[] | null>(null)
  const [serverVersion, setServerVersion] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!allowed) return
    apiFetch<{ devices: DeviceRow[]; serverVersion: string | null }>('/v1/devices')
      .then((d) => {
        setDevices(d.devices)
        setServerVersion(d.serverVersion)
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [allowed])

  const sel = devices?.find((d) => d.id === selected) ?? devices?.[0] ?? null
  useEffect(() => {
    if (!sel) return
    setDetail(null)
    apiFetch<Detail>(`/v1/devices/${sel.id}`)
      .then(setDetail)
      .catch(() => undefined)
  }, [sel])

  if (loading || !allowed) return null
  const stale = (d: DeviceRow) => !d.lastSeenAt || Date.now() - new Date(d.lastSeenAt).getTime() > STALE_MS
  const targets = detail?.latestInventory?.payload.clientTargets ?? {}
  const clients = Object.entries(targets)
    .filter(([, t]) => t.sources.some((s) => s.clientDetected))
    .map(([k]) => CLIENT_NAMES[k] ?? k)
  const servers = [
    ...new Map(
      Object.values(targets)
        .flatMap((t) => t.sources.flatMap((s) => s.mcpServers))
        .map((m) => [m.name, m]),
    ).values(),
  ]
  const unapproved = new Set((detail?.latestInventory?.payload.drift ?? []).flatMap((f) => (f.type === 'local_mcp_not_in_catalog' && f.mcpName ? [f.mcpName] : [])))

  return (
    <>
      <div className="flex max-w-[680px] flex-col gap-1">
        <span className="kicker">CheckRail Agent</span>
        <h1 className="m-0 text-[28px] leading-9 font-semibold">Devices</h1>
        <p className="m-0 text-muted-foreground">Laptops running CheckRail Agent, what’s installed on them, and whether it matches the managed configuration.</p>
      </div>
      {error ? <p className="m-0 text-denied">{error}</p> : null}

      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(170px,100%),1fr))]">
        <div className="card px-4 py-3.5">
          <div className="text-[13px] text-muted-foreground">Laptops</div>
          <div className="text-[22px] font-semibold">{devices?.length ?? '—'}</div>
        </div>
        <div className="card px-4 py-3.5">
          <div className="text-[13px] text-muted-foreground">In sync</div>
          <div className="text-[22px] font-semibold text-allowed">{devices?.filter((d) => status(d).text === 'in sync').length ?? '—'}</div>
        </div>
        <div className="card px-4 py-3.5">
          <div className="text-[13px] text-muted-foreground">Drift</div>
          <div className="text-[22px] font-semibold text-denied">{devices?.filter((d) => d.driftCount > 0).length ?? '—'}</div>
        </div>
        <div className="card card-dashed px-4 py-3.5">
          <div className="text-[13px] text-muted-foreground">Not seen in 7 days</div>
          <div className="text-[22px] font-semibold">{devices?.filter(stale).length ?? '—'}</div>
        </div>
        <div className="card px-4 py-3.5">
          <div className="text-[13px] text-muted-foreground">Outdated CheckRail Agent</div>
          <div className="text-[22px] font-semibold">{devices?.filter((d) => d.agentOutdated).length ?? '—'}</div>
        </div>
      </div>

      {devices && devices.length === 0 ? (
        <div className="card card-dashed p-10 text-center text-muted-foreground">No laptops enrolled yet. Install CheckRail Agent and sign in to register one.</div>
      ) : null}

      {devices && sel ? (
        <div className="flex flex-wrap items-start gap-5">
          <div className="card min-w-0 flex-[999_1_560px] overflow-x-auto">
            <table className="tbl min-w-[780px]">
              <thead>
                <tr>
                  <th>Laptop</th>
                  <th>Member</th>
                  <th>OS</th>
                  <th>CheckRail Agent</th>
                  <th>Status</th>
                  <th>Last seen</th>
                </tr>
              </thead>
              <tbody>
                {devices.map((d) => {
                  const st = status(d)
                  return (
                    <tr key={d.id} className={d.id === sel.id ? 'bg-secondary' : ''}>
                      <td>
                        <button type="button" className="rowbtn" aria-pressed={d.id === sel.id} onClick={() => setSelected(d.id)}>
                          {d.hostname}
                        </button>
                      </td>
                      <td>{d.member.name ?? d.member.email ?? '—'}</td>
                      <td className="text-muted-foreground">{d.os}</td>
                      <td>
                        <span className="flex items-center gap-2">
                          <span className="mono text-[13px]">{d.agentVersion}</span>
                          {d.agentOutdated ? <span className="badge b-pend">Outdated</span> : null}
                        </span>
                      </td>
                      <td>
                        <span className={st.cls}>
                          {st.text}
                          {d.driftCount ? ` · ${d.driftCount}` : ''}
                        </span>
                      </td>
                      <td className="text-muted-foreground">{seen(d.lastSeenAt)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            {serverVersion && devices.some((d) => d.agentOutdated) ? (
              <p className="m-0 px-4 py-3 text-[13px] text-muted-foreground">Outdated means older than this server, v{serverVersion}.</p>
            ) : null}
          </div>
          <aside className="card flex flex-[1_1_300px] flex-col gap-3 p-5" aria-label={`${sel.hostname} details`}>
            <div className="flex items-center justify-between">
              <b className="mono font-medium">{sel.hostname}</b>
              <span className={status(sel).cls}>{status(sel).text}</span>
            </div>
            <span className="text-muted-foreground">
              {sel.member.name ?? sel.member.email ?? 'Unassigned'} · {sel.os} · agent {sel.agentVersion}
            </span>
            {detail === null ? <span className="text-muted-foreground">Loading inventory…</span> : null}
            {detail && !detail.latestInventory ? <span className="text-muted-foreground">No inventory reported yet.</span> : null}
            {clients.length ? <span className="text-[13px] text-muted-foreground">AI tools: {clients.join(', ')}</span> : null}
            {servers.map((m) => {
              const state = unapproved.has(m.name) ? { text: 'not approved', cls: 'badge b-deny' } : m.proxyRouted ? { text: 'managed', cls: 'badge b-allow' } : { text: 'bypasses CheckRail', cls: 'badge b-deny' }
              return (
                <div key={m.name} className="flex justify-between gap-3 border-b border-border py-2">
                  <span className="mono text-[13px]">{m.name}</span>
                  <span className={state.cls}>{state.text}</span>
                </div>
              )
            })}
            <Link className="btn btn-sm self-start" href={`/devices/${sel.id}`}>
              Open {sel.hostname}
            </Link>
            {sel.driftCount ? (
              <span className="text-[13px] text-muted-foreground">The agent repairs drift on its next sync; the detail page says how to fix each item.</span>
            ) : null}
          </aside>
        </div>
      ) : null}
    </>
  )
}
