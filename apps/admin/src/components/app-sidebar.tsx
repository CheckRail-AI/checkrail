'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import {
  Activity,
  Bot,
  Building2,
  ChevronsUpDown,
  CircleArrowUp,
  CircleCheck,
  Cookie,
  House,
  Inbox,
  Laptop,
  Lock,
  LogOut,
  Monitor,
  Moon,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Settings,
  ShieldCheck,
  Sparkles,
  Store,
  Sun,
  User,
  UserRound,
  Users,
} from 'lucide-react'
import { apiFetch, prefetch } from '@/lib/api'
import { openConsentSettings, resetAnalytics, useAnalyticsEnabled } from '@/lib/analytics'
import { authClient } from '@/lib/auth-client'
import { PAGE_DATA } from '@/lib/page-data'
import type { ProductRole } from '@/lib/rbac'
import { useSession } from '@/lib/session'
import { Sidebar, useSidebar } from '@/components/ui/sidebar'
import { OrgSwitcher } from '@/components/org-switcher'
import { progress, type Onboarding } from '@/components/get-started'
import { CheckRailLogo } from '@/components/CheckRailLogo'
import { SocialMenuItems } from '@/components/social-links'
import { AboutDialog, AboutMenuItem } from '@/components/about'
import { UpdateDialog } from '@/components/update-dialog'
import { useUpdates } from '@/lib/updates'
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
import { useTheme } from '@/components/theme-provider'

type NavItem = {
  href: string
  label: string
  icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>
  role?: ProductRole
  /** Visible to any of these roles (admin always passes). */
  anyRole?: ProductRole[]
  match?: (pathname: string) => boolean
}

// The sidebar follows the diagram: AI tools, the checks, connectors; then CheckRail Agent; then Settings.
const identity: NavItem[] = [
  { href: '/', label: 'Home', icon: House, role: 'admin' },
  { href: '/marketplace', label: 'Marketplace', icon: Store, anyRole: ['editor', 'security'] },
  { href: '/connectors', label: 'Connectors', icon: Plug, anyRole: ['editor', 'security'] },
  { href: '/ai-tools', label: 'AI tools', icon: Bot, role: 'admin' },
  { href: '/policies', label: 'Policies', icon: ShieldCheck, role: 'security' },
  { href: '/activity', label: 'Activity', icon: Activity, role: 'admin' },
  { href: '/review', label: 'Review', icon: Inbox, role: 'security' },
  { href: '/people/members', label: 'People', icon: Users, role: 'admin', match: (p) => p.startsWith('/people') },
]

const checkrailAgent: NavItem[] = [
  { href: '/devices', label: 'Devices', icon: Monitor, role: 'admin' },
  { href: '/bundles', label: 'Bundles', icon: Package, role: 'editor', match: (p) => p.startsWith('/bundles') || p.startsWith('/assignments') },
  { href: '/skill-packs', label: 'Skill packs', icon: Sparkles, role: 'editor' },
]

function isActive(pathname: string, item: NavItem) {
  if (item.match) return item.match(pathname)
  if (item.href === '/') return pathname === '/'
  return pathname === item.href || pathname.startsWith(`${item.href}/`)
}

function roleLabel(roles: ProductRole[]) {
  if (roles.includes('admin')) return roles.includes('security') ? 'Security admin' : 'Admin'
  if (roles.includes('security')) return 'Security reviewer'
  if (roles.includes('editor')) return 'Editor'
  return 'Member'
}

function initials(name: string) {
  return name
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('')
}

const counter = 'ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full border px-1.5 font-mono text-[11px]'

/** Hidden while the desktop sidebar is collapsed to its icon rail. */
const fullOnly = 'group-data-[collapsible=icon]:hidden'

function NavLink({ item, pathname, badge }: { item: NavItem; pathname: string; badge?: React.ReactNode }) {
  const active = isActive(pathname, item)
  const Icon = item.icon
  const { setOpenMobile, state, isMobile } = useSidebar()
  // Collapsed, the label is hidden, so the link keeps its name (hovering the rail opens the sidebar).
  const collapsed = state === 'collapsed' && !isMobile
  // Only a pointer that rests on the link: sweeping past the others must not load every page.
  const pointed = useRef<ReturnType<typeof setTimeout>>(undefined)
  return (
    <Link
      href={item.href}
      aria-current={active ? 'page' : undefined}
      aria-label={collapsed ? item.label : undefined}
      onPointerEnter={() => {
        if (!active) pointed.current = setTimeout(() => prefetch(PAGE_DATA[item.href] ?? []), 75)
      }}
      onPointerLeave={() => clearTimeout(pointed.current)}
      onClick={() => {
        clearTimeout(pointed.current)
        setOpenMobile(false)
      }}
      className={
        'flex h-9 items-center gap-2.5 rounded-lg px-2.5 font-medium no-underline transition-colors group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0 ' +
        (active
          ? 'bg-allowed-soft text-foreground shadow-[inset_0_0_0_1px_var(--allowed-line)]'
          : 'text-muted-foreground hover:bg-secondary hover:text-foreground')
      }
    >
      <Icon className="size-[18px] shrink-0" aria-hidden />
      <span className={`flex-1 truncate ${fullOnly}`}>{item.label}</span>
      {badge ? <span className={fullOnly}>{badge}</span> : null}
    </Link>
  )
}

