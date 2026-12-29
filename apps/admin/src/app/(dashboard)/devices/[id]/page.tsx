'use client'

import Link from 'next/link'
import { useParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { StatusBadge } from '@/components/status-badge'
import { downloadInventoryCsv } from '@/lib/inventory'
import { useRbacGuard } from '@/lib/use-rbac-guard'

type DriftFlag = { type: string; [key: string]: unknown }

interface InventoryConfigSource {
  sourceId: string
  scope: string
  clientDetected: boolean
  clientVersion?: string | null
  supportStatus: string
  policyStatus: string
  oauthGrantActive?: boolean | null
  mcpServers: {
    id?: string | null
    name: string
    transport: string
    proxyRouted: boolean
    secretConfigured: boolean
  }[]
  skillPacks: {
    skillPackId?: string
    version?: number
    contentHash: string
    installStatus: string
    source: string
  }[]
}

interface InventoryPayload {
  capturedAt?: string
  agentVersion?: string
  clientTargets?: Record<string, { sources: InventoryConfigSource[] }>
  drift?: DriftFlag[]
}

interface DeviceDetail {
  id: string
  hostname: string
  os: string
  agentVersion: string
  agentOutdated: boolean
  lastSeenAt: string | null
  member: { email: string | null; name: string | null } | null
  latestInventory: { capturedAt: string; payload: InventoryPayload } | null
}

const TABS = ['overview', 'mcp', 'skills', 'drift'] as const
type Tab = (typeof TABS)[number]

const DRIFT_HINTS: Record<string, string> = {
  local_mcp_not_in_catalog: 'Remove the MCP or add it to an approved bundle.',
  org_bundle_out_of_date: 'Sync the device to apply the latest published bundle.',
  secret_missing: 'Configure the required keychain secret on the device.',
  proxy_misconfigured: 'Re-apply the bundle so org MCP routes through the proxy.',
  skill_pack_out_of_date: 'Sync to install the pinned SkillPack version.',
  local_skill_pack_unmanaged: 'Remove unmanaged local SkillPacks or publish them for review.',
  policy_blocked: 'Remove blocked MCP servers or update org policy.',
  policy_unknown: 'Sync the device and verify MCP OAuth grant status.',
  unsupported_client_version: 'Upgrade the AI tool to a supported version.',
  client_not_detected: 'Install or open the client so the agent can inventory it.',
}

function driftLabel(flag: DriftFlag): string {
  switch (flag.type) {
    case 'local_mcp_not_in_catalog':
      return `Local MCP "${String(flag.mcpName)}" is not in the org catalog`
    case 'org_bundle_out_of_date':
      return `Bundle out of date (v${flag.actualVersion} → v${flag.expectedVersion})`
    case 'secret_missing':
      return `Missing keychain secret ${flag.keyId} for MCP ${flag.mcpServerId}`
    case 'proxy_misconfigured':
      return `MCP ${flag.mcpServerId} is not routed through the org proxy`
    case 'skill_pack_out_of_date':
      return `SkillPack ${flag.skillPackId} out of date (v${flag.actualVersion} → v${flag.expectedVersion})`
    case 'local_skill_pack_unmanaged':
      return `Unmanaged local SkillPack (${flag.contentHash})`
    case 'policy_blocked':
      return `MCP ${flag.mcpServerId} blocked by policy on ${flag.clientTarget}`
    case 'policy_unknown':
      return `MCP ${flag.mcpServerId} policy unknown on ${flag.clientTarget}`
    case 'unsupported_client_version':
      return `${flag.clientTarget} version ${flag.version} is unsupported`
    case 'client_not_detected':
      return `${flag.clientTarget} not detected on device`
    default:
      return flag.type
  }
}

function sourceMeta(source: InventoryConfigSource) {
  const grant =
    source.oauthGrantActive === true
      ? 'OAuth grant active'
      : source.oauthGrantActive === false
        ? 'OAuth grant inactive'
        : 'OAuth grant unknown'
  return `${source.supportStatus} · policy ${source.policyStatus} · ${grant}`
}

function SourceBadge({ source }: { source: InventoryConfigSource }) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-zinc-600">
      <code className="rounded bg-zinc-100 dark:bg-zinc-800 dark:text-zinc-300 px-1.5 py-0.5">{source.sourceId}</code>
      <span>{source.scope}</span>
      {source.clientVersion ? <span>v{source.clientVersion}</span> : null}
      <StatusBadge status={source.supportStatus} label={source.supportStatus} />
      <StatusBadge status={source.policyStatus} label={`policy ${source.policyStatus}`} />
      {source.oauthGrantActive === true ? (
        <StatusBadge status="active" label="oauth grant" className="bg-green-100 text-green-900" />
      ) : source.oauthGrantActive === false ? (
        <StatusBadge status="inactive" label="oauth grant" className="bg-red-100 text-red-900" />
      ) : null}
    </div>
  )
}

