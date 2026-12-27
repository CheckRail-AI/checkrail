'use client'

import { useEffect, useState } from 'react'
import { AudiencePicker, isNobody, reach, whoShort, whoText, type Audience } from '@/components/audience-picker'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { apiFetch } from '@/lib/api'
import { formatApiError } from '@/lib/api-errors'
import { goLive, type AudienceOptions, type Rollout } from './bundle'

/**
 * Publish and assign, as one decision: which version, for whom. The same dialog puts a first version
 * live, replaces the current one, goes back to an older one, and changes who has it.
 */
export function GoLiveDialog({
  bundleName,
  version,
  rollout,
  liveVersion,
  onClose,
  onDone,
}: {
  bundleName: string
  version: { id: string; version: number }
  rollout: Rollout
  liveVersion: number | null
  onClose: () => void
  onDone: (message: string) => void
}) {
  const [options, setOptions] = useState<AudienceOptions | null>(null)
  const [audience, setAudience] = useState<Audience>(rollout.audience)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    apiFetch<AudienceOptions>('/v1/bundles/audience-options')
      .then(setOptions)
      .catch((e) => setError(formatApiError(e)))
  }, [])

  const teams = options?.teams ?? rollout.teams
  const who = whoText(audience, teams)
  const sameVersion = liveVersion === version.version
  // Whoever has it now and is no longer ticked: say so before it happens.
  const losing =
    !rollout.live || audience.allMembers ? [] : rollout.audience.allMembers ? ['everyone else'] : rollout.teams.filter((t) => !audience.teamIds.includes(t.id)).map((t) => t.name)

  async function submit() {
    setBusy(true)
    setError(null)
    try {
      await goLive(version.id, audience)
      onDone(`${bundleName} v${version.version} is live for ${who}. Laptops pick it up at their next sync.`)
    } catch (e) {
      setError(formatApiError(e))
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto p-6 sm:max-w-lg" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle className="text-lg">{sameVersion ? `Who gets ${bundleName}?` : `Put ${bundleName} v${version.version} live`}</DialogTitle>
          <DialogDescription>
            {sameVersion
              ? 'Changes apply at each laptop’s next sync.'
              : liveVersion
                ? `It replaces v${liveVersion} for everyone ticked below.`
                : 'Everyone ticked below gets it at their next sync. There is nothing left to assign.'}
          </DialogDescription>
        </DialogHeader>
        {options ? <AudiencePicker value={audience} onChange={setAudience} teams={options.teams} members={options.members} legend="People" disabled={busy} /> : null}
        {losing.length ? (
          <p className="m-0 rounded-[10px] border border-credential-line bg-credential-soft px-4 py-3">
            <b>{losing.join(', ')}</b> will lose this bundle.
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="m-0 text-denied">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
          <span className="mr-auto text-[13px] text-muted-foreground">{!options ? '' : isNobody(audience) ? 'Choose who gets it' : reach(audience, teams, options.members).text}</span>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={busy || !options || isNobody(audience)} onClick={() => void submit()}>
            {busy ? 'Working…' : sameVersion ? 'Save' : `Go live for ${whoShort(audience, teams)}`}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
