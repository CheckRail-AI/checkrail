'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { authClient } from '@/lib/auth-client'
import { getApiUrl } from '@/lib/utils'
import { nextPathFromLocation } from '@/lib/safe-next-path'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { CheckRailLogo } from '@/components/CheckRailLogo'
import { PrivacyNote } from '@/components/consent'
import { CheckEmail } from '@/components/check-email'

/** Where the email form is: asking, link sent, or no email on this install (ask an admin). */
type Step = 'email' | 'sent' | 'no_email'

/**
 * Back to /login after a failed IdP sign-in, keeping `next` so a retry still lands there.
 * Better Auth appends `?error=` even to a URL with a query; the last parameter absorbs it.
 */
function errorCallbackUrl(): string {
  const url = new URL('/login', window.location.origin)
  const next = nextPathFromLocation()
  if (next !== '/') {
    url.searchParams.set('next', next)
    url.searchParams.set('sso', 'failed')
  }
  return url.toString()
}

/** Fixed text per code: anyone can write the query, so its free text is never shown. */
function ssoErrorText(code: string): string {
  if (code === 'email_domain_mismatch') return 'That account is not at your organization’s SSO domain. Sign in with your work account.'
  if (code === 'invitation_required') return 'No CheckRail account for that Google address. Ask your admin for an invite link.'
  if (code === 'sso_domain') return 'Your company signs in with SSO. Enter your work email instead.'
  if (code === 'email_not_verified') return 'Google has not verified that address.'
  if (code === 'INVALID_TOKEN') return 'That sign-in link has expired or was already used. Enter your email to get a new one.'
  return `Sign-in failed (${/^[a-z_]{1,64}$/.test(code) ? code : 'unknown error'}). Try again.`
}

