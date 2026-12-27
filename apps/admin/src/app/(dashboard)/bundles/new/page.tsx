'use client'

import { BundleComposer } from '@/components/bundles/composer'
import { useRbacGuard } from '@/lib/use-rbac-guard'

export default function NewBundlePage() {
  const { allowed } = useRbacGuard('editor')
  return allowed ? <BundleComposer draft={null} /> : null
}
