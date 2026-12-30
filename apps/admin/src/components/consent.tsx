'use client'

import { useState } from 'react'
import { apiFetch, ApiError } from '@/lib/api'
import { authClient } from '@/lib/auth-client'
import type { MeResponse } from '@/lib/rbac'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { CheckRailLogo } from '@/components/CheckRailLogo'

function LegalLink({ page, children }: { page: 'terms' | 'privacy' | 'dpa'; children: string }) {
  return (
    <a href={`https://checkrail.ai/${page}`} target="_blank" rel="noopener noreferrer" className="text-foreground underline underline-offset-4">
      {children}
    </a>
  )
}

/** Information, not something to agree to. Shown wherever an account can start. */
export function PrivacyNote() {
  return (
    <p className="text-center text-xs text-muted-foreground">
      Our <LegalLink page="privacy">Privacy Policy</LegalLink> explains how we use your data.
    </p>
  )
}

/**
 * The wording people agree to. A change to the marketing text needs a new MARKETING_VERSION
 * (apps/api/src/lib/consent.ts), or the stored record no longer says what they saw.
 * The marketing box stays separate, optional and unticked: consent has to be a free, active choice.
 */
export function ConsentFields({
  forOrganization,
  askMarketing,
  marketing,
  onMarketing,
}: {
  /** The person binds an organization (creates or owns it), rather than joining one. */
  forOrganization: boolean
  askMarketing: boolean
  marketing: boolean
  onMarketing: (next: boolean) => void
}) {
  const row = 'flex cursor-pointer items-start gap-3 text-sm'
  const box = 'mt-0.5 size-4 shrink-0 accent-[var(--primary)]'
  return (
    <div className="space-y-3">
      <label className={row}>
        <input type="checkbox" name="terms" className={box} required />
        {forOrganization ? (
          <span>
            I act for a business or organization, am authorized to bind it, and accept the <LegalLink page="terms">Terms of Service</LegalLink> and{' '}
            <LegalLink page="dpa">Data Processing Agreement</LegalLink> on its behalf.
          </span>
        ) : (
          <span>
            I will follow the <LegalLink page="terms">Terms of Service</LegalLink> when I use CheckRail.
          </span>
        )}
      </label>
      {askMarketing ? (
        <label className={row}>
          <input type="checkbox" name="marketing" className={box} checked={marketing} onChange={(e) => onMarketing(e.target.checked)} />
          <MarketingText />
        </label>
      ) : null}
      <PrivacyNote />
    </div>
  )
}

export function MarketingText() {
  return (
    <span>
      Optional: email me news, tips and offers about CheckRail.
      <span className="mt-1 block text-xs text-muted-foreground">
        Sent by JAyokunle Enterprise UG (haftungsbeschränkt), the company behind CheckRail. Stop at any time in your profile or from any of these emails.
      </span>
    </span>
  )
}

/** What the person really ticked: the stored record is proof, so it never rests on `required` alone. The API refuses false. */
export const termsTicked = (form: HTMLFormElement) => new FormData(form).has('terms')

/** Before the console, once: everyone who did not accept while creating an organization (invited, SSO, joined by domain). */
export function TermsGate({ me, onDone }: { me: MeResponse; onDone: () => Promise<void> | void }) {
  const [marketing, setMarketing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ownedOrganizationId = me.member?.orgRole === 'owner' ? me.organization?.id : undefined

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    const terms = termsTicked(e.currentTarget as HTMLFormElement)
    setBusy(true)
    setError(null)
    try {
      await apiFetch('/v1/me/consent', { method: 'POST', body: JSON.stringify({ terms, organizationId: ownedOrganizationId, ...(marketing ? { marketing } : {}) }) })
      await onDone()
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setError('Your role or organization changed. Read the updated text and confirm again.')
        await onDone()
      } else {
        setError('Could not save your answer. Try again.')
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4 py-8">
      <Card className="w-full max-w-md">
        <CardHeader className="flex flex-col items-center pb-4">
          <CheckRailLogo variant="stacked" size={110} />
          <CardTitle className="mt-2 text-center font-heading text-2xl font-bold tracking-tight">Before you start</CardTitle>
          <CardDescription className="text-center">
            {me.organization ? `${me.organization.name} · ` : ''}
            {me.user.email}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={(e) => void onSubmit(e)} className="space-y-4">
            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
            <ConsentFields
              // Other wording, or another organization: the box starts unticked again.
              key={ownedOrganizationId ?? ''}
              forOrganization={ownedOrganizationId !== undefined}
              askMarketing={me.user.emailVerified === true && me.consent?.marketing === false}
              marketing={marketing}
              onMarketing={setMarketing}
            />
            <Button type="submit" className="w-full font-semibold" disabled={busy}>
              {busy ? 'Saving…' : 'Continue'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              disabled={busy}
              onClick={() => void authClient.signOut().then(() => window.location.assign('/login'))}
            >
              Sign out
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
