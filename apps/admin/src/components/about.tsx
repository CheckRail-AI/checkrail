'use client'

import { useEffect, useState } from 'react'
import { Info } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { apiFetch } from '@/lib/api'
import { useSession } from '@/lib/session'
import { useUpdates } from '@/lib/updates'
import { debugInfo, parseConsoleVersion, versionsDiffer, type InstallVersions, type ServiceVersion } from '@/lib/version'

/** The layout renders it per request, so it names the running container. */
const consoleVersion = () =>
  parseConsoleVersion(document.querySelector('meta[name="checkrail-version"]')?.getAttribute('content') ?? '')

const label = (v: ServiceVersion) => (v.version ? `v${v.version}` : 'Unknown version')

/** "About CheckRail" row for the account menus; the dialog sits outside the menu, which unmounts on close. */
export function AboutMenuItem({ onOpen }: { onOpen: () => void }) {
  return (
    <DropdownMenuItem onClick={onOpen}>
      <Info aria-hidden />
      About CheckRail
      <span className="mono ml-auto text-xs text-muted-foreground">{label(consoleVersion())}</span>
    </DropdownMenuItem>
  )
}

function Row({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-border py-2.5 last:border-b-0">
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="m-0 flex flex-wrap items-center gap-2.5">{children}</dd>
    </div>
  )
}

const Version = ({ of }: { of: ServiceVersion }) => (
  <>
    <span className="mono">{label(of)}</span>
    {of.commit ? <span className="mono text-xs text-muted-foreground">{of.commit}</span> : null}
  </>
)

export function AboutDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { me } = useSession()
  const updates = useUpdates()
  const [install, setInstall] = useState<InstallVersions | null>(null)
  const [failed, setFailed] = useState(false)
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle')

  useEffect(() => {
    if (!open) return
    setInstall(null)
    setFailed(false)
    setCopy('idle')
    let current = true
    apiFetch<InstallVersions>('/v1/version')
      .then((v) => current && setInstall(v))
      .catch(() => current && setFailed(true))
    return () => {
      current = false
    }
  }, [open])

  if (!open) return null
  const web = consoleVersion()
  const pending = <span className="text-muted-foreground">{failed ? 'Did not answer' : 'Loading…'}</span>

  async function copyInfo() {
    const text = debugInfo({ web, install, organization: me?.organization?.slug ?? null, userAgent: navigator.userAgent })
    try {
      await navigator.clipboard.writeText(text)
      setCopy('copied')
    } catch {
      setCopy('failed')
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="gap-5 p-6 sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-xl leading-7">About CheckRail</DialogTitle>
          <DialogDescription>Include this when you report a problem.</DialogDescription>
        </DialogHeader>
        {install?.deploymentMode === 'self_hosted' && versionsDiffer(web, install) ? (
          <p className="m-0 rounded-lg border border-credential-line bg-credential-soft px-3.5 py-3">
            These services run different versions. Update them all to the same release.
          </p>
        ) : null}
        <dl className="m-0">
          <Row name="Console">
            <Version of={web} />
          </Row>
          <Row name="API">{install ? <Version of={install.api} /> : pending}</Row>
          <Row name="Gateway">
            {!install ? (
              pending
            ) : install.gateway.status === 'ok' ? (
              <Version of={install.gateway} />
            ) : (
              <span className="text-muted-foreground">
                {install.gateway.status === 'not_configured' ? 'Not configured' : 'Did not answer'}
              </span>
            )}
          </Row>
          <Row name="Deployment">
            {install ? (install.deploymentMode === 'self_hosted' ? 'Self-hosted' : 'CheckRail Cloud') : pending}
          </Row>
          {updates ? (
            <Row name="Updates">
              {!updates.enabled
                ? 'Check is turned off'
                : !updates.checkedAt
                  ? 'GitHub did not answer'
                  : updates.releases[0]
                    ? `v${updates.releases[0].version} available`
                    : /^\d+\.\d+\.\d+$/.test(updates.current ?? '')
                      ? 'Up to date'
                      : 'Unknown'}
            </Row>
          ) : null}
        </dl>
        <p className="m-0 text-[13px] text-muted-foreground">
          Copies the versions above, your browser and your organization ID, which may contain your company’s name. No emails or
          keys.
        </p>
        <div className="flex flex-wrap items-center justify-end gap-2.5">
          <span role="status" className="text-[13px] text-muted-foreground">
            {copy === 'failed' ? 'Could not copy. Select the text above instead.' : ''}
          </span>
          <button type="button" className="btn btn-primary" disabled={!install && !failed} onClick={() => void copyInfo()}>
            {copy === 'copied' ? 'Copied' : 'Copy debug info'}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
