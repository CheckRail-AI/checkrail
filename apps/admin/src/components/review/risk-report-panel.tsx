import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { SeverityBadge, type RiskSeverity } from './severity-badge'

export interface RiskFinding {
  severity: RiskSeverity
  code: string
  title: string
  path: string
  detail?: string
}

export interface RiskReport {
  artifactType: 'bundle' | 'skill_pack'
  contentHash: string
  previous: { version: number; contentHash: string } | null
  severity: RiskSeverity
  counts: Record<RiskSeverity, number>
  findings: RiskFinding[]
  stats: Record<string, number>
}

const ORDER: RiskSeverity[] = ['high', 'medium', 'low', 'info']

const STAT_LABELS: Record<string, string> = {
  mcpServers: 'MCP servers',
  skillPackRefs: 'SkillPack refs',
  assignments: 'Assignments',
  members: 'Members reached',
  devices: 'Devices reached',
  files: 'Files',
  bytes: 'Bytes',
  bytesDelta: 'Byte delta',
  filesAdded: 'Added',
  filesChanged: 'Changed',
  filesRemoved: 'Removed',
  executables: 'Executables',
}

export function RiskReportPanel({
  report,
  frozen,
  error,
}: {
  report: RiskReport | null
  frozen: boolean
  error: string | null
}) {
  return (
    <Card id="risk-report" className="scroll-mt-6">
      <CardHeader className="flex flex-row items-center justify-between gap-4 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-base">Risk report</CardTitle>
          <p className="text-xs text-muted-foreground">
            Deterministic — computed from the artifact, no AI.{' '}
            {report?.previous ? `Compared with published v${report.previous.version}.` : null}
            {frozen ? ' Snapshot as of the review decision.' : null}
          </p>
        </div>
        {report ? <SeverityBadge severity={report.severity} /> : null}
      </CardHeader>
      <CardContent className="space-y-5">
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        {!report && !error ? <p className="text-sm text-muted-foreground">Computing…</p> : null}
        {report ? (
          <>
            <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
              {Object.entries(report.stats).map(([key, value]) => (
                <div key={key}>
                  <dt className="text-xs text-muted-foreground">{STAT_LABELS[key] ?? key}</dt>
                  <dd className="font-medium tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            {ORDER.filter((s) => report.counts[s] > 0).map((severity) => (
              <section key={severity} className="space-y-2">
                <h3 className="flex items-center gap-2 text-sm font-medium">
                  <SeverityBadge severity={severity} />
                  <span className="text-muted-foreground">{report.counts[severity]}</span>
                </h3>
                <ul className="divide-y rounded-md border">
                  {report.findings
                    .filter((f) => f.severity === severity)
                    .map((f, i) => (
                      <li key={`${f.code}-${f.path}-${i}`} className="space-y-0.5 px-3 py-2 text-sm">
                        <div className="font-medium">{f.title}</div>
                        <div className="font-mono text-xs text-muted-foreground">{f.path}</div>
                        {f.detail ? (
                          <div className="break-words font-mono text-xs">{f.detail}</div>
                        ) : null}
                      </li>
                    ))}
                </ul>
              </section>
            ))}
          </>
        ) : null}
      </CardContent>
    </Card>
  )
}
