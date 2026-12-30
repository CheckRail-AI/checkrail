'use client'

import { useEffect, useState } from 'react'

/**
 * Shared opt-in consent + PostHog (EU Cloud via /ingest) analytics helper
 * for the CheckRail Cloud console (app.checkrail.ai).
 *
 * Self-hosted installs leave POSTHOG_KEY unset -> zero scripts, zero banner.
 * Inside app.checkrail.ai, PostHog Session Replay runs with strict masking
 * (maskAllInputs + maskTextSelector '*' + maskReplayAttribute) so on-screen text, form inputs, and
 * labels are never recorded. Page paths still are: they can hold internal IDs and connector slugs.
 */

export const CONSENT_COOKIE = 'checkrail_consent'
export const CONSENT_GRANTED = 'v1:granted'
export const CONSENT_DENIED = 'v1:denied'
export const OPEN_CONSENT_EVENT = 'checkrail:open-consent'

const CONSENT_MAX_AGE = 15552000 // 180 days

export type ConsentState = 'granted' | 'denied' | null

export interface AnalyticsConfig {
  posthogKey: string | null
  posthogHost: string
}

type PostHogLike = {
  __SV?: number
  _i?: unknown[]
  init?: (token: string, config: Record<string, unknown>, name?: string) => void
  capture?: (event: string, properties?: Record<string, unknown>) => void
  identify?: (distinctId: string, properties?: Record<string, unknown>) => void
  group?: (groupType: string, groupKey: string, properties?: Record<string, unknown>) => void
  opt_in_capturing?: () => void
  opt_out_capturing?: () => void
  startSessionRecording?: () => void
  stopSessionRecording?: () => void
  reset?: () => void
  [key: string]: unknown
}

declare global {
  interface Window {
    posthog?: PostHogLike
  }
}

function readMeta(name: string): string | null {
  if (typeof document === 'undefined') return null
  const el = document.querySelector(`meta[name="${name}"]`)
  const val = el?.getAttribute('content')?.trim()
  return val || null
}

export function readAnalyticsConfig(): AnalyticsConfig {
  return {
    posthogKey: readMeta('checkrail-posthog-key'),
    posthogHost: readMeta('checkrail-posthog-host') ?? '/ingest',
  }
}

export function isAnalyticsEnabled(): boolean {
  const cfg = readAnalyticsConfig()
  return Boolean(cfg.posthogKey)
}

/** Hydration-safe hook for client components deciding whether to render "Cookie settings". */
export function useAnalyticsEnabled(): boolean {
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    setEnabled(isAnalyticsEnabled())
  }, [])
  return enabled
}

/** Strips sensitive query params (OAuth codes, invite/magic-link tokens, emails) from URLs sent to analytics. */
export function sanitizeTrackingUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const safe = new URLSearchParams()
    for (const [k, v] of parsed.searchParams.entries()) {
      const lower = k.toLowerCase()
      if (lower.startsWith('utm_') || lower === 'ref' || lower === 'gclid' || lower === 'checkout') {
        safe.set(k, v)
      }
    }
    const qs = safe.toString()
    return `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ''}`
  } catch {
    return rawUrl.split('?')[0]?.split('#')[0] ?? ''
  }
}

const SANITIZED_URL_KEYS = ['$current_url', '$referrer', '$initial_current_url', '$initial_referrer'] as const

/** Scrubs sensitive query params from PostHog URL properties at both top-level and nested $set/$set_once bags. */
export function sanitizePostHogProperties(properties: Record<string, unknown>): Record<string, unknown> {
  for (const bag of [properties, properties.$set, properties.$set_once]) {
    if (!bag || typeof bag !== 'object' || Array.isArray(bag)) continue
    const rec = bag as Record<string, unknown>
    for (const key of SANITIZED_URL_KEYS) {
      if (typeof rec[key] === 'string' && rec[key]) {
        rec[key] = sanitizeTrackingUrl(rec[key] as string)
      }
    }
  }
  return properties
}

export function isSensitiveAuthUrl(rawUrl?: string): boolean {
  let pathname: string
  let search: string
  if (rawUrl !== undefined) {
    try {
      const parsed = new URL(rawUrl, 'https://checkrail.invalid')
      pathname = parsed.pathname
      search = parsed.search
    } catch {
      return true
    }
  } else {
    if (typeof window === 'undefined') return false
    pathname = window.location.pathname
    search = window.location.search
  }
  if (
    pathname === '/accept-invite' ||
    pathname.startsWith('/accept-invite/') ||
    pathname === '/link' ||
    pathname.startsWith('/link/')
  ) {
    return true
  }
  return /[?&](?:token|code|state|email)=/i.test(search)
}

