'use client'

import { CopyField } from '@/components/connectors/sign-in-setup'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { Updates } from '@/lib/updates'

const REPO = 'https://github.com/CheckRail-AI/checkrail'

const day = (iso: string) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })

/** What is new and how to install it. CheckRail never updates itself: the admin runs the two commands. */
export function UpdateDialog({ updates, open, onOpenChange }: { updates: Updates; open: boolean; onOpenChange: (open: boolean) => void }) {
  const latest = updates.releases[0]
  if (!latest) return null
  const count = updates.releases.length
  const fixes = updates.releases.filter((r) => r.security).length
  const breaking = updates.releases.filter((r) => r.breaking)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] gap-5 overflow-y-auto p-6 sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="pr-6 text-xl leading-7">
            {fixes ? `Security update: v${latest.version}` : `CheckRail v${latest.version} is available`}
          </DialogTitle>
          <DialogDescription>
            You run v{updates.current}.
            {count > 1 || fixes ? ` ${count} release${count === 1 ? '' : 's'} since${fixes ? `, ${fixes} with a security fix` : ''}.` : ''}
          </DialogDescription>
        </DialogHeader>
        {breaking.length ? (
          <div className="flex flex-col gap-0.5 rounded-lg border border-credential-line bg-credential-soft px-3.5 py-3">
            <b className="text-credential">Do this before you update</b>
            <span>
              {breaking.map((r) => `v${r.version}`).join(', ')} {breaking.length === 1 ? 'needs' : 'need'} a change to your setup. The release
              notes say what to do under “Breaking changes”.
            </span>
          </div>
        ) : null}
        <ul className="m-0 max-h-56 list-none overflow-y-auto border-y border-border p-0">
          {updates.releases.map((r) => (
            <li key={r.version} className="flex flex-wrap items-center gap-2.5 border-b border-border py-2.5 last:border-b-0">
              <span className="mono font-medium">v{r.version}</span>
              {r.security ? <span className="badge b-key">Security fix</span> : null}
              {r.breaking ? <span className="badge b-key">Needs a change first</span> : null}
              <span className="ml-auto text-muted-foreground">{day(r.publishedAt)}</span>
              <a href={r.url} target="_blank" rel="noreferrer" className="text-allowed" aria-label={`Release notes for v${r.version}`}>
                Release notes
              </a>
            </li>
          ))}
        </ul>
        <div className="flex flex-col gap-3">
          <h3 className="m-0 text-sm font-semibold">Update with Docker Compose</h3>
          <ol className="m-0 flex list-decimal flex-col gap-3.5 pl-5">
            <li>Back up Postgres and blob storage.</li>
            <li>
              <CopyField id="update-version" label="Set the version in deploy/self-hosted/.env" value={`CHECKRAIL_VERSION=v${latest.version}`} />
            </li>
            <li>
              <CopyField
                id="update-command"
                label="Pull the images and restart. Database changes run on start."
                value="docker compose pull && docker compose up -d"
              />
            </li>
          </ol>
        </div>
        <p className="m-0 text-[13px] text-muted-foreground">
          Want an email for new releases? On{' '}
          <a href={REPO} target="_blank" rel="noreferrer" className="underline">
            GitHub
          </a>
          , choose Watch, Custom, Releases.
        </p>
        <div className="flex justify-end">
          <a className="btn btn-primary" href={`${REPO}/blob/main/docs/self-hosting.md#upgrades`} target="_blank" rel="noreferrer">
            Open upgrade guide
          </a>
        </div>
      </DialogContent>
    </Dialog>
  )
}
