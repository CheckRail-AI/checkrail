'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { UserProfile } from '@/components/user-profile'
import { useSession } from '@/lib/session'

export default function ConsoleProfilePage() {
  const { me, loading } = useSession()
  const router = useRouter()

  useEffect(() => {
    if (!loading && me && me.productRoles.length === 0 && !me.isPlatformOperator) {
      router.replace('/me/profile')
    }
  }, [loading, me, router])

  if (loading || !me) return null
  if (me.productRoles.length === 0 && !me.isPlatformOperator) return null

  return <UserProfile />
}
