'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { SettingsHeader } from '@/components/section-nav'
import { apiFetch, ApiError } from '@/lib/api'
import { useSession } from '@/lib/session'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import { Skeleton } from '@/components/ui/skeleton'

// AI Assist is TypeSafe Jev only (ADR-0030): typed judgments that reorder, never decide.
type Feature = 'skill_pack_risk' | 'catalog_search'

interface AiSettings {
  aiEnabled: boolean
  aiFeatureFlags: Partial<Record<Feature, boolean>>
}

const FEATURES: { key: Feature; label: string; fallback: string }[] = [
  {
    key: 'skill_pack_risk',
    label: 'SkillPack risk signals and review triage',
    fallback: 'Off: the queue is ordered by deterministic severity, then age.',
  },
  {
    key: 'catalog_search',
    label: 'Catalog search rerank',
    fallback: 'Off: search_catalog uses a keyword match.',
  },
]

/** Prefer the server's human-readable `detail` over the bare error code. */
function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    const detail = (err.body as { detail?: unknown } | undefined)?.detail
    return typeof detail === 'string' ? detail : err.message
  }
  return fallback
}

export default function AiSettingsPage() {
  const { hasRole } = useSession()
  const router = useRouter()
  const [settings, setSettings] = useState<AiSettings | null>(null)
  const [paused, setPaused] = useState(false)
  const [typesafeConfigured, setTypesafeConfigured] = useState(true)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!hasRole('admin')) {
      router.replace('/')
      return
    }
    apiFetch<{ settings: AiSettings; paused: boolean; typesafeConfigured: boolean }>('/v1/organization-settings/ai')
      .then((data) => {
        setSettings(data.settings)
        setPaused(data.paused)
        setTypesafeConfigured(data.typesafeConfigured)
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load'))
  }, [hasRole, router])

  async function save() {
    if (!settings) return
    setError(null)
    setMessage(null)
    try {
      const data = await apiFetch<{ settings: AiSettings; paused: boolean }>('/v1/organization-settings/ai', {
        method: 'PUT',
        body: JSON.stringify({ aiEnabled: settings.aiEnabled, aiFeatureFlags: settings.aiFeatureFlags }),
      })
      setSettings(data.settings)
      setPaused(data.paused)
      setMessage('AI settings saved')
    } catch (err) {
      setError(errorMessage(err, 'Save failed'))
    }
  }

  if (!hasRole('admin')) return null

  if (!settings) {
    return (
      <div className="space-y-6">
        <SettingsHeader description="TypeSafe risk signals and search rerank. Advisory only: they reorder, never decide." />
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : (
          <Skeleton className="h-40 w-full" />
        )}
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <SettingsHeader description="TypeSafe risk signals and search rerank. Advisory only: they reorder, never decide." />

      {message ? (
        <Alert>
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      ) : null}
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {!typesafeConfigured ? (
        <Alert>
          <AlertDescription>
            TypeSafe is not configured on this server (TYPESAFE_API_KEY), so these features use their manual
            fallbacks.
          </AlertDescription>
        </Alert>
      ) : settings.aiEnabled && paused ? (
        <Alert>
          <AlertDescription>
            AI Assist is paused for the rest of this month; features use their manual fallbacks until then.
          </AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Enablement</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="ai-enabled">AI Assist enabled</Label>
              <p className="text-sm text-muted-foreground">
                Off means nothing is sent to TypeSafe, for every feature.
              </p>
            </div>
            <Switch
              id="ai-enabled"
              checked={settings.aiEnabled}
              onCheckedChange={(v) => setSettings({ ...settings, aiEnabled: v })}
            />
          </div>
          <p className="text-sm text-muted-foreground">
            TypeSafe receives the text files of SkillPacks under review and catalog names and descriptions with the
            search query. Never secrets, keychain values or MCP payloads. On CheckRail cloud it is a subprocessor.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Features</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {FEATURES.map((f) => (
            <div key={f.key} className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor={`feat-${f.key}`}>{f.label}</Label>
                <p className="text-sm text-muted-foreground">{f.fallback}</p>
              </div>
              <Switch
                id={`feat-${f.key}`}
                checked={settings.aiFeatureFlags[f.key] !== false}
                onCheckedChange={(v) =>
                  setSettings({ ...settings, aiFeatureFlags: { ...settings.aiFeatureFlags, [f.key]: v } })
                }
              />
            </div>
          ))}
          <p className="text-sm text-muted-foreground">
            Want an AI to review your setup? Connect your own AI tool to the CheckRail MCP server: it can read and
            draft, and every change still goes through review here.
          </p>
        </CardContent>
      </Card>

      <div>
        <Button type="button" onClick={() => void save()}>
          Save
        </Button>
      </div>
    </div>
  )
}
