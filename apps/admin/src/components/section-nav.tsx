'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'

type NavLink = { href: string; label: string }

// Settings keeps org-level setup split into clear, single-purpose tabs.
const settingsLinks: NavLink[] = [
  { href: '/settings/org', label: 'General' },
  { href: '/settings/domains', label: 'Domains' },
  { href: '/settings/sso', label: 'SSO' },
  { href: '/settings/agent', label: 'CheckRail Agent' },
  { href: '/settings/privacy', label: 'Data & Privacy' },
  { href: '/settings/ai', label: 'AI Assist' },
  { href: '/settings/billing', label: 'Billing' },
]

const peopleLinks: NavLink[] = [
  { href: '/people/members', label: 'Members' },
  { href: '/people/teams', label: 'Teams' },
  { href: '/people/invitations', label: 'Invitations' },
]

function SectionNav({ label, links }: { label: string; links: NavLink[] }) {
  const pathname = usePathname()
  return (
    <nav aria-label={label} className="tabs">
      {links.map((link) => {
        // Index tabs match exactly; others also own their sub-pages (/people/teams/:id).
        const active =
          pathname === link.href || (link.href.split('/').length > 2 && pathname.startsWith(`${link.href}/`))
        return (
          <Link key={link.href} href={link.href} aria-current={active ? 'page' : undefined} className={active ? 'tab tab-on' : 'tab'}>
            {link.label}
          </Link>
        )
      })}
    </nav>
  )
}

export const SettingsNav = () => <SectionNav label="Settings" links={settingsLinks} />
export const PeopleNav = () => <SectionNav label="People" links={peopleLinks} />

/** Settings header and tabs: consistent across every org-settings tab. */
export function SettingsHeader({ description, action }: { description: string; action?: React.ReactNode }) {
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex max-w-[680px] flex-col gap-1">
          <h1 className="m-0 text-[28px] leading-9 font-semibold">Settings</h1>
          <p className="m-0 text-muted-foreground">{description}</p>
        </div>
        {action}
      </div>
      <SettingsNav />
    </>
  )
}

/** People's header and tabs: one page in three tabs, as the design draws it. */
export function PeopleHeader({ members }: { members?: number }) {
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex max-w-[680px] flex-col gap-1">
          <h1 className="m-0 text-[28px] leading-9 font-semibold">People</h1>
          <p className="m-0 text-muted-foreground">
            {members !== undefined ? `${members} member${members === 1 ? '' : 's'} sign in with your company account. ` : ''}
            Deactivating a member ends every AI-tool connection and linked account they have.
          </p>
        </div>
        <Link className="btn btn-primary" href="/people/invitations">
          Invite people
        </Link>
      </div>
      <PeopleNav />
    </>
  )
}
