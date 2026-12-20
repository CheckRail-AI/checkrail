import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'

/** Advisory TypeSafe signals for a SkillPack review (apps/api/src/review/ai-risk.ts). */
export interface AiRisk {
  severity: 'high' | 'medium' | null
  score: number
  signals: Record<string, number>
  /** File whose text produced each signal's maximum. */
  evidence?: Record<string, string>
  coverage?: {
    filesChecked: number
    skipped: { path: string; reason: 'binary' | 'secret' | 'over_budget' }[]
    truncated: string[]
  }
  model: string
}

const SKIP_REASON: Record<string, string> = {
  binary: 'binary',
  secret: 'contains secret material',
  over_budget: 'over the size budget',
}

/** Mirrors AI_RISK_SIGNALS titles in apps/api/src/review/ai-risk.ts. */
const LABELS: Record<string, string> = {
  hidden_instructions: 'Hidden or overriding instructions',
  exfiltration: 'Sends local data off the machine',
  credential_access: 'Reads secrets',
  destructive_actions: 'Destructive or system-level actions',
  scope_mismatch: 'Does more than its stated purpose',
}

/** Shown beside the deterministic chip, only when a signal crossed a threshold. */
export function AiRiskBadge({ risk }: { risk: AiRisk | null | undefined }) {
  if (!risk?.severity) return null
  return (
    <Badge
      variant="outline"
      className={cn(
        'border-dashed',
        risk.severity === 'high' ? 'text-destructive' : 'text-amber-800 dark:text-amber-300',
      )}
      title="Advisory AI signal (TypeSafe). The risk report chip is authoritative."
    >
      AI: {risk.severity}
    </Badge>
  )
}

export function AiRiskPanel({ risk }: { risk: AiRisk }) {
  const coverage = risk.coverage
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-4 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-base">AI risk signals</CardTitle>
          <p className="text-xs text-muted-foreground">
            Advisory ({risk.model}). Probability each concern holds anywhere in the pack
            {coverage
              ? `, from all ${coverage.filesChecked} text file${coverage.filesChecked === 1 ? '' : 's'} checked`
              : ''}
            . It can raise this review in the queue but never changes the risk report or the decision.
          </p>
        </div>
        <AiRiskBadge risk={risk} />
      </CardHeader>
      <CardContent className="space-y-4">
        <ul className="space-y-1 text-sm">
          {Object.entries(risk.signals)
            .sort(([, a], [, b]) => b - a)
            .map(([code, p]) => (
              <li
                key={code}
                className={cn('flex justify-between gap-4', p >= 0.5 ? 'font-medium' : 'text-muted-foreground')}
              >
                <span>
                  {LABELS[code] ?? code}
                  {p >= 0.5 && risk.evidence?.[code] ? (
                    <span className="ml-2 font-mono text-xs">{risk.evidence[code]}</span>
                  ) : null}
                </span>
                <span className="tabular-nums">{Math.round(p * 100)}%</span>
              </li>
            ))}
        </ul>
        {coverage && (coverage.skipped.length > 0 || coverage.truncated.length > 0) ? (
          <div className="rounded border border-dashed p-3 text-sm">
            <p className="font-medium">Not checked by AI — review these yourself</p>
            <ul className="mt-1 space-y-0.5 font-mono text-xs">
              {coverage.skipped.map((f) => (
                <li key={f.path}>
                  {f.path} <span className="font-sans text-muted-foreground">({SKIP_REASON[f.reason] ?? f.reason})</span>
                </li>
              ))}
              {coverage.truncated.map((path) => (
                <li key={path}>
                  {path} <span className="font-sans text-muted-foreground">(only the first 256 KB was read)</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}
