import { useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { AgentStatus, AppView } from '../types'

function formatTime(iso: string | null): string {
  if (!iso) return 'never'
  return new Date(iso).toLocaleString()
}

export function Overview({
  status,
  onView,
}: {
  status: AgentStatus
  onView: (v: AppView) => void
}) {
  const [busy, setBusy] = useState(false)

  async function syncNow() {
    setBusy(true)
    try {
      const view = await invoke<AppView>('sync_now')
      onView(view)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="panel">
      {status.accessRevoked && (
        <p className="callout warn">
          Your organization access has been revoked. Sync is stopped — contact your IT
          administrator.
        </p>
      )}
      <div className="stat-grid">
        <div className="stat-card">
          <div className="value">{status.bundleCount}</div>
          <div className="label">Bundles</div>
        </div>
        <div className="stat-card">
          <div className="value">{status.appliedCount}</div>
          <div className="label">Files applied</div>
        </div>
        <div className="stat-card">
          <div className="value">{status.pollIntervalMinutes}m</div>
          <div className="label">Poll interval</div>
        </div>
      </div>
      <div className="panel-section">
        <h2>Device</h2>
        <dl>
          <dt>Device ID</dt>
          <dd className="mono">{status.deviceId}</dd>
          <dt>Last sync</dt>
          <dd>{formatTime(status.lastSyncAt)}</dd>
          <dt>Organization</dt>
          <dd>{status.orgSlug}</dd>
        </dl>
        {status.lastError && !status.accessRevoked && (
          <p className="error">Last error: {status.lastError}</p>
        )}
        <div className="row">
          <button onClick={syncNow} disabled={busy || status.accessRevoked}>
            {busy ? 'Syncing…' : 'Sync now'}
          </button>
        </div>
      </div>
    </div>
  )
}
