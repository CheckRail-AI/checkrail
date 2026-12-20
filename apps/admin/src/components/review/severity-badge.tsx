import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'

export type RiskSeverity = 'high' | 'medium' | 'low' | 'info'

const styles: Record<RiskSeverity, string> = {
  high: 'border-transparent bg-destructive/10 text-destructive',
  medium: 'border-transparent bg-warning/15 text-amber-800 dark:text-amber-300',
  low: 'border-transparent bg-primary/10 text-primary',
  info: 'border-transparent bg-muted text-muted-foreground',
}

/** Deterministic severity from the risk report — never model output. */
export function SeverityBadge({
  severity,
  className,
}: {
  severity: RiskSeverity | null | undefined
  className?: string
}) {
  if (!severity) {
    return (
      <Badge variant="outline" className={cn(styles.info, className)}>
        not assessed
      </Badge>
    )
  }
  return (
    <Badge variant="outline" className={cn(styles[severity], className)}>
      {severity}
    </Badge>
  )
}
