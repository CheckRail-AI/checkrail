import { useCallback, useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { ConfigurationDetail, DriftFlag } from '../types'

function driftLabel(flag: DriftFlag): string {
  switch (flag.type) {
    case 'local_mcp_not_in_catalog':
      return `Local MCP "${flag.mcpName}" is not in the org catalog`
    case 'org_bundle_out_of_date':
      return `Bundle out of date (expected v${flag.expectedVersion}, got v${flag.actualVersion})`
    case 'secret_missing':
      return `Missing secret "${flag.keyId}" for MCP ${flag.mcpServerId}`
    case 'proxy_misconfigured':
      return `Proxy misconfigured for MCP ${flag.mcpServerId}`
    case 'skill_pack_out_of_date':
      return `Skill pack ${flag.skillPackId} out of date (expected v${flag.expectedVersion}, got v${flag.actualVersion})`
    case 'local_skill_pack_unmanaged':
      return `Unmanaged local skill pack (${flag.contentHash.slice(0, 12)}…)`
  }
}

export function Configuration({ active }: { active: boolean }) {
  const [data, setData] = useState<ConfigurationDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const detail = await invoke<ConfigurationDetail>('get_configuration')
      setData(detail)
    } catch (e) {
      setError(String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (active) load()
  }, [active, load])

  if (loading && !data) return <p className="muted">Loading configuration…</p>
  if (error) return <p className="error">{error}</p>
  if (!data) return null

  return (
    <div className="panel">
      <div className="row spread">
        <div className="row">
          <span className="pill neutral">{data.bundles.length} bundles</span>
          <span className="pill neutral">{data.mcpCount} MCP</span>
          <span className="pill neutral">{data.skillPacks.length} skill packs</span>
          {data.drift.length > 0 && (
            <span className="pill warn">{data.drift.length} drift</span>
          )}
        </div>
        <button type="button" className="secondary" onClick={load} disabled={loading}>
          Refresh
        </button>
      </div>

      <p className="muted">Proxy mode: {data.proxyMode.replace('_', ' ')}</p>

      {data.drift.length > 0 && (
        <div className="callout warn">
          <strong>Drift detected</strong>
          <ul className="compact">
            {data.drift.map((flag, i) => (
              <li key={i}>{driftLabel(flag)}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="panel-section">
        <h2>Bundles</h2>
        {data.bundles.length === 0 ? (
          <p className="muted">No bundles synced yet.</p>
        ) : (
          data.bundles.map((bundle) => (
            <details key={bundle.slug} className="bundle" open={data.bundles.length === 1}>
              <summary>
                {bundle.slug} · v{bundle.version}
              </summary>
              {bundle.mcpServers.length === 0 ? (
                <p className="muted">No MCP servers in this bundle.</p>
              ) : (
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>MCP</th>
                      <th>Transport</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bundle.mcpServers.map((mcp) => (
                      <tr key={mcp.id}>
                        <td className="mono">{mcp.id}</td>
                        <td>{mcp.transport}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </details>
          ))
        )}
      </div>

      <div className="panel-section">
        <h2>Skill packs</h2>
        {data.skillPacks.length === 0 ? (
          <p className="muted">No skill packs in the synced bundles.</p>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Slug</th>
                <th>Version</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {data.skillPacks.map((pack) => (
                <tr key={pack.slug}>
                  <td className="mono">{pack.slug}</td>
                  <td>{pack.version ?? '—'}</td>
                  <td>{pack.installStatus}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
