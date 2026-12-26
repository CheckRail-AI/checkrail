'use client'

import { useEffect, useRef, useState } from 'react'
import { MailCheck } from 'lucide-react'
import { authClient } from '@/lib/auth-client'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'

const RESEND_WAIT_SECONDS = 30

/**
 * The step after an emailed sign-in link is asked for. It replaces the form, so it is plain that
 * the next step is in the inbox. The API hosts the same screen for device enrollment and MCP OAuth
 * (`signInForm` in apps/api/src/lib/sign-in-form.ts): keep the wording in step.
 */
export function CheckEmail({
  email,
  help,
  error,
  onResend,
  onChangeEmail,
  onSignedIn,
}: {
  email: string
  /** What else to try when no email comes, after the spam folder. */
  help: React.ReactNode
  error: string | null
  onResend: () => Promise<void>
  /** Omitted when the address is fixed, as on an invitation. */
  onChangeEmail?: () => void
  /** The link was opened in another tab of this browser, so this one can move on. */
  onSignedIn: () => void
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const [wait, setWait] = useState(RESEND_WAIT_SECONDS)
  const [busy, setBusy] = useState(false)
  const [resent, setResent] = useState(false)
  const [unreachable, setUnreachable] = useState(false)
  const problem = unreachable ? 'Could not reach CheckRail. Try again.' : error

  // The form that had focus is gone: move it here, which also has screen readers announce the step.
  useEffect(() => heading.current?.focus(), [])

  useEffect(() => {
    if (wait === 0) return
    const timer = setTimeout(() => setWait(wait - 1), 1_000)
    return () => clearTimeout(timer)
  }, [wait])

  useEffect(() => {
    let active = true
    async function onFocus() {
      const { data } = await authClient.getSession().catch(() => ({ data: null }))
      // Only as this address: the browser may already hold someone else's session.
      if (active && data?.user.email.toLowerCase() === email.trim().toLowerCase()) onSignedIn()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      active = false
      window.removeEventListener('focus', onFocus)
    }
  }, [email, onSignedIn])

  async function resend() {
    setBusy(true)
    setResent(false)
    setUnreachable(false)
    try {
      await onResend()
      setResent(true)
      setWait(RESEND_WAIT_SECONDS)
    } catch {
      setUnreachable(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <Card className="w-full max-w-md border-border/80 bg-card/60 backdrop-blur-xl">
        <CardHeader className="flex flex-col items-center gap-3 text-center">
          <span className="flex size-14 items-center justify-center rounded-full border border-primary/30 bg-primary/10 text-primary">
            <MailCheck className="size-7" aria-hidden="true" />
          </span>
          <h1 ref={heading} tabIndex={-1} className="font-heading text-2xl font-bold tracking-tight outline-none">
            Check your email
          </h1>
          <p className="text-sm text-muted-foreground">
            We sent a sign-in link to
            <strong className="block text-base break-all text-foreground">{email}</strong>
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-center text-sm">
            Open the link in this browser to finish signing in. It works once, for 15 minutes.
          </p>
          <div className="space-y-1 rounded-lg border border-border bg-muted/40 p-3 text-sm">
            <p className="font-medium">Can&apos;t find it?</p>
            <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
              <li>Look in your spam or junk folder for “Sign in to CheckRail”.</li>
              <li>{help}</li>
            </ul>
          </div>
          {problem ? (
            <Alert variant="destructive" className="border-destructive/20 bg-destructive/10">
              <AlertDescription>{problem}</AlertDescription>
            </Alert>
          ) : null}
          <p role="status" className="text-center text-sm text-primary empty:hidden">
            {resent && !problem ? 'Sent again. Give it a minute to arrive.' : null}
          </p>
          <div className="space-y-2">
            <Button
              type="button"
              variant="outline"
              className="w-full font-semibold"
              disabled={busy || (wait > 0 && !problem)}
              onClick={() => void resend()}
            >
              {busy ? 'Sending…' : wait > 0 && !problem ? `Resend link in ${wait}s` : 'Resend link'}
            </Button>
            {onChangeEmail ? (
              <Button type="button" variant="ghost" className="w-full" onClick={onChangeEmail}>
                Use a different email
              </Button>
            ) : null}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
