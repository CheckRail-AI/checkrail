'use client'

import { useState } from 'react'
import { ChevronsUpDown, Plus } from 'lucide-react'
import { authClient } from '@/lib/auth-client'
import type { MeResponse } from '@/lib/rbac'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

type Org = NonNullable<MeResponse['organizations']>[number]

/** Make `id` the session's active org, then load `to` (default: reload this page) so every page reads the new org. */
async function switchTo(id: string, to?: string): Promise<string | null> {
  const { error } = await authClient.organization.setActive({ organizationId: id })
  if (error) return error.message ?? 'Could not switch organization'
  if (to) window.location.assign(to)
  else window.location.reload()
  return null
}

/**
 * The org name, and a menu to switch orgs or create a new one when allowed. In the console
 * sidebar a switch goes home (the page may belong to the old org); on member pages
 * (`stayOnPage`) it reloads the same page, which every org has.
 */
export function OrgSwitcher({ me, className, stayOnPage }: { me: MeResponse; className?: string; stayOnPage?: boolean }) {
  const orgs = me.organizations ?? []
  const canCreate = Boolean(me.canCreateOrganization)
  const name = me.organization?.name ?? 'No organization'
  if (orgs.length < 2 && !canCreate) return <span className={cn('truncate text-xs text-muted-foreground', className)}>{name}</span>
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={cn('flex min-w-0 cursor-pointer items-center gap-1 text-xs text-muted-foreground hover:text-foreground', className)}
        aria-label={`Organization: ${name}. ${orgs.length >= 2 ? 'Switch or create organization' : 'Organization menu'}`}
      >
        <span className="truncate">{name}</span>
        <ChevronsUpDown className="size-3 shrink-0" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{orgs.length >= 2 ? 'Switch organization' : 'Organization'}</DropdownMenuLabel>
          {orgs.map((o) => (
            <DropdownMenuItem
              key={o.id}
              disabled={o.id === me.organization?.id}
              onClick={() => void switchTo(o.id, stayOnPage ? undefined : '/')}
            >
              <span className="truncate">{o.name}</span>
              {o.id === me.organization?.id ? <span className="ml-auto text-xs text-muted-foreground">current</span> : null}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        {canCreate ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => window.location.assign('/create-organization')}>
              <Plus className="size-3.5 shrink-0" aria-hidden />
              <span>Create new organization</span>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Shown instead of a page when the user belongs to several orgs and none is chosen yet. */
export function OrgPicker({ orgs }: { orgs: Org[] }) {
  const [error, setError] = useState<string | null>(null)
  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="w-full max-w-sm space-y-4">
        <div>
          <h1 className="text-lg font-semibold">Choose an organization</h1>
          <p className="text-sm text-muted-foreground">You belong to more than one. You can switch later from the sidebar.</p>
        </div>
        <ul className="space-y-2">
          {orgs.map((o) => (
            <li key={o.id}>
              <Button
                variant="outline"
                className="h-auto w-full justify-start py-3 text-left"
                onClick={() => void switchTo(o.id).then(setError)}
              >
                <span className="flex flex-col">
                  <span className="font-medium">{o.name}</span>
                  <span className="text-xs text-muted-foreground">{o.slug}</span>
                </span>
              </Button>
            </li>
          ))}
        </ul>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      </div>
    </div>
  )
}

/** Signed in but in no organization: create one (self-serve sign-up) or ask for an invite. */
export function NoOrganization({ canCreate, onSignOut }: { canCreate: boolean; onSignOut: () => void }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="w-full max-w-sm space-y-4">
        <h1 className="text-lg font-semibold">You&apos;re not in an organization yet</h1>
        <p className="text-sm text-muted-foreground">
          {canCreate
            ? 'Create one for your company, or ask your company’s CheckRail admin to invite you.'
            : 'Ask your company’s CheckRail admin to invite you.'}
        </p>
        <div className="flex flex-wrap gap-2">
          {canCreate ? <Button onClick={() => window.location.assign('/create-organization')}>Create an organization</Button> : null}
          <Button variant="outline" onClick={onSignOut}>
            Sign out
          </Button>
        </div>
      </div>
    </div>
  )
}
