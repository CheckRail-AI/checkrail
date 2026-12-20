'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useSession } from '@/lib/session'
import type { ProductRole } from '@/lib/rbac'

/** Redirect only after session has loaded — avoids false redirects during /v1/me fetch. */
export function useRbacGuard(required: ProductRole, redirectTo = '/') {
  const { hasRole, loading } = useSession()
  const router = useRouter()

  useEffect(() => {
    if (loading) return
    if (!hasRole(required)) router.replace(redirectTo)
  }, [hasRole, loading, required, redirectTo, router])

  return { loading, allowed: !loading && hasRole(required) }
}
