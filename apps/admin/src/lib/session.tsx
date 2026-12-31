'use client'

import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import { apiFetch, prefetch } from './api'
import { identifyUser } from './analytics'
import { PAGE_DATA } from './page-data'
import type { MeResponse, ProductRole } from './rbac'
import { hasRole } from './rbac'

interface SessionContextValue {
  me: MeResponse | null
  loading: boolean
  refresh: () => Promise<void>
  hasRole: (role: ProductRole) => boolean
}

const SessionContext = createContext<SessionContextValue | null>(null)

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const [me, setMe] = useState<MeResponse | null>(null)
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async () => {
    try {
      const data = await apiFetch<MeResponse>('/v1/me')
      setMe(data)
      identifyUser(data.user.id, data.organization?.id, data.billing?.planTier)
    } catch {
      setMe(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    // Ask for the page's data next to /v1/me, not after it. The API checks the role either way.
    if (!window.location.search) prefetch(PAGE_DATA[window.location.pathname] ?? [])
  }, [refresh])

  const checkRole = useCallback(
    (role: ProductRole) => (me ? hasRole(me.productRoles, role) : false),
    [me],
  )

  return (
    <SessionContext.Provider value={{ me, loading, refresh, hasRole: checkRole }}>
      {children}
    </SessionContext.Provider>
  )
}

export function useSession() {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession must be used within SessionProvider')
  return ctx
}
