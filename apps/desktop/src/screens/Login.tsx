import { useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { AppView } from '../types'

export function Login({ onView }: { onView: (v: AppView) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const attempt = useRef(0)
  const openedAt = useRef(0)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    // A double click must not open two sign-in tabs.
    if (busy && Date.now() - openedAt.current < 2_000) return
    openedAt.current = Date.now()
    // Asking again leaves the earlier browser tab working, so only the latest attempt may report a failure.
    const mine = ++attempt.current
    setBusy(true)
    setError(null)
    try {
      // The browser asks for the email and works out SSO and the organization.
      const view = await invoke<AppView>('start_login')
      onView(view)
    } catch (err) {
      if (mine !== attempt.current) return
      setError(String(err))
      setBusy(false)
    }
  }

  return (
    <div className="shell center">
      <form className="card" onSubmit={submit}>
        <h1>{busy ? 'Finish in your browser' : 'Sign in'}</h1>
        {busy ? (
          <p className="muted" role="status">
            We opened a sign-in page. If it emails you a link, open that link on this computer, in the same browser. Not in
            your inbox? Check spam. This window carries on by itself.
          </p>
        ) : (
          <p className="muted">
            Sign in with your work account in your browser. This laptop then gets your organization’s managed
            configuration.
          </p>
        )}
        <button type="submit" className={busy ? 'secondary' : undefined} autoFocus>
          {busy ? 'Open the browser again' : 'Sign in with your browser'}
        </button>
        {error && <p className="error">{error}</p>}
      </form>
    </div>
  )
}
