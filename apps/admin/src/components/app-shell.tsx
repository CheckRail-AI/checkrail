'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useSession } from '@/lib/session'
import { AppSidebar } from '@/components/app-sidebar'
import { TermsGate } from '@/components/consent'
import { NoOrganization, OrgPicker } from '@/components/org-switcher'
import { authClient } from '@/lib/auth-client'
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from '@/components/ui/sidebar'
import { TooltipProvider } from '@/components/ui/tooltip'

export function AppShell({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const { me, loading, refresh } = useSession()

  useEffect(() => {
    if (loading || me) return
    // Preserve deep links (e.g. /review/:id?from=mcp) through login. Auth is the session, never the URL.
    const next = `${window.location.pathname}${window.location.search}`
    router.replace(next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`)
  }, [loading, me, router])

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center text-muted-foreground">
        Loading…
      </div>
    )
  }

  if (!me) {
    return null
  }

  // No org chosen (platform operators go to /operator instead): pick one of several, or none yet.
  if (!me.organization && !me.isPlatformOperator) {
    if ((me.organizations?.length ?? 0) > 1) return <OrgPicker orgs={me.organizations!} />
    return (
      <NoOrganization
        canCreate={me.canCreateOrganization === true}
        onSignOut={() => void authClient.signOut().then(() => router.replace('/login'))}
      />
    )
  }

  if (me.consent?.termsRequired) return <TermsGate me={me} onDone={refresh} />

  return (
    <TooltipProvider>
      {/* The provider saves collapsed/expanded in the sidebar_state cookie; start where the user left it. */}
      <SidebarProvider
        defaultOpen={typeof document === 'undefined' || !document.cookie.split('; ').includes('sidebar_state=false')}
        style={{ '--sidebar-width': '248px' } as React.CSSProperties}
      >
        <AppSidebar />
        <SidebarInset className="min-w-0">
          {/* Phones only: the sidebar becomes a sheet behind this button. */}
          <header className="flex h-14 shrink-0 items-center gap-2 border-b bg-background px-4 md:hidden">
            <SidebarTrigger className="-ml-1" aria-label="Open navigation" />
            <p className="truncate text-sm font-medium">{me.organization?.name ?? 'No organization'}</p>
          </header>
          <main className="ds-page flex flex-1 flex-col gap-6 px-4 pt-6 pb-16 md:px-10 md:pt-8">{children}</main>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  )
}
