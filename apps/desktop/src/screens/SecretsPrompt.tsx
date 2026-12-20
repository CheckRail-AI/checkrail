import { useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { AppView } from '../types'

export function SecretsPrompt({
  keys,
  onView,
}: {
  keys: string[]
  onView: (v: AppView) => void
}) {
  const [values, setValues] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save(key: string) {
    const value = values[key]?.trim()
    if (!value) return
    setBusy(true)
    setError(null)
    try {
      const view = await invoke<AppView>('save_keychain_secret', { key, value })
      onView(view)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="shell">
      <div className="card wide">
        <h1>Missing MCP secrets</h1>
        <p>
          Your organization bundle references secrets that must be stored in the OS
          keychain before sync can apply managed configuration.
        </p>
        {error && <p className="error">{error}</p>}
        <ul className="secret-list">
          {keys.map((key) => (
            <li key={key}>
              <label htmlFor={`secret-${key}`}>{key}</label>
              <input
                id={`secret-${key}`}
                type="password"
                autoComplete="off"
                value={values[key] ?? ''}
                onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))}
              />
              <button disabled={busy || !values[key]?.trim()} onClick={() => save(key)}>
                Save
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}
