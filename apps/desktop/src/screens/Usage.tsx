import { useCallback, useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { UsageDetail, UsagePreset } from '../types'

const PRESETS: UsagePreset[] = ['7d', '30d', '90d']

export function Usage({ active }: { active: boolean }) {
  const [preset, setPreset] = useState<UsagePreset>('7d')
  const [data, setData] = useState<UsageDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const load = useCallback(
    async (p: UsagePreset) => {
      setLoading(true)
      setError(null)
      try {
        const detail = await invoke<UsageDetail>('get_usage', { preset: p })
        setData(detail)
      } catch (e) {
        setError(String(e))
      } finally {
        setLoading(false)
      }
    },
    [],
  )

  useEffect(() => {
    if (active) load(preset)
  }, [active, preset, load])

  const maxCount = Math.max(1, ...(data?.series.map((s) => s.count) ?? [1]))

  return (
    <div className="panel">
      <div className="row spread">
        <div className="preset-group">
          {PRESETS.map((p) => (
            <button
              key={p}
              type="button"
              className={`secondary${preset === p ? ' active' : ''}`}
              onClick={() => setPreset(p)}
            >
              {p}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="secondary"
          onClick={() => load(preset)}
          disabled={loading}
        >
          Refresh
        </button>
      </div>

      {loading && !data && <p className="muted">Loading usage…</p>}
      {error && <p className="error">{error}</p>}

      {data && (
        <>
          <div className="stat-grid">
            <div className="stat-card">
              <div className="value">{data.totalInvocations}</div>
              <div className="label">Invocations</div>
            </div>
            <div className="stat-card">
              <div className="value">{(data.errorRate * 100).toFixed(1)}%</div>
              <div className="label">Error rate</div>
            </div>
            <div className="stat-card">
              <div className="value">
                {data.lastActive ? new Date(data.lastActive).toLocaleDateString() : '—'}
              </div>
              <div className="label">Last active</div>
            </div>
          </div>

          {data.series.length > 0 && (
            <div className="panel-section">
              <h2>Daily activity</h2>
              <div className="sparkline" aria-hidden>
                {data.series.map((point) => (
                  <div
                    key={point.date}
                    className="sparkline-bar"
                    style={{ height: `${Math.max(4, (point.count / maxCount) * 100)}%` }}
                    title={`${point.date}: ${point.count}`}
                  />
                ))}
              </div>
            </div>
          )}

          <div className="panel-section">
            <h2>Top tools</h2>
            {data.topTools.length === 0 ? (
              <p className="muted">No MCP tool usage in this period.</p>
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Tool</th>
                    <th>MCP</th>
                    <th>Calls</th>
                  </tr>
                </thead>
                <tbody>
                  {data.topTools.map((row) => (
                    <tr key={`${row.mcpServerId}:${row.toolName}`}>
                      <td>{row.toolName}</td>
                      <td className="mono">{row.mcpServerId}</td>
                      <td>{row.invocations}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </div>
  )
}
