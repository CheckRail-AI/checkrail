import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'

const statusStyles: Record<string, string> = {
  draft: 'border-transparent bg-muted text-muted-foreground',
  // Dashed neutral = "not yet"; amber is reserved for credentials.
  pending_security: 'border-dashed border-input bg-secondary text-foreground',
  pending: 'border-dashed border-input bg-secondary text-foreground',
  approved: 'border-transparent bg-primary/10 text-primary',
  rejected: 'border-denied-line bg-denied-soft text-denied',
  published: 'border-allowed-line bg-allowed-soft text-allowed',
  editor: 'border-transparent bg-primary/10 text-primary',
  security: 'border-transparent bg-primary/10 text-primary',
  admin: 'border-transparent bg-primary/15 text-primary',
  active: 'border-allowed-line bg-allowed-soft text-allowed',
  inactive: 'border-transparent bg-muted text-muted-foreground',
  archived: 'border-transparent bg-muted text-muted-foreground',
}

export function StatusBadge({
  status,
  className,
  label,
}: {
  status: string
  className?: string
  label?: string
}) {
  return (
    <Badge
      variant="outline"
      className={cn(statusStyles[status] ?? 'border-transparent bg-muted text-muted-foreground', className)}
    >
      {label ?? status.replace(/_/g, ' ')}
    </Badge>
  )
}
