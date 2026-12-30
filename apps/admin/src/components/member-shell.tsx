'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { Cookie, Laptop, LogOut, Moon, Sun, User } from 'lucide-react'
import { TermsGate } from '@/components/consent'
import { NoOrganization, OrgPicker, OrgSwitcher } from '@/components/org-switcher'
import { CheckRailLogo } from '@/components/CheckRailLogo'
import { SocialMenuItems } from '@/components/social-links'
import { AboutDialog, AboutMenuItem } from '@/components/about'
import { useTheme } from '@/components/theme-provider'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { authClient } from '@/lib/auth-client'
import { openConsentSettings, resetAnalytics, useAnalyticsEnabled } from '@/lib/analytics'
import { useSession } from '@/lib/session'

const MEMBER_NAV = [
  { href: '/me/access', label: 'My access' },
  { href: '/me/activity', label: 'My activity' },
  { href: '/me/api-keys', label: 'API keys' },
  { href: '/me/profile', label: 'Profile' },
] as const

/** The member pages' top bar: org, member navigation, back to the console for those who have one, and account menu. */
export function MemberShell({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const pathname = usePathname()
  const { me, loading, refresh } = useSession()
  const { theme, setTheme } = useTheme()
  const analyticsEnabled = useAnalyticsEnabled()
  const [about, setAbout] = useState(false)

  useEffect(() => {
    if (loading || me) return
    const next = `${window.location.pathname}${window.location.search}`
    router.replace(`/login?next=${encodeURIComponent(next)}`)
  }, [loading, me, router])

  if (loading) return <div className="flex min-h-screen items-center justify-center text-muted-foreground">Loading…</div>
  if (!me) return null
  if (!me.organization) {
    if ((me.organizations?.length ?? 0) > 1) return <OrgPicker orgs={me.organizations!} />
    return <NoOrganization canCreate={me.canCreateOrganization === true} onSignOut={() => void authClient.signOut().then(() => router.replace('/login'))} />
  }
  if (me.consent?.termsRequired) return <TermsGate me={me} onDone={refresh} />
  const name = me.user.name || me.user.email
  const initials = name
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('')
  const hasConsole = me.productRoles.length > 0

  return (
    <div className="ds-page min-h-screen bg-background">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-6 py-3">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-2.5">
            <CheckRailLogo variant="icon" size={28} className="shrink-0" />
            {/* Members without a console role have no sidebar: switching orgs happens here. */}
            <OrgSwitcher me={me} stayOnPage className="text-base font-semibold text-foreground" />
          </div>
          <nav aria-label="Member" className="flex items-center gap-1">
            {MEMBER_NAV.map((item) => {
              const active = pathname === item.href || pathname.startsWith(`${item.href}/`)
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={active ? 'page' : undefined}
                  className={
                    'rounded-md px-2.5 py-1.5 text-[13px] font-medium no-underline transition-colors ' +
                    (active
                      ? 'bg-allowed-soft text-foreground shadow-[inset_0_0_0_1px_var(--allowed-line)]'
                      : 'text-muted-foreground hover:bg-secondary hover:text-foreground')
                  }
                >
                  {item.label}
                </Link>
              )
            })}
          </nav>
        </div>
        <div className="flex items-center gap-3.5">
          {hasConsole ? (
            <Link href="/" className="text-[13px]">
              Back to the console
            </Link>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={`Account: ${name}`}
              title={name}
              className="inline-flex size-8 cursor-pointer items-center justify-center rounded-full border border-allowed-line bg-allowed-soft text-xs font-semibold text-foreground hover:brightness-110"
            >
              {initials}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuGroup>
                <DropdownMenuLabel className="flex flex-col">
                  <span className="truncate font-medium text-foreground">{me.user.name || name}</span>
                  {me.user.name ? <span className="truncate font-normal">{me.user.email}</span> : null}
                </DropdownMenuLabel>
                <DropdownMenuItem onClick={() => router.push('/me/profile')}>
                  <User aria-hidden />
                  Profile
                </DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuLabel>Theme</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={theme} onValueChange={(v) => setTheme(v as typeof theme)}>
                  {(
                    [
                      ['light', Sun, 'Light'],
                      ['dark', Moon, 'Dark'],
                      ['system', Laptop, 'System'],
                    ] as const
                  ).map(([value, Icon, label]) => (
                    <DropdownMenuRadioItem key={value} value={value}>
                      <Icon aria-hidden />
                      {label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <SocialMenuItems />
              <DropdownMenuSeparator />
              <AboutMenuItem onOpen={() => setAbout(true)} />
              {analyticsEnabled ? (
                <DropdownMenuItem onClick={() => openConsentSettings()}>
                  <Cookie aria-hidden />
                  Cookie settings
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                onClick={() => {
                  resetAnalytics()
                  void authClient.signOut().then(() => router.replace('/login'))
                }}
              >
                <LogOut aria-hidden />
                Sign out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <AboutDialog open={about} onOpenChange={setAbout} />
        </div>
      </header>
      <main className="mx-auto flex max-w-[1040px] flex-col gap-8 px-6 pt-10 pb-[72px]">{children}</main>
    </div>
  )
}