function isCheckRailDomain(): boolean {
  if (typeof window === 'undefined') return false
  const host = window.location.hostname.toLowerCase()
  return host === 'checkrail.ai' || host.endsWith('.checkrail.ai')
}

export function parseConsentCookie(cookieHeader: string): ConsentState {
  const prefix = `${CONSENT_COOKIE}=`
  for (const raw of cookieHeader.split(';')) {
    const part = raw.trim()
    if (!part.startsWith(prefix)) continue
    let value: string
    try {
      value = decodeURIComponent(part.slice(prefix.length))
    } catch {
      continue
    }
    if (value === CONSENT_GRANTED) return 'granted'
    if (value === CONSENT_DENIED) return 'denied'
  }
  return null
}

export function readConsent(): ConsentState {
  if (typeof document === 'undefined') return null
  return parseConsentCookie(document.cookie)
}

export function writeConsent(state: 'granted' | 'denied'): void {
  if (typeof document === 'undefined') return
  const value = state === 'granted' ? CONSENT_GRANTED : CONSENT_DENIED
  const attrs = [
    `${CONSENT_COOKIE}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${CONSENT_MAX_AGE}`,
    'SameSite=Lax',
  ]
  if (isCheckRailDomain()) attrs.push('Domain=.checkrail.ai')
  if (window.location.protocol === 'https:') attrs.push('Secure')
  document.cookie = attrs.join('; ')
}

function clearTrackingCookies(): void {
  if (typeof document === 'undefined') return
  const domains = [window.location.hostname]
  if (isCheckRailDomain()) domains.push('.checkrail.ai')
  for (const part of document.cookie.split(';')) {
    const name = part.trim().split('=')[0]
    if (!name) continue
    if (name === '_ga' || name.startsWith('_ga_') || name === '_gid' || name === '_gat' || name.startsWith('ph_')) {
      for (const domain of domains) {
        document.cookie = `${name}=; Path=/; Domain=${domain}; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax`
      }
      document.cookie = `${name}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax`
    }
  }
  try {
    for (const key of Object.keys(window.localStorage)) {
      if (key.startsWith('ph_')) window.localStorage.removeItem(key)
    }
  } catch {
    // Ignore storage access errors in restricted/private contexts.
  }
}

// Attributes a replay needs to look right. None of them hold customer data.
const REPLAY_LAYOUT_ATTRIBUTES = new Set([
  'class', 'style', 'type', 'role', 'rel', 'media', 'dir', 'hidden', 'disabled', 'colspan', 'rowspan', 'width', 'height',
  'viewbox', 'd', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'points', 'transform', 'fill', 'stroke',
  'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'data-state', 'data-side', 'data-orientation',
  '_csstext', // the recorder's own copy of a stylesheet's rules
])

/**
 * Masks every other element attribute in Session Replay. Labels, tooltips, placeholders and link
 * targets (aria-label, title, placeholder, href…) hold names, emails, hostnames and connector slugs,
 * and maskTextSelector does not cover attributes. An allowlist, so a new attribute is masked by default.
 */
export function maskReplayAttribute(name: string, value: string, element?: { tagName?: string } | null): string {
  const attr = name.toLowerCase()
  if (REPLAY_LAYOUT_ATTRIBUTES.has(attr)) return value
  // Stylesheet URLs: without them the replay is unstyled.
  if (attr === 'href' && element?.tagName?.toLowerCase() === 'link') return value
  return '*'
}

let bootedPostHog = false
let stoppedReplay = false
let pendingIdentify: { userId: string; orgId?: string; orgPlan?: string } | null = null