export function AppSidebar() {
  const pathname = usePathname()
  const router = useRouter()
  const { hasRole, me } = useSession()
  const { theme, setTheme } = useTheme()
  const isAdmin = hasRole('admin')
  const isSecurity = hasRole('security')

  // Get started sits on top while setup is unfinished, with its progress; done, or hidden by this admin = gone.
  // Counts are re-read on navigation, so a step ticked elsewhere shows on the next page.
  const guideHidden = me?.homeHidden?.includes('guide') ?? false
  const [setup, setSetup] = useState<{ done: number; total: number } | null>(null)
  const [openRequests, setOpenRequests] = useState(0)
  const [about, setAbout] = useState(false)
  const updates = useUpdates()
  const [updating, setUpdating] = useState(false)
  const [waitingReviews, setWaitingReviews] = useState(0)
  useEffect(() => {
    if (!isAdmin) return
    const loadOnboarding = () =>
      apiFetch<Onboarding>('/v1/me/onboarding')
        .then((data) => setSetup(progress(data)))
        .catch(() => undefined)
    if (!guideHidden) void loadOnboarding()
    apiFetch<{ openCount: number }>('/v1/agent-client-allowlist/requests')
      .then((r) => setOpenRequests(r.openCount))
      .catch(() => undefined)
    if (!guideHidden) window.addEventListener('checkrail:onboarding-changed', loadOnboarding)
    return () => window.removeEventListener('checkrail:onboarding-changed', loadOnboarding)
  }, [isAdmin, guideHidden, pathname])
  useEffect(() => {
    if (!isSecurity) return
    // ponytail: counts the whole pending list; a count endpoint is the upgrade if queues grow.
    apiFetch<{ reviewRequests: { status: string }[] }>('/v1/review-requests')
      .then((r) => setWaitingReviews(r.reviewRequests.filter((x) => x.status === 'pending').length))
      .catch(() => undefined)
  }, [isSecurity, pathname])

  const can = (item: NavItem) =>
    (!item.role || hasRole(item.role)) && (!item.anyRole || item.anyRole.some((r) => hasRole(r)))
  const licensed = me?.entitlements?.checkrailAgent ?? true
  const agentItems = checkrailAgent.filter(can)
  const name = me?.user.name || me?.user.email || ''

  const { state, toggleSidebar } = useSidebar()
  const collapsed = state === 'collapsed'
  const analyticsEnabled = useAnalyticsEnabled()
  const securityUpdate = updates?.releases.some((r) => r.security)
  const updateLabel = securityUpdate ? 'Security update' : 'Update available'

  async function signOut() {
    resetAnalytics()
    await authClient.signOut()
    router.replace('/login')
  }

  return (
    <Sidebar collapsible="icon" className="border-r border-border">
      <nav
        aria-label="Admin"
        className="flex h-full flex-col gap-[22px] overflow-x-hidden overflow-y-auto bg-card px-3 py-5 text-sm group-data-[collapsible=icon]:px-1.5"
      >
        <div className="flex items-center gap-2.5 px-2 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
          <CheckRailLogo variant="icon" size={30} className="shrink-0" />
          <span className={`flex min-w-0 flex-1 flex-col ${fullOnly}`}>
            <span className="font-semibold tracking-[0.06em] uppercase">
              Check<span className="text-[#0079A1] dark:text-[#00E5FF]">Rail</span>
            </span>
            {me ? <OrgSwitcher me={me} /> : null}
          </span>
          {/* Desktop only: phones open the sidebar as a sheet from the top bar. Collapsed, the rail
              opens on hover and this pins it open again. */}
          <button
            type="button"
            onClick={toggleSidebar}
            aria-label={collapsed ? 'Keep sidebar open' : 'Collapse sidebar'}
            aria-expanded={!collapsed}
            title={`${collapsed ? 'Keep sidebar open' : 'Collapse sidebar'} (Ctrl/⌘ B)`}
            className={`hidden size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground md:inline-flex ${fullOnly}`}
          >
            {collapsed ? <PanelLeftOpen className="size-[18px]" aria-hidden /> : <PanelLeftClose className="size-[18px]" aria-hidden />}
          </button>
        </div>

        <div className="flex flex-col gap-0.5">
          {isAdmin && !guideHidden && setup && setup.done < setup.total ? (
            <NavLink
              item={{ href: '/get-started', label: 'Get started', icon: CircleCheck }}
              pathname={pathname}
              badge={
                <span
                  className={`${counter} border-allowed-line bg-allowed-soft text-allowed`}
                  aria-label={`${setup.done} of ${setup.total} setup steps done`}
                >
                  {setup.done}/{setup.total}
                </span>
              }
            />
          ) : null}
          {identity.filter(can).map((item) => (
            <NavLink
              key={item.href}
              item={item}
              pathname={pathname}
              badge={
                item.href === '/ai-tools' && openRequests > 0 ? (
                  <span
                    className={`${counter} border-dashed border-input bg-secondary text-foreground`}
                    aria-label={`${openRequests} pending request${openRequests === 1 ? '' : 's'}`}
                  >
                    {openRequests}
                  </span>
                ) : item.href === '/review' && waitingReviews > 0 ? (
                  <span className={`${counter} border-allowed-line bg-allowed-soft text-allowed`} aria-label={`${waitingReviews} waiting`}>
                    {waitingReviews}
                  </span>
                ) : null
              }
            />
          ))}
        </div>

        {licensed && agentItems.length ? (
          <div className="flex flex-col gap-0.5">
            <span className={`px-2.5 pb-1.5 font-mono text-[11px] uppercase leading-4 tracking-[0.14em] text-muted-foreground ${fullOnly}`}>
              CheckRail Agent
            </span>
            {agentItems.map((item) => (
              <NavLink key={item.href} item={item} pathname={pathname} />
            ))}
          </div>
        ) : null}

        {me?.isPlatformOperator ? (
          <div className="flex flex-col gap-0.5">
            <span className={`px-2.5 pb-1.5 font-mono text-[11px] uppercase leading-4 tracking-[0.14em] text-muted-foreground ${fullOnly}`}>
              Operator
            </span>
            <NavLink
              item={{ href: '/operator/organizations', label: 'Organizations', icon: Building2, match: (p) => p.startsWith('/operator/organizations') }}
              pathname={pathname}
            />
            <NavLink item={{ href: '/operator/operators', label: 'Operators', icon: ShieldCheck }} pathname={pathname} />
          </div>
        ) : null}

        <div className="flex-1" />

        <div className="flex flex-col gap-0.5">
          {!licensed && isAdmin ? (
            <NavLink
              item={{ href: '/checkrail-agent', label: 'CheckRail Agent', icon: Lock }}
              pathname={pathname}
              badge={<span className="ml-auto rounded border border-input px-1.5 text-[11px] leading-4 text-muted-foreground">Upgrade</span>}
            />
          ) : null}
          {updates?.releases.length ? (
            <>
              <button
                type="button"
                aria-label={collapsed ? updateLabel : undefined}
                onClick={() => setUpdating(true)}
                className={`flex h-9 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 font-medium transition-colors hover:bg-secondary group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0 ${securityUpdate ? 'text-credential' : 'text-foreground'}`}
              >
                <CircleArrowUp className="size-[18px] shrink-0" aria-hidden />
                <span className={fullOnly}>{updateLabel}</span>
                <span className={`badge ml-auto ${securityUpdate ? 'b-key' : 'b-allow'} ${fullOnly}`}>v{updates.releases[0]!.version}</span>
              </button>
              <UpdateDialog updates={updates} open={updating} onOpenChange={setUpdating} />
            </>
          ) : null}
          {isAdmin ? (
            <NavLink
              item={{ href: '/settings/org', label: 'Settings', icon: Settings, match: (p) => p.startsWith('/settings') }}
              pathname={pathname}
            />
          ) : null}
        </div>

        {/* One account row: everything personal sits in its menu, so the footer stays quiet. */}
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={`Account: ${name}`}
            className="flex h-11 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 text-left hover:bg-secondary data-[popup-open]:bg-secondary group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
          >
            <span className="inline-flex size-[30px] shrink-0 items-center justify-center rounded-full border border-input bg-secondary text-xs font-semibold">
              {initials(name)}
            </span>
            <span className={`flex min-w-0 flex-1 flex-col leading-tight ${fullOnly}`}>
              <span className="truncate font-medium">{name}</span>
              <span className="truncate text-xs text-muted-foreground">{roleLabel(me?.productRoles ?? [])}</span>
            </span>
            <ChevronsUpDown className={`size-3.5 shrink-0 text-muted-foreground ${fullOnly}`} aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-60">
            <DropdownMenuGroup>
              <DropdownMenuLabel className="flex flex-col">
                <span className="truncate font-medium text-foreground">{me?.user.name || name}</span>
                {me?.user.name ? <span className="truncate font-normal">{me.user.email}</span> : null}
              </DropdownMenuLabel>
              <DropdownMenuItem onClick={() => router.push('/profile')}>
                <User aria-hidden />
                Profile
              </DropdownMenuItem>
              {/* Every Member's own page; for admins it is the member's view of the same org. */}
              <DropdownMenuItem onClick={() => router.push('/me/access')}>
                <UserRound aria-hidden />
                {isAdmin || isSecurity || hasRole('editor') ? 'View as a member' : 'My access'}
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
            <DropdownMenuItem onClick={() => void signOut()}>
              <LogOut aria-hidden />
              Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <AboutDialog open={about} onOpenChange={setAbout} />
      </nav>
    </Sidebar>
  )
}