export default function LoginPage() {
  const [email, setEmail] = useState('')
  const [step, setStep] = useState<Step>('email')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [emailEnabled, setEmailEnabled] = useState(true)
  const [selfServeSignup, setSelfServeSignup] = useState(false)
  const [google, setGoogle] = useState(false)
  const [legal, setLegal] = useState(false)

  useEffect(() => {
    fetch(`${getApiUrl()}/v1/public/auth-config`)
      .then((res) => res.json())
      .then((body: { emailEnabled?: boolean; selfServeSignup?: boolean; google?: boolean; legal?: boolean }) => {
        setEmailEnabled(body.emailEnabled !== false)
        setSelfServeSignup(body.selfServeSignup === true)
        setGoogle(body.google === true)
        setLegal(body.legal === true)
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    // The SSO plugin redirects failed IdP sign-ins back here with ?error=.
    const params = new URLSearchParams(window.location.search)
    const sso = params.get('sso')
    const ssoError = params.get('error') ?? (sso === null ? null : (/[?&]error=([^&]*)/.exec(sso)?.[1] ?? 'unknown'))
    if (ssoError) setError(ssoErrorText(ssoError))
  }, [])

  /** The email's domain picks the SSO provider; no provider means an emailed sign-in link. */
  async function continueWithEmail() {
    const res = await fetch(`${getApiUrl()}/api/auth/sign-in/sso`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        callbackURL: `${window.location.origin}${nextPathFromLocation()}`,
        errorCallbackURL: errorCallbackUrl(),
      }),
    })
    const body = (await res.json().catch(() => null)) as { url?: string; message?: string } | null
    // Only an http(s) IdP URL: never navigate to whatever scheme a provider was registered with.
    if (res.ok && body?.url && /^https?:/.test(body.url)) {
      window.location.href = body.url
      return
    }
    // 401: a provider claims the domain but has not proved it (DNS), which is no provider.
    if (res.status !== 404 && res.status !== 401) {
      setError(body?.message ?? 'SSO sign-in failed')
      return
    }
    if (!emailEnabled) {
      setStep('no_email')
      return
    }
    await sendLink()
  }

  async function sendLink() {
    setError(null)
    const { error: linkError } = await authClient.signIn.magicLink({
      email,
      callbackURL: `${window.location.origin}${nextPathFromLocation()}`,
      errorCallbackURL: errorCallbackUrl(),
    })
    if (linkError) {
      setError(linkError.message ?? 'Could not send a sign-in link. Try again.')
      return
    }
    setStep('sent')
  }

  async function continueWithGoogle() {
    setError(null)
    setLoading(true)
    const { error: googleError } = await authClient.signIn.social({
      provider: 'google',
      callbackURL: `${window.location.origin}${nextPathFromLocation()}`,
      errorCallbackURL: errorCallbackUrl(),
    })
    if (googleError) {
      setLoading(false)
      setError(googleError.message ?? 'Google sign-in failed')
    }
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setLoading(true)
    try {
      await continueWithEmail()
    } catch {
      setError('Could not reach CheckRail. Try again.')
    } finally {
      setLoading(false)
    }
  }

  if (step === 'sent') {
    return (
      <CheckEmail
        email={email}
        help="Check the address above. Links only go to people who can use CheckRail: if nothing arrives, ask your admin for an invite."
        error={error}
        onResend={sendLink}
        onChangeEmail={() => {
          setError(null)
          setStep('email')
        }}
        onSignedIn={() => window.location.assign(nextPathFromLocation())}
      />
    )
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4 overflow-hidden">
      {/* Decorative premium cyan-indigo radial glow in background */}
      <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[500px] h-[500px] bg-primary/5 rounded-full blur-[120px] pointer-events-none" />
      <div className="absolute top-1/4 left-1/4 w-[300px] h-[300px] bg-blue-500/5 rounded-full blur-[100px] pointer-events-none" />

      <Card className="relative w-full max-w-md border-border/80 bg-card/60 backdrop-blur-xl shadow-2xl shadow-primary/5 z-10">
        <CardHeader className="flex flex-col items-center pb-4">
          <div className="mb-2">
            <CheckRailLogo variant="stacked" size={130} />
          </div>
          <CardTitle className="text-2xl font-bold tracking-tight text-center font-heading mt-2">
            Sign in
          </CardTitle>
          <CardDescription className="text-center text-muted-foreground/80">
            CheckRail AI Management Console
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {google ? (
            <>
              <Button type="button" variant="outline" className="w-full font-semibold" disabled={loading} onClick={() => void continueWithGoogle()}>
                Continue with Google
              </Button>
              <p className="text-center text-xs text-muted-foreground">or</p>
            </>
          ) : null}
          <form onSubmit={(e) => void onSubmit(e)} className="space-y-4">
            {error ? (
              <Alert variant="destructive" className="bg-destructive/10 border-destructive/20 text-destructive-foreground">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
            <div className="space-y-2">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                type="email"
                autoComplete="username"
                placeholder="you@company.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value)
                  setStep('email')
                }}
                required
                autoFocus
                className="bg-input/30 border-input focus-visible:ring-ring placeholder:text-muted-foreground/40"
              />
            </div>
            {step === 'no_email' ? (
              <Alert role="status">
                <AlertTitle>Ask your admin for a sign-in link</AlertTitle>
                <AlertDescription>This CheckRail install can&apos;t send email. Open the link they give you in this browser.</AlertDescription>
              </Alert>
            ) : null}
            <Button type="submit" className="w-full font-semibold" disabled={loading}>
              {loading ? 'Working…' : 'Continue with email'}
            </Button>
          </form>
          <p className="text-center text-xs text-muted-foreground">
            No passwords: we email you a sign-in link. If your company uses SSO, you&apos;ll continue there instead.
          </p>
          {selfServeSignup ? (
            <p className="text-center text-xs text-muted-foreground">
              New to CheckRail?{' '}
              <Link href="/signup" className="underline underline-offset-4">
                Create an account
              </Link>
            </p>
          ) : null}
          {legal ? <PrivacyNote /> : null}
        </CardContent>
      </Card>
    </div>
  )
}
