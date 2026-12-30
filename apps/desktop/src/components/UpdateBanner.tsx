import { useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { AgentStatus } from '../types'

/** A newer CheckRail Agent exists: install it (self-updating builds) or say who sends it out (all others). */
export function UpdateBanner({
  update,
  onLater,
}: {
  update: NonNullable<AgentStatus['update']>
  onLater: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function restart() {
    setBusy(true)
    setError(null)
    try {
      await invoke('restart_to_update')
    } catch (e) {
      setError(String(e))
      setBusy(false)
    }
  }

  if (update.state === 'waiting') return null
  if (update.state === 'notice') {
    return (
      <section className="callout info" role="status">
        <strong>CheckRail Agent is out of date</strong>
        <p>Your IT team sends out version {update.version}. You can keep working until then.</p>
      </section>
    )
  }
  return (
    <section className="callout info" role="status">
      <strong>Version {update.version} is ready</strong>
      <p>
        {update.state === 'ready'
          ? 'It installs when CheckRail Agent quits. Restarting now stops your AI tools’ connections for a few seconds.'
          : 'Restarting installs it and stops your AI tools’ connections for a few seconds. Your laptop asks for an administrator’s approval.'}
      </p>
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button type="button" onClick={restart} disabled={busy}>
          {busy ? 'Restarting…' : 'Restart now'}
        </button>
        <button type="button" className="secondary" onClick={() => onLater()} disabled={busy}>
          Later
        </button>
      </div>
    </section>
  )
}
