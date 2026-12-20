import { useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'
import type { AppView, OrgContext } from '../types'
import { isSafeHttpsUrl } from './Settings'

export function Consent({ org, onView }: { org: OrgContext; onView: (v: AppView) => void }) {
  const [agreed, setAgreed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function accept() {
    setBusy(true)
    setError(null)
    try {
      const view = await invoke<AppView>('accept_consent')
      onView(view)
    } catch (err) {
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }

  async function cancel() {
    const view = await invoke<AppView>('logout')
    onView(view)
  }

  const privacyPolicyUrl = isSafeHttpsUrl(org.privacyPolicyUrl) ? org.privacyPolicyUrl : null

  return (
    <div className="shell center">
      <div className="card">
        <h1>{org.name}</h1>
        <p>
          This employer-managed laptop will receive AI configuration (MCP
          servers and skills) managed by <strong>{org.name}</strong>.
        </p>
        <p>
          {org.name} may view the AI configuration inventory and MCP usage
          metadata on this device, and the tool lists its approved MCP servers
          advertise. Prompts, arguments, and responses are never collected.
        </p>
        {privacyPolicyUrl && (
          <p>
            <a
              href={privacyPolicyUrl}
              onClick={(e) => {
                e.preventDefault()
                void openUrl(privacyPolicyUrl)
              }}
            >
              Privacy policy
            </a>
          </p>
        )}
        <label className="checkbox">
          <input
            type="checkbox"
            checked={agreed}
            onChange={(e) => setAgreed(e.target.checked)}
            disabled={busy}
          />
          I understand and agree
        </label>
        <div className="row">
          <button onClick={accept} disabled={!agreed || busy}>
            {busy ? 'Registering…' : 'Agree and continue'}
          </button>
          <button className="secondary" onClick={cancel} disabled={busy}>
            Cancel
          </button>
        </div>
        {error && <p className="error">{error}</p>}
      </div>
    </div>
  )
}
