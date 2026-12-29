'use client'

import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { useSession } from '@/lib/session'

export interface Release {
  version: string
  publishedAt: string
  url: string
  security: boolean
  breaking: boolean
}

/** GET /v1/updates: self-hosted only, admins only. */
export interface Updates {
  enabled: boolean
  locked: 'read_only' | 'invalid' | null
  current: string | null
  checkedAt: string | null
  /** Newer than this install, newest first. */
  releases: Release[]
}

const CHANGED = 'checkrail:updates-changed'

/** null for everyone else, while loading, and when the API did not answer: then nothing is shown. */
export function useUpdates(): Updates | null {
  const { me, hasRole } = useSession()
  const applies = hasRole('admin') && me?.billing?.deploymentMode === 'self_hosted'
  const [updates, setUpdates] = useState<Updates | null>(null)
  useEffect(() => {
    if (!applies) return
    apiFetch<Updates>('/v1/updates').then(setUpdates).catch(() => undefined)
    const onChange = (e: Event) => setUpdates((e as CustomEvent<Updates>).detail)
    window.addEventListener(CHANGED, onChange)
    return () => window.removeEventListener(CHANGED, onChange)
  }, [applies])
  return applies ? updates : null
}

/** Saves the switch and tells every useUpdates() on the page. */
export async function saveUpdateCheck(enabled: boolean): Promise<void> {
  const detail = await apiFetch<Updates>('/v1/updates', { method: 'PATCH', body: JSON.stringify({ enabled }) })
  window.dispatchEvent(new CustomEvent(CHANGED, { detail }))
}
