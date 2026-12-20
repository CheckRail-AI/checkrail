import { useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { AppView } from '../types'

export function Login({ onView }: { onView: (v: AppView) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      // The browser asks for the email and works out SSO and the organization.
      const view = await invoke<AppView>('start_login')
      onView(view)
    } catch (err) {
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="shell center">
      <form className="card" onSubmit={submit}>
        <h1>Sign in</h1>
        <p className="muted">
          Sign in with your work account in your browser. This laptop then gets your organization’s managed
          configuration.
        </p>
        <button type="submit" disabled={busy} autoFocus>
          {busy ? 'Waiting for browser…' : 'Sign in with your browser'}
        </button>
        {error && <p className="error">{error}</p>}
      </form>
    </div>
  )
}