function bootPostHog(posthogKey: string, posthogHost: string): void {
  if (bootedPostHog || typeof window === 'undefined') return
  // Never boot PostHog Session Replay on token-bearing auth/invite URLs where rrweb records raw window.location.
  if (isSensitiveAuthUrl()) return
  bootedPostHog = true

  // ponytail: load PostHog from our first-party /ingest/static/array.js proxy on consent
  // so self-hosters and non-consenters download zero analytics JS.
  const ph: PostHogLike = (window.posthog = window.posthog ?? ([] as unknown as PostHogLike))
  if (!ph.__SV) {
    ph._i = ph._i ?? []
    ph.init = (token: string, config: Record<string, unknown>, name?: string) => {
      const target: Record<string, unknown> = name ? ((ph[name] = []) as unknown as Record<string, unknown>) : ph
      const methods = [
        'capture',
        'identify',
        'alias',
        'register',
        'unregister',
        'opt_in_capturing',
        'opt_out_capturing',
        'startSessionRecording',
        'stopSessionRecording',
        'reset',
        'group',
      ]
      for (const method of methods) {
        target[method] = (...args: unknown[]) => {
          ;(target as unknown as unknown[]).push([method, ...args])
        }
      }
      ph._i!.push([token, config, name ?? 'posthog'])
    }
    ph.__SV = 1
    const script = document.createElement('script')
    script.async = true
    script.crossOrigin = 'anonymous'
    script.src = `${posthogHost.replace(/\/+$/, '')}/static/array.js`
    document.head.appendChild(script)
  }

  ph.init?.(posthogKey, {
    api_host: posthogHost,
    ui_host: 'https://eu.posthog.com',
    person_profiles: 'identified_only',
    capture_pageview: false,
    capture_pageleave: true,
    autocapture: true,
    // Mask all DOM text and element attributes on $autocapture events too,
    // not just Session Replay, so customer emails/org names/tokens never leak.
    mask_all_text: true,
    mask_all_element_attributes: true,
    cross_subdomain_cookie: true,
    enable_recording_console_log: false,
    sanitize_properties: sanitizePostHogProperties,
    session_recording: {
      maskAllInputs: true,
      // PostHog has no `maskAllText` option and ignores unknown keys; '*' is its way to mask every text node.
      maskTextSelector: '*',
      maskAttributeFn: maskReplayAttribute,
      recordCrossOriginIframes: false,
    },
  })
}

function needsBoot(): boolean {
  if (isSensitiveAuthUrl()) return false
  const cfg = readAnalyticsConfig()
  return Boolean(cfg.posthogKey && !bootedPostHog)
}

export function pauseSessionRecording(): void {
  if (typeof window === 'undefined' || !window.posthog) return
  window.posthog.stopSessionRecording?.()
  stoppedReplay = true
}

export function enableTracking(): void {
  if (isSensitiveAuthUrl()) {
    pauseSessionRecording()
    return
  }
  const cfg = readAnalyticsConfig()
  const wasPostHogBooted = bootedPostHog
  if (cfg.posthogKey) bootPostHog(cfg.posthogKey, cfg.posthogHost)
  if (bootedPostHog && (!wasPostHogBooted || stoppedReplay)) {
    window.posthog?.opt_in_capturing?.()
  }
  if (bootedPostHog && stoppedReplay) {
    window.posthog?.startSessionRecording?.()
    stoppedReplay = false
  }
  if (bootedPostHog && pendingIdentify) {
    applyIdentify(pendingIdentify.userId, pendingIdentify.orgId, pendingIdentify.orgPlan)
  }
}

export function disableTracking(): void {
  if (window.posthog) {
    window.posthog.stopSessionRecording?.()
    window.posthog.opt_out_capturing?.()
    stoppedReplay = true
  }
  clearTrackingCookies()
}

function applyIdentify(userId: string, orgId?: string, orgPlan?: string): void {
  if (readConsent() !== 'granted') return
  // Opaque UUIDs only — never send emails or customer PII.
  window.posthog?.identify?.(userId)
  if (orgId) {
    window.posthog?.group?.('organization', orgId, orgPlan ? { plan: orgPlan } : undefined)
  }
}

export function identifyUser(userId: string, orgId?: string, orgPlan?: string): void {
  pendingIdentify = { userId, orgId, orgPlan }
  applyIdentify(userId, orgId, orgPlan)
}

export function resetAnalytics(): void {
  pendingIdentify = null
  window.posthog?.reset?.()
}

export function trackPageView(url: string): void {
  if (isSensitiveAuthUrl(url) || isSensitiveAuthUrl()) {
    pauseSessionRecording()
    return
  }
  if (readConsent() !== 'granted') return
  if (needsBoot()) {
    enableTracking()
  } else if (bootedPostHog && stoppedReplay) {
    window.posthog?.startSessionRecording?.()
    stoppedReplay = false
  }
  const sanitized = sanitizeTrackingUrl(url)
  if (!bootedPostHog) return
  window.posthog?.capture?.('$pageview', { $current_url: sanitized })
}

export function trackEvent(event: string, properties?: Record<string, unknown>): void {
  if (readConsent() !== 'granted') return
  if (needsBoot()) enableTracking()
  if (bootedPostHog) {
    window.posthog?.capture?.(event, properties)
  }
}

export function openConsentSettings(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(OPEN_CONSENT_EVENT))
}
