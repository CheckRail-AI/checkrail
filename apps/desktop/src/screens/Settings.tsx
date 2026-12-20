import { useCallback, useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'
import type { AgentSettings, AgentStatus, AppView, SecretKeyStatus } from '../types'

const socialLinks = [
  { label: 'LinkedIn', href: 'https://www.linkedin.com/showcase/checkrailai' },
  { label: 'X / Twitter', href: 'https://x.com/checkrailai' },
  { label: 'GitHub', href: 'https://github.com/CheckRail-AI/checkrail' },
  { label: 'YouTube', href: 'https://www.youtube.com/@CheckRailAI' },
]

export function isSafeHttpsUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false
  try {
    return new URL(raw).protocol === 'https:'
  } catch {
    return false
  }
}

export function Settings({
  status,
  onView,
}: {
  status: AgentStatus
  onView: (v: AppView) => void
}) {
  const [settings, setSettings] = useState<AgentSettings | null>(null)
  const [secrets, setSecrets] = useState<SecretKeyStatus[]>([])
  const [secretValues, setSecretValues] = useState<Record<string, string>>({})
  const [apiUrl, setApiUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const [s, sec] = await Promise.all([
        invoke<AgentSettings>('get_settings'),
        invoke<SecretKeyStatus[]>('list_required_secrets'),
      ])
      setSettings(s)
      setSecrets(sec)
      setApiUrl(s.apiUrl)
    } catch (e) {
      setError(String(e))
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function logout() {
    const view = await invoke<AppView>('logout')
    onView(view)
  }

  async function saveApiUrl() {
    setBusy(true)
    setError(null)
    try {
      await invoke('update_settings', { apiUrl: apiUrl.trim() })
      setMessage('API URL updated')
      await load()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  async function toggleLaunchAtLogin(enabled: boolean) {
    setBusy(true)
    setError(null)
    try {
      await invoke('set_launch_at_login', { enabled })
      await load()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  async function openLogs() {
    try {
      await invoke('open_logs_folder')
    } catch (e) {
      setError(String(e))
    }
  }

  async function saveSecret(key: string) {
    const value = secretValues[key]?.trim()
    if (!value) return
    setBusy(true)
    setError(null)
    try {
      const view = await invoke<AppView>('save_keychain_secret', { key, value })
      setSecretValues((v) => ({ ...v, [key]: '' }))
      setMessage(`Saved ${key}`)
      await load()
      onView(view)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  async function deleteSecret(key: string) {
    setBusy(true)
    setError(null)
    try {
      const view = await invoke<AppView>('delete_keychain_secret', { key })
      setMessage(`Removed ${key}`)
      await load()
      onView(view)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  async function copyDeviceId() {
    try {
      await navigator.clipboard.writeText(status.deviceId)
      setMessage('Device ID copied')
    } catch {
      setError('Could not copy to clipboard')
    }
  }

  if (!settings) return <p className="muted">Loading settings…</p>

  return (
    <div className="panel">
      {error && <p className="error">{error}</p>}
      {message && <p className="muted">{message}</p>}

      <div className="panel-section">
        <h2>Account</h2>
        <dl>
          {settings.userName && (
            <>
              <dt>Name</dt>
              <dd>{settings.userName}</dd>
            </>
          )}
          {settings.userEmail && (
            <>
              <dt>Email</dt>
              <dd>{settings.userEmail}</dd>
            </>
          )}
          <dt>Organization</dt>
          <dd>{settings.orgName}</dd>
          <dt>Device ID</dt>
          <dd className="row">
            <span className="mono">{settings.deviceId}</span>
            <button type="button" className="ghost" onClick={copyDeviceId}>
              Copy
            </button>
          </dd>
        </dl>
        {isSafeHttpsUrl(settings.privacyPolicyUrl) && (
          <p>
            <a href={settings.privacyPolicyUrl} target="_blank" rel="noreferrer">
              Privacy policy
            </a>
          </p>
        )}
        <button type="button" className="secondary" onClick={logout}>
          Sign out
        </button>
      </div>

      <div className="panel-section">
        <h2>MCP secrets</h2>
        <p className="muted">Secrets are stored in the OS keychain only.</p>
        {secrets.length === 0 ? (
          <p className="muted">No keychain placeholders in the current manifest.</p>
        ) : (
          <ul className="secret-list">
            {secrets.map((sec) => (
              <li key={sec.key}>
                <div className="row spread">
                  <span className="mono">{sec.key}</span>
                  <span className={`pill ${sec.configured ? 'ok' : 'warn'}`}>
                    {sec.configured ? 'Configured' : 'Missing'}
                  </span>
                </div>
                <input
                  type="password"
                  autoComplete="off"
                  placeholder={sec.configured ? 'Enter new value to rotate' : 'Required value'}
                  value={secretValues[sec.key] ?? ''}
                  onChange={(e) =>
                    setSecretValues((v) => ({ ...v, [sec.key]: e.target.value }))
                  }
                />
                <div className="row">
                  <button
                    type="button"
                    disabled={busy || !secretValues[sec.key]?.trim()}
                    onClick={() => saveSecret(sec.key)}
                  >
                    Save
                  </button>
                  {sec.configured && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => deleteSecret(sec.key)}
                    >
                      Remove
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="panel-section">
        <h2>Advanced</h2>
        <dl>
          <dt>Proxy mode</dt>
          <dd>{settings.proxyMode.replace('_', ' ')}</dd>
          <dt>Poll interval</dt>
          <dd>{settings.pollIntervalMinutes} min</dd>
        </dl>
        <div className="toggle-row">
          <span>Launch at login</span>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={settings.launchAtLogin}
              disabled={busy}
              onChange={(e) => toggleLaunchAtLogin(e.target.checked)}
            />
            Enabled
          </label>
        </div>
        <button type="button" className="secondary" onClick={openLogs}>
          Open logs folder
        </button>
        {settings.devMode && (
          <>
            <label>
              API URL (dev)
              <input
                type="url"
                value={apiUrl}
                onChange={(e) => setApiUrl(e.target.value)}
              />
            </label>
            <button type="button" disabled={busy} onClick={saveApiUrl}>
              Save API URL
            </button>
          </>
        )}
      </div>

      <div className="panel-section">
        <h2>Follow CheckRail</h2>
        <div className="row">
          {socialLinks.map((l) => (
            <button key={l.href} type="button" className="ghost" onClick={() => openUrl(l.href).catch((e) => setError(String(e)))}>
              {l.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
