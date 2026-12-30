'use client'

import Link from 'next/link'
import { Suspense, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { authClient } from '@/lib/auth-client'
import { getApiUrl } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { CheckRailLogo } from '@/components/CheckRailLogo'
import { PrivacyNote } from '@/components/consent'
import { CheckEmail } from '@/components/check-email'

interface InvitationPreview {
  organizationName: string
  organizationSlug: string
  email: string
  expiresAt: string
  /** SSO domain: accept through the IdP. */
  sso: boolean
  /** An account has this email already: it signs in before accepting; otherwise the invite link signs a new invitee in. */
  existingUser?: boolean
}

function AcceptInviteForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const invitationId = searchParams.get('id')?.trim() ?? ''
  // Back from the IdP with a session: finish the accept the SSO button started.
  const ssoReturn = searchParams.get('sso') === '1'

  const [preview, setPreview] = useState<InvitationPreview | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(true)
  const { data: session } = authClient.useSession()
  const [sent, setSent] = useState(false)
  const [emailEnabled, setEmailEnabled] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [google, setGoogle] = useState(false)
  const [legal, setLegal] = useState(false)
  // Back from Google or the IdP with ?error=: a fixed message, never the query's text.
  useEffect(() => {
    if (searchParams.get('error')) setError('Sign-in did not go through. Use the account this invitation was sent to.')
  }, [searchParams])

  useEffect(() => {
    fetch(`${getApiUrl()}/v1/public/auth-config`)
      .then((res) => res.json())
      .then((body: { google?: boolean; emailEnabled?: boolean; legal?: boolean }) => {
        setGoogle(body.google === true)
        setLegal(body.legal === true)
        setEmailEnabled(body.emailEnabled !== false)
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (!invitationId) {
      setPreviewLoading(false)
      setPreviewError('Missing invitation id in the link.')
      return
    }

    fetch(`${getApiUrl()}/v1/public/invitations/${encodeURIComponent(invitationId)}`)
      .then(async (res) => {
        if (!res.ok) {
          setPreviewError('This invitation is invalid or has expired.')
          return
        }
        const data = (await res.json()) as InvitationPreview
        setPreview(data)
      })
      .catch(() => setPreviewError('Could not load invitation.'))
      .finally(() => setPreviewLoading(false))
  }, [invitationId])

  async function acceptInvitation(): Promise<string | null> {
    const res = await fetch(`${getApiUrl()}/api/auth/organization/accept-invitation`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invitationId }),
    })
    const body = await res.json().catch(() => null)
    if (!res.ok) {
      const message =
        typeof body?.message === 'string'
          ? body.message
          : typeof body?.error === 'string'
            ? body.error
            : 'Could not accept invitation'
      return message
    }
    return null
  }

  useEffect(() => {
    if (!preview || !ssoReturn) return
    setLoading(true)
    void acceptInvitation().then((acceptError) => {
      setLoading(false)
      if (acceptError) setError(acceptError)
      else router.replace('/accept-invite/success')
    })
    // Once, when the preview arrives.
  }, [preview, ssoReturn])

  async function continueWithSso() {
    if (!preview) return
    setError(null)
    setLoading(true)
    const back = `${window.location.origin}/accept-invite?id=${encodeURIComponent(invitationId)}`
    const res = await fetch(`${getApiUrl()}/api/auth/sign-in/sso`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: preview.email, callbackURL: `${back}&sso=1`, errorCallbackURL: back }),
    }).catch(() => null)
    const body = (await res?.json().catch(() => null)) as { url?: string; message?: string } | null
    // Only an http(s) IdP URL: never navigate to whatever scheme a provider was registered with.
    if (res?.ok && body?.url && /^https?:/.test(body.url)) {
      window.location.href = body.url
      return
    }
    setLoading(false)
    setError(body?.message ?? 'Could not start SSO sign-in. Try again.')
  }

  /** Same return as SSO: back here with a session, then accept. The invite's email must be the Google one. */
  async function continueWithGoogle() {
    setError(null)
    setLoading(true)
    const back = `${window.location.origin}/accept-invite?id=${encodeURIComponent(invitationId)}`
    const { error: googleError } = await authClient.signIn.social({ provider: 'google', callbackURL: `${back}&sso=1`, errorCallbackURL: back })
    if (googleError) {
      setLoading(false)
      setError(googleError.message ?? 'Could not start Google sign-in. Try again.')
    }
  }

  const back = () => `${window.location.origin}/accept-invite?id=${encodeURIComponent(invitationId)}`

  /** New invitee: requests a single-use sign-in link (emailed when SMTP is on, or direct URL when off). */
  async function joinAsNewUser() {
    setError(null)
    setLoading(true)
    const res = await fetch(`${getApiUrl()}/v1/public/invitations/${encodeURIComponent(invitationId)}/sign-in`, { method: 'POST' }).catch(() => null)
    const body = (await res?.json().catch(() => null)) as { url?: string; emailed?: boolean; error?: string } | null
    if (res?.ok && body?.emailed) {
      setLoading(false)
      setSent(true)
      return
    }
    if (res?.ok && body?.url && /^https?:/.test(body.url)) {
      window.location.href = body.url
      return
    }
    setLoading(false)
    if (res?.status === 502 || body?.error === 'mail_delivery_failed') {
      setError('Could not send your sign-in email right now. Please try again or contact your admin.')
      return
    }
    if (res?.status === 503 || body?.error === 'email_not_configured') {
      setError('Email sign-in is not configured on this server. Contact your admin for help joining.')
      return
    }
    setError('Could not join with this link. Ask your admin for a new invitation.')
  }

  /** Existing account: an emailed sign-in link brings them back here signed in, then accepts. */
  async function emailSignInLink() {
    if (!preview) return
    setError(null)
    setLoading(true)
    const { error: linkError } = await authClient.signIn.magicLink({ email: preview.email, callbackURL: `${back()}&sso=1`, errorCallbackURL: back() })
    setLoading(false)
    if (linkError) setError(linkError.message ?? 'Could not send a sign-in link. Try again.')
    else setSent(true)
  }

  async function acceptSignedIn() {
    setError(null)
    setLoading(true)
    const acceptError = await acceptInvitation()
    setLoading(false)
    if (acceptError) setError(acceptError)
    else router.replace('/accept-invite/success')
  }

  if (previewLoading) {
    return (
      <div className="relative flex min-h-screen items-center justify-center bg-background px-4 text-muted-foreground">
        Loading invitation…
      </div>
    )
  }

  if (previewError || !preview) {
    return (
      <div className="relative flex min-h-screen items-center justify-center bg-background px-4">
        <Card className="w-full max-w-md border-border/80 bg-card/60 backdrop-blur-xl">
          <CardHeader>
            <CardTitle>Invitation unavailable</CardTitle>
            <CardDescription>{previewError ?? 'This invitation link is not valid.'}</CardDescription>
          </CardHeader>
          <CardContent>
            <Link href="/login">
              <Button variant="outline" className="w-full">
                Go to sign in
              </Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    )
  }

  if (sent) {
    return (
      <CheckEmail
        email={preview.email}
        help={`This invitation only works for that address. Not yours? Ask your ${preview.organizationName} admin to invite the right one.`}
        error={error}
        onResend={preview.existingUser ? emailSignInLink : joinAsNewUser}
        // The other tab accepts the invitation.
        onSignedIn={() => window.location.assign('/')}
      />
    )
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4 overflow-hidden">
      <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[500px] h-[500px] bg-primary/5 rounded-full blur-[120px] pointer-events-none" />
      <Card className="relative w-full max-w-md border-border/80 bg-card/60 backdrop-blur-xl shadow-2xl shadow-primary/5 z-10">
        <CardHeader className="flex flex-col items-center pb-4">
          <div className="mb-2">
            <CheckRailLogo variant="stacked" size={130} />
          </div>
          <CardTitle className="text-2xl font-bold tracking-tight text-center font-heading mt-2">
            Join {preview.organizationName}
          </CardTitle>
          <CardDescription className="text-center text-muted-foreground/80">
            Invited as {preview.email}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {preview.sso ? (
            <div className="space-y-4">
              {error ? (
                <Alert variant="destructive" className="bg-destructive/10 border-destructive/20">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}
              <p className="text-sm text-muted-foreground">
                {preview.organizationName} signs in through your company identity provider. No CheckRail password is needed.
              </p>
              <Button
                type="button"
                className="w-full font-semibold"
                disabled={loading}
                onClick={() => void continueWithSso()}
              >
                {loading ? 'Working…' : 'Continue with SSO'}
              </Button>
            </div>
          ) : (
            <div className="space-y-4">
              {error ? (
                <Alert variant="destructive" className="bg-destructive/10 border-destructive/20">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}
              {session?.user.email.toLowerCase() === preview.email.toLowerCase() ? (
                <Button type="button" className="w-full font-semibold" disabled={loading} onClick={() => void acceptSignedIn()}>
                  {loading ? 'Working…' : `Join ${preview.organizationName}`}
                </Button>
              ) : preview.existingUser ? (
                <>
                  <p className="text-sm text-muted-foreground">You already have a CheckRail account. Sign in as {preview.email} to join.</p>
                  {google ? (
                    <Button type="button" variant="outline" className="w-full font-semibold" disabled={loading} onClick={() => void continueWithGoogle()}>
                      Continue with Google
                    </Button>
                  ) : null}
                  {emailEnabled ? (
                    <Button type="button" className="w-full font-semibold" disabled={loading} onClick={() => void emailSignInLink()}>
                      {loading ? 'Sending…' : 'Email me a sign-in link'}
                    </Button>
                  ) : (
                    <p className="text-sm text-muted-foreground">Ask your admin for a sign-in link, open it, then open this invitation again.</p>
                  )}
                </>
              ) : (
                <>
                  <Button type="button" className="w-full font-semibold" disabled={loading} onClick={() => void joinAsNewUser()}>
                    {loading ? 'Working…' : `Join ${preview.organizationName}`}
                  </Button>
                  {google ? (
                    <Button type="button" variant="outline" className="w-full font-semibold" disabled={loading} onClick={() => void continueWithGoogle()}>
                      Continue with Google as {preview.email}
                    </Button>
                  ) : null}
                  <p className="text-center text-xs text-muted-foreground">No password needed.</p>
                </>
              )}
            </div>
          )}
          {legal ? <PrivacyNote /> : null}
        </CardContent>
      </Card>
    </div>
  )
}

export default function AcceptInvitePage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-background text-muted-foreground">
          Loading…
        </div>
      }
    >
      <AcceptInviteForm />
    </Suspense>
  )
}