export default function DeviceDetailPage() {
  const { id } = useParams<{ id: string }>()
  const { allowed, loading: rbacLoading } = useRbacGuard('admin')
  const [device, setDevice] = useState<DeviceDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>('overview')
  const [exporting, setExporting] = useState(false)

  useEffect(() => {
    if (!allowed) return
    apiFetch<{ device: DeviceDetail }>(`/v1/devices/${id}`)
      .then((d) => setDevice(d.device))
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [id, allowed])

  if (rbacLoading) return <p className="text-zinc-500">Loading…</p>
  if (!allowed) return null
  if (!device) return <p className="text-zinc-500">{error ?? 'Loading…'}</p>

  const inventory = device.latestInventory?.payload
  const drift = inventory?.drift ?? []
  const clientTargets = inventory?.clientTargets ?? {}

  return (
    <div className="space-y-6">
      <Link href="/devices" className="text-sm text-zinc-600 underline">
        ← Devices
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">{device.hostname}</h1>
          <p className="text-zinc-600">{device.member?.email ?? 'Unknown member'}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link href="/ai-tools" className="text-sm text-zinc-600 underline">
            MCP grants
          </Link>
          <button
            type="button"
            disabled={!device.latestInventory || exporting}
            className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm disabled:opacity-50"
            onClick={async () => {
              setExporting(true)
              setExportError(null)
              try {
                await downloadInventoryCsv(device.id, device.hostname)
              } catch {
                setExportError('CSV export failed')
              } finally {
                setExporting(false)
              }
            }}
          >
            Export CSV
          </button>
        </div>
      </div>
      {exportError ? <p className="text-sm text-red-600">{exportError}</p> : null}

      <div className="flex gap-2 border-b border-zinc-200">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={`border-b-2 px-3 py-2 text-sm capitalize ${
              tab === t ? 'border-zinc-900 font-medium' : 'border-transparent text-zinc-500'
            }`}
          >
            {t === 'mcp' ? 'MCP servers' : t}
            {t === 'drift' && drift.length > 0 ? ` (${drift.length})` : ''}
          </button>
        ))}
      </div>

      {tab === 'overview' ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Overview</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid gap-2 text-sm md:grid-cols-2">
              <div>
                <dt className="text-zinc-500">OS</dt>
                <dd>{device.os}</dd>
              </div>
              <div>
                <dt className="text-zinc-500">Agent version</dt>
                <dd>
                  {device.agentVersion}
                  {device.agentOutdated ? ' (outdated)' : ''}
                </dd>
              </div>
              <div>
                <dt className="text-zinc-500">Last inventory</dt>
                <dd>
                  {device.latestInventory
                    ? new Date(device.latestInventory.capturedAt).toLocaleString()
                    : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-zinc-500">Last seen</dt>
                <dd>
                  {device.lastSeenAt ? new Date(device.lastSeenAt).toLocaleString() : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-zinc-500">Drift flags</dt>
                <dd>
                  {drift.length > 0 ? (
                    <StatusBadge
                      status="pending"
                      label={String(drift.length)}
                      className="bg-amber-100 text-amber-900"
                    />
                  ) : inventory ? (
                    'None'
                  ) : (
                    'No snapshot yet'
                  )}
                </dd>
              </div>
            </dl>
          </CardContent>
        </Card>
      ) : null}

      {tab === 'mcp' ? (
        <div className="space-y-4">
          {Object.keys(clientTargets).length > 0 ? (
            Object.entries(clientTargets).map(([clientTarget, data]) => (
              <Card key={clientTarget}>
                <CardHeader>
                  <CardTitle className="text-base capitalize">{clientTarget}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  {data.sources.map((source) => (
                    <div key={source.sourceId}>
                      <SourceBadge source={source} />
                      <p className="mb-2 text-xs text-zinc-500">{sourceMeta(source)}</p>
                      {source.mcpServers.length === 0 ? (
                        <p className="text-sm text-zinc-500">No MCP servers in this source.</p>
                      ) : (
                        <table className="w-full text-sm">
                          <thead className="text-left text-zinc-500">
                            <tr>
                              <th className="pb-2 font-medium">Name</th>
                              <th className="pb-2 font-medium">Transport</th>
                              <th className="pb-2 font-medium">Proxy</th>
                              <th className="pb-2 font-medium">Secrets</th>
                            </tr>
                          </thead>
                          <tbody>
                            {source.mcpServers.map((mcp) => (
                              <tr key={`${source.sourceId}-${mcp.name}`} className="border-t">
                                <td className="py-2">{mcp.name}</td>
                                <td className="py-2">{mcp.transport}</td>
                                <td className="py-2">{mcp.proxyRouted ? 'Yes' : 'No'}</td>
                                <td className="py-2">{mcp.secretConfigured ? 'OK' : 'Missing'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  ))}
                </CardContent>
              </Card>
            ))
          ) : (
            <p className="text-zinc-500">No inventory snapshot uploaded yet.</p>
          )}
        </div>
      ) : null}

      {tab === 'skills' ? (
        <div className="space-y-4">
          {Object.keys(clientTargets).length > 0 ? (
            Object.entries(clientTargets).map(([clientTarget, data]) => (
              <Card key={clientTarget}>
                <CardHeader>
                  <CardTitle className="text-base capitalize">
                    {clientTarget} SkillPacks
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  {data.sources.map((source) => (
                    <div key={source.sourceId}>
                      <SourceBadge source={source} />
                      {source.skillPacks.length === 0 ? (
                        <p className="text-sm text-zinc-500">No SkillPacks in this source.</p>
                      ) : (
                        <table className="w-full text-sm">
                          <thead className="text-left text-zinc-500">
                            <tr>
                              <th className="pb-2 font-medium">ID</th>
                              <th className="pb-2 font-medium">Version</th>
                              <th className="pb-2 font-medium">Status</th>
                              <th className="pb-2 font-medium">Source</th>
                            </tr>
                          </thead>
                          <tbody>
                            {source.skillPacks.map((pack) => (
                              <tr key={`${source.sourceId}-${pack.contentHash}`} className="border-t">
                                <td className="py-2">{pack.skillPackId ?? pack.contentHash}</td>
                                <td className="py-2">{pack.version ?? '—'}</td>
                                <td className="py-2">
                                  <StatusBadge
                                    status={pack.installStatus}
                                    label={pack.installStatus}
                                  />
                                </td>
                                <td className="py-2">{pack.source}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  ))}
                </CardContent>
              </Card>
            ))
          ) : (
            <p className="text-zinc-500">No inventory snapshot uploaded yet.</p>
          )}
        </div>
      ) : null}

      {tab === 'drift' ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Drift flags</CardTitle>
          </CardHeader>
          <CardContent>
            {drift.length === 0 ? (
              <p className="text-sm text-zinc-500">
                {inventory ? 'No drift detected.' : 'No inventory snapshot uploaded yet.'}
              </p>
            ) : (
              <ul className="space-y-3">
                {drift.map((flag, i) => (
                  <li key={i} className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm">
                    <p className="font-medium">{driftLabel(flag)}</p>
                    <p className="mt-1 text-zinc-600">
                      {DRIFT_HINTS[flag.type] ?? 'Review device configuration.'}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      ) : null}
    </div>
  )
}
