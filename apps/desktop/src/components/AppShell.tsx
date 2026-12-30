import { useState } from 'react'
import type { AgentStatus, AppView } from '../types'
import { Tabs, type TabId } from './Tabs'
import { Overview } from '../screens/Overview'
import { Configuration } from '../screens/Configuration'
import { Usage } from '../screens/Usage'
import { Settings } from '../screens/Settings'
import { CheckRailLogo } from './CheckRailLogo'
import { useTheme } from './ThemeProvider'
import { UpdateBanner } from './UpdateBanner'

function healthPill(status: AgentStatus) {
  if (status.accessRevoked) return { cls: 'bad', label: 'Access revoked' }
  if (status.lastSyncOk === false) return { cls: 'warn', label: 'Sync failing' }
  return { cls: 'ok', label: 'Healthy' }
}

export function AppShell({
  status,
  onView,
}: {
  status: AgentStatus
  onView: (v: AppView) => void
}) {
  const [tab, setTab] = useState<TabId>('overview')
  const [later, setLater] = useState<string | null>(null)
  const { theme, setTheme } = useTheme()
  const health = healthPill(status)

  return (
    <div className="app-shell">
      <header className="app-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
          <CheckRailLogo variant="horizontal" size={145} />
          <div style={{ display: 'flex', flexDirection: 'column', borderLeft: '1px solid var(--border)', paddingLeft: '0.75rem' }}>
            <h1 style={{ fontSize: '0.85rem', margin: 0, fontWeight: 600, color: 'var(--foreground)' }}>
              {status.orgName || 'Enterprise'}
            </h1>
            <p className="app-subtitle" style={{ fontSize: '0.72rem', margin: '0.1rem 0 0', color: 'var(--muted)', opacity: 0.85 }}>
              {status.userName || status.userEmail || 'CheckRail Agent'}
            </p>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          <div className="theme-toggle-desktop" style={{ display: 'flex', alignItems: 'center', gap: '2px', background: 'var(--muted-bg)', padding: '2px', borderRadius: '8px', border: '1px solid var(--border)' }}>
            <button
              onClick={() => setTheme('light')}
              className={theme === 'light' ? 'active' : ''}
              style={{
                color: theme === 'light' ? 'var(--primary-foreground)' : 'var(--muted)',
                cursor: 'pointer'
              }}
              title="Light"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>
            </button>
            <button
              onClick={() => setTheme('dark')}
              className={theme === 'dark' ? 'active' : ''}
              style={{
                color: theme === 'dark' ? 'var(--primary-foreground)' : 'var(--muted)',
                cursor: 'pointer'
              }}
              title="Dark"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>
            </button>
            <button
              onClick={() => setTheme('system')}
              className={theme === 'system' ? 'active' : ''}
              style={{
                color: theme === 'system' ? 'var(--primary-foreground)' : 'var(--muted)',
                cursor: 'pointer'
              }}
              title="System"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><rect width="18" height="12" x="3" y="4" rx="2" ry="2"/><line x1="2" x2="22" y1="20" y2="20"/><line x1="5" x2="19" y1="16" y2="16"/></svg>
            </button>
          </div>
          <span className={`pill ${health.cls}`}>{health.label}</span>
        </div>
      </header>
      <Tabs active={tab} onChange={setTab} />
      <main className="app-content">
        {tab === 'overview' && status.update && status.update.version !== later && (
          <UpdateBanner update={status.update} onLater={() => setLater(status.update!.version)} />
        )}
        {tab === 'overview' && <Overview status={status} onView={onView} />}
        {tab === 'configuration' && <Configuration active={tab === 'configuration'} />}
        {tab === 'usage' && <Usage active={tab === 'usage'} />}
        {tab === 'settings' && <Settings status={status} onView={onView} />}
      </main>
      <footer className="app-footer">
        Version {status.agentVersion}
        {status.update && ` · ${status.update.version} ${status.update.state.startsWith('ready') ? 'ready to install' : 'available'}`}
      </footer>
    </div>
  )
}
