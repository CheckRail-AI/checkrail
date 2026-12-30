export interface ServiceVersion {
  version: string | null
  commit: string | null
}

/** GET /v1/version */
export interface InstallVersions {
  api: ServiceVersion
  gateway: ({ status: 'ok' } & ServiceVersion) | { status: 'not_configured' | 'unreachable' }
  deploymentMode: 'cloud' | 'self_hosted'
}

/** The checkrail-version meta tag: "0.2.0 76bd434", the commit only where the image knows it. */
export function parseConsoleVersion(content: string): ServiceVersion {
  const [version, commit] = content.trim().split(/\s+/)
  return { version: version || null, commit: commit || null }
}

/** Releases only: cloud deploys services one after another, so their commits differ for minutes at a time. */
export function versionsDiffer(web: ServiceVersion, install: InstallVersions): boolean {
  const all = [web, install.api, ...(install.gateway.status === 'ok' ? [install.gateway] : [])]
  return new Set(all.map((v) => v.version)).size > 1
}

const line = (v: ServiceVersion) => `${v.version ?? 'unknown'}${v.commit ? ` (${v.commit})` : ''}`

/** Plain text for a bug report. No person's name, email or key; the organization ID often contains the company's name. */
export function debugInfo(input: {
  web: ServiceVersion
  install: InstallVersions | null
  organization: string | null
  userAgent: string
}): string {
  const { web, install, organization, userAgent } = input
  return [
    `CheckRail console: ${line(web)}`,
    `API: ${install ? line(install.api) : 'did not answer'}`,
    `Gateway: ${install ? (install.gateway.status === 'ok' ? line(install.gateway) : install.gateway.status) : 'unknown'}`,
    `Deployment: ${install?.deploymentMode ?? 'unknown'}`,
    `Organization ID: ${organization ?? 'none'}`,
    `Browser: ${userAgent}`,
  ].join('\n')
}
