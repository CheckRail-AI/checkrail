'use client'

import { GetStarted } from '@/components/get-started'
import { useRbacGuard } from '@/lib/use-rbac-guard'

export default function GetStartedPage() {
  const { allowed } = useRbacGuard('admin')
  if (!allowed) return null
  return <GetStarted />
}
