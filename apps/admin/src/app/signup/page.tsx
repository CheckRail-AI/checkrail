'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { authClient } from '@/lib/auth-client'
import { trackEvent } from '@/lib/analytics'
import { getApiUrl } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { CheckRailLogo } from '@/components/CheckRailLogo'
import { PrivacyNote } from '@/components/consent'
import { CheckEmail } from '@/components/check-email'

/** Self-serve sign-up: an emailed sign-in link confirms the address, then you name your organization. No password. */
export default function SignupPage() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [legal, setLegal] = useState(false)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [sent, setSent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    fetch(`${getApiUrl()}/v1/public/auth-config`)
      .then((res) => res.json())
      .then((body: { selfServeSignup?: boolean; legal?: boolean }) => {
        setEnabled(body.selfServeSignup === true)
        setLegal(body.legal === true)
      })
      .catch(() => setEnabled(false))
  }, [])

  async function sendLink(): Promise<boolean> {
    setError(null)
    const { error: linkError } = await authClient.signIn.magicLink({
      name,
      email,
      callbackURL: `${window.location.origin}/`,
      newUserCallbackURL: `${window.location.origin}/create-organization`,
      errorCallbackURL: `${window.location.origin}/login`,
    })
    if (linkError) setError(linkError.message ?? 'Could not send the email. Try again.')
    return !linkError
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    try {
      if (!(await sendLink())) return
      trackEvent('signup_magic_link_requested')
      setSent(true)
    } catch {
      setError('Could not reach CheckRail. Try again.')
    } finally {
      setLoading(false)
    }
  }

  if (sent) {
    return (
      <CheckEmail
        email={email}
        help={
          <>
            Check the address above. If your company signs in with SSO, no email comes:{' '}
            <Link href="/login" className="underline underline-offset-4">
              sign in instead
            </Link>
            .
          </>
        }
        error={error}
        onResend={async () => void (await sendLink())}
        onChangeEmail={() => {
          setError(null)
          setSent(false)
        }}
        onSignedIn={() => window.location.assign('/')}
      />
    )
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4">
      <Card className="relative w-full max-w-md border-border/80 bg-card/60 backdrop-blur-xl">
        <CardHeader className="flex flex-col items-center pb-4">
          <CheckRailLogo variant="stacked" size={110} />
          <CardTitle className="mt-2 font-heading text-2xl font-bold tracking-tight">Create your account</CardTitle>
          <CardDescription className="text-center">
            Free for up to 5 people, with a 30-day trial for your whole team. Joining your company&apos;s existing
            organization? Ask its admin for an invite instead.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {enabled === null ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : enabled === false ? (
            <p className="text-sm text-muted-foreground">Sign-up is by invitation on this CheckRail install. Ask your admin for an invite.</p>
          ) : (
            <form onSubmit={(e) => void onSubmit(e)} className="space-y-4">
              {error ? (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}
              <div className="space-y-2">
                <Label htmlFor="name">Your name</Label>
                <Input id="name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} required autoFocus />
              </div>
              <div className="space-y-2">
                <Label htmlFor="email">Work email</Label>
                <Input id="email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
              </div>
              <Button type="submit" className="w-full font-semibold" disabled={loading || enabled === null}>
                {loading ? 'Sending…' : 'Email me a sign-in link'}
              </Button>
            </form>
          )}
          {legal ? <PrivacyNote /> : null}
          <p className="text-center text-xs">
            <Link href="/login" className="text-muted-foreground underline underline-offset-4">
              Already have an account? Sign in
            </Link>
          </p>
        </CardContent>
      </Card>
    </div>
  )
}
