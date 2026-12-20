import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { AppView } from './types'
import { Login } from './screens/Login'
import { Consent } from './screens/Consent'
import { SecretsPrompt } from './screens/SecretsPrompt'
import { AppShell } from './components/AppShell'

export function App() {
  const [view, setView] = useState<AppView | null>(null)

  useEffect(() => {
    invoke<AppView>('get_view').then(setView)
    const unlisten = listen<AppView>('view-changed', (e) => setView(e.payload))
    return () => {
      unlisten.then((fn) => fn())
    }
  }, [])

  if (!view) return <div className="shell center">Loading…</div>

  switch (view.screen) {
    case 'login':
      return <Login onView={setView} />
    case 'consent':
      return <Consent org={view.org} onView={setView} />
    case 'secrets':
      return <SecretsPrompt keys={view.keys} onView={setView} />
    case 'status':
      return <AppShell status={view.status} onView={setView} />
  }
}
