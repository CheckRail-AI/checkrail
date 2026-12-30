'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import type { MeResponse } from '@/lib/rbac'
import { TermsGate } from '@/components/consent'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { CheckRailLogo } from '@/components/CheckRailLogo'
import { safeHttpUrl } from '@/lib/utils'

const DARWIN_URL = safeHttpUrl(process.env.NEXT_PUBLIC_AGENT_DOWNLOAD_URL_DARWIN)
const WINDOWS_URL = safeHttpUrl(process.env.NEXT_PUBLIC_AGENT_DOWNLOAD_URL_WINDOWS)

export default function AcceptInviteSuccessPage() {
  const [me, setMe] = useState<MeResponse | null>(null)
  const [loading, setLoading] = useState(true)

  const load = () =>
    apiFetch<MeResponse>('/v1/me')
      .then(setMe)
      .catch(() => setMe(null))
      .finally(() => setLoading(false))

  useEffect(() => {
    void load()
  }, [])

  const orgName = me?.organization?.name ?? null
  if (loading) return <div className="flex min-h-screen items-center justify-center bg-background text-muted-foreground">Loading…</div>
  if (me?.consent?.termsRequired) return <TermsGate me={me} onDone={load} />

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4 overflow-hidden">
      <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[500px] h-[500px] bg-primary/5 rounded-full blur-[120px] pointer-events-none" />
      <Card className="relative w-full max-w-lg border-border/80 bg-card/60 backdrop-blur-xl shadow-2xl shadow-primary/5 z-10">
        <CardHeader className="flex flex-col items-center pb-4">
          <div className="mb-2">
            <CheckRailLogo variant="stacked" size={130} />
          </div>
          <CardTitle className="text-2xl font-bold tracking-tight text-center font-heading mt-2">
            {orgName ? `You're in ${orgName}` : 'Welcome'}
          </CardTitle>
          <CardDescription className="text-center text-muted-foreground/80">
            Your organization membership is active.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Install the CheckRail Agent on your laptop, then sign in with the same email you
            used here. Your admin assigns bundles and skills — sync starts after you enroll a
            device.
          </p>

          {DARWIN_URL || WINDOWS_URL ? (
            <div className="flex flex-col gap-2 sm:flex-row">
              {DARWIN_URL ? (
                <a
                  href={DARWIN_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-1"
                >
                  <Button className="w-full">
                    Download for macOS
                  </Button>
                </a>
              ) : null}
              {WINDOWS_URL ? (
                <a
                  href={WINDOWS_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-1"
                >
                  <Button variant="outline" className="w-full border-primary/20">
                    Download for Windows
                  </Button>
                </a>
              ) : null}
            </div>
          ) : (
            <Alert>
              <AlertDescription>
                Agent download URLs are not configured yet. Ask your IT admin for the installer,
                or build from the project repository.
              </AlertDescription>
            </Alert>
          )}

          {DARWIN_URL ? (
            <p className="text-xs text-muted-foreground">
              macOS may block unsigned builds from the browser. If the app looks damaged after
              download, run{' '}
              <code className="rounded bg-muted px-1 py-0.5">xattr -cr "/Applications/CheckRail Agent.app"</code>{' '}
              after copying it to Applications.
            </p>
          ) : null}

          <Link href="/login">
            <Button variant="ghost" className="w-full">
              Open admin console
            </Button>
          </Link>
        </CardContent>
      </Card>
    </div>
  )
}
