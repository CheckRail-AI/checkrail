'use client'

import { Suspense, useEffect, useState } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { Button } from '@/components/ui/button'
import {
  disableTracking,
  enableTracking,
  isAnalyticsEnabled,
  isSensitiveAuthUrl,
  OPEN_CONSENT_EVENT,
  pauseSessionRecording,
  readConsent,
  trackPageView,
  writeConsent,
} from '@/lib/analytics'

function PageViewTracker({ consented }: { consented: boolean }) {
  const pathname = usePathname()
  const searchParams = useSearchParams()

  useEffect(() => {
    const query = searchParams.toString()
    const rawUrl = `${window.location.origin}${pathname}${query ? `?${query}` : ''}`
    if (isSensitiveAuthUrl(rawUrl)) {
      pauseSessionRecording()
      return
    }
    if (!consented) return
    trackPageView(rawUrl)
  }, [consented, pathname, searchParams])

  return null
}

/**
 * Shared opt-in consent banner + PostHog bootstrap for app.checkrail.ai.
 * Renders nothing when POSTHOG_KEY is unset (e.g. self-hosted installs).
 */
export function AnalyticsProvider() {
  const [enabled, setEnabled] = useState(false)
  const [consented, setConsented] = useState(false)
  const [showBanner, setShowBanner] = useState(false)

  useEffect(() => {
    if (!isAnalyticsEnabled()) return
    setEnabled(true)

    const current = readConsent()
    if (current === 'granted') {
      enableTracking()
      setConsented(true)
    } else if (current === null) {
      setShowBanner(true)
    }

    const onOpen = () => setShowBanner(true)
    window.addEventListener(OPEN_CONSENT_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_CONSENT_EVENT, onOpen)
  }, [])

  if (!enabled) return null

  function accept() {
    writeConsent('granted')
    enableTracking()
    setConsented(true)
    setShowBanner(false)
  }

  function reject() {
    writeConsent('denied')
    disableTracking()
    setConsented(false)
    setShowBanner(false)
  }

  return (
    <>
      <Suspense fallback={null}>
        <PageViewTracker consented={consented} />
      </Suspense>
      {showBanner ? (
        <aside
          role="region"
          aria-label="Cookie preferences"
          className="fixed inset-x-4 bottom-4 z-50 mx-auto flex max-w-2xl flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-card/95 px-5 py-4 text-card-foreground shadow-lg backdrop-blur"
        >
          <p className="min-w-[260px] flex-1 text-xs leading-relaxed text-muted-foreground">
            We use PostHog (EU) in your browser for product analytics and strictly masked session replay only if you
            agree.{' '}
            <a
              href="https://checkrail.ai/privacy"
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-foreground underline underline-offset-4"
            >
              Privacy policy
            </a>
          </p>
          <div className="flex items-center gap-2.5">
            <Button type="button" variant="outline" size="sm" onClick={reject}>
              Reject
            </Button>
            <Button type="button" size="sm" onClick={accept}>
              Accept
            </Button>
          </div>
        </aside>
      ) : null}
    </>
  )
}
