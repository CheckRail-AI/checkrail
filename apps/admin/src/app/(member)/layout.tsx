'use client'

import { SessionProvider } from '@/lib/session'
import { MemberShell } from '@/components/member-shell'

/** Member pages: no console, just the org and the person. */
export default function MemberLayout({ children }: { children: React.ReactNode }) {
  return (
    <SessionProvider>
      <MemberShell>{children}</MemberShell>
    </SessionProvider>
  )
}
