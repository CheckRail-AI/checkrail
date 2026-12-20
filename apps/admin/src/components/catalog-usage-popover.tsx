'use client'

import Link from 'next/link'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { CatalogUsageItem } from '@/lib/catalog-types'

export function CatalogUsagePopover({
  count,
  countLabel,
  title,
  items,
  footerHref = '/assignments',
  footerLabel = 'Manage all assignments →',
}: {
  count: number
  countLabel: string
  title: string
  items: CatalogUsageItem[]
  footerHref?: string
  footerLabel?: string
}) {
  if (count === 0) {
    return <span className="text-zinc-400">—</span>
  }

  const label = countLabel || (count === 1 ? '1 item' : `${count} items`)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="cursor-pointer font-medium text-primary underline underline-offset-2 hover:text-primary/80"
      >
        {label}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{title}</DropdownMenuLabel>
          {items.map((item) => (
            <DropdownMenuItem key={`${item.href}-${item.label}`} render={<Link href={item.href} />}>
              {item.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        {footerHref ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem render={<Link href={footerHref} className="text-muted-foreground" />}>
              {footerLabel}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
