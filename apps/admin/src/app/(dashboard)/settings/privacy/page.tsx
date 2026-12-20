'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { SettingsHeader } from '@/components/section-nav'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { apiFetch, ApiError } from '@/lib/api'
import { useRbacGuard } from '@/lib/use-rbac-guard'

interface PrivacySettings {
  telemetryRetentionDays: number
  privacyPolicyUrl: string | null
}

export default function PrivacySettingsPage() {
  const { allowed, loading } = useRbacGuard('admin')
  const [retentionDays, setRetentionDays] = useState<number>(90)
  const [privacyUrl, setPrivacyUrl] = useState<string>('')
  const [maxRetentionDays, setMaxRetentionDays] = useState<number>(365)
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!allowed) return
    apiFetch<{ settings: PrivacySettings; maxRetentionDays?: number }>('/v1/organization-settings')
      .then((d) => {
        setRetentionDays(d.settings.telemetryRetentionDays)
        setPrivacyUrl(d.settings.privacyPolicyUrl ?? '')
        if (typeof d.maxRetentionDays === 'number') setMaxRetentionDays(d.maxRetentionDays)
        setLoaded(true)
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load data & privacy settings'))
  }, [allowed])

  async function save(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    setError(null)
    setMessage(null)
    try {
      const trimmedUrl = privacyUrl.trim()
      const { settings: updated } = await apiFetch<{ settings: PrivacySettings }>('/v1/organization-settings', {
        method: 'PATCH',
        body: JSON.stringify({
          telemetryRetentionDays: retentionDays,
          privacyPolicyUrl: trimmedUrl === '' ? null : trimmedUrl,
        }),
      })
      setRetentionDays(updated.telemetryRetentionDays)
      setPrivacyUrl(updated.privacyPolicyUrl ?? '')
      setMessage('Data & privacy settings saved.')
    } catch (err) {
      const maxDays = err instanceof ApiError ? (err.body as { maxDays?: number } | undefined)?.maxDays : undefined
      setError(
        maxDays
          ? `Your plan keeps usage history for up to ${maxDays} days.`
          : err instanceof ApiError
            ? err.message
            : 'Save failed',
      )
    } finally {
      setSaving(false)
    }
  }

  if (loading || !allowed) return null

  return (
    <div className="space-y-6">
      <SettingsHeader description="Activity retention window, metadata-only telemetry guarantees, and employee consent policy." />

      {message ? (
        <Alert role="status">
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      ) : null}
      {error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">What CheckRail captures</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 text-sm md:grid-cols-2">
          <div className="space-y-1.5 rounded-lg border border-border p-4">
            <span className="badge b-allow">Recorded · metadata only</span>
            <p className="m-0 pt-1 text-muted-foreground">
              Member identity, AI tool, connector, tool name, policy outcome, call latency, and server-advertised tool catalog schemas.
            </p>
          </div>
          <div className="space-y-1.5 rounded-lg border border-border p-4">
            <span className="badge b-deny">Never recorded</span>
            <p className="m-0 pt-1 text-muted-foreground">
              Prompts, tool arguments, response bodies, or linked account OAuth tokens and secrets.
            </p>
          </div>
        </CardContent>
      </Card>

      {!loaded ? (
        <Skeleton className="h-48 w-full" />
      ) : (
        <form onSubmit={(e) => void save(e)}>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Retention &amp; employee privacy</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="retention">Activity &amp; telemetry retention (days)</Label>
                <Input
                  id="retention"
                  name="telemetryRetentionDays"
                  type="number"
                  min={30}
                  max={maxRetentionDays}
                  value={retentionDays}
                  onChange={(e) => setRetentionDays(Number(e.target.value))}
                  required
                />
                <p className="m-0 text-xs text-muted-foreground">
                  Your current plan keeps activity history for up to {maxRetentionDays} days.{' '}
                  {maxRetentionDays < 365 ? (
                    <Link href="/settings/billing" className="underline">
                      View plan limits →
                    </Link>
                  ) : null}
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="privacy-url">Employee privacy policy URL</Label>
                <Input
                  id="privacy-url"
                  name="privacyPolicyUrl"
                  type="url"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="https://acme.com/employee-ai-privacy"
                  value={privacyUrl}
                  onChange={(e) => setPrivacyUrl(e.target.value)}
                />
                <p className="m-0 text-xs text-muted-foreground">
                  Shown to employees during CheckRail Agent laptop enrollment. Leave blank if you distribute notice separately.
                </p>
              </div>
              <Button type="submit" disabled={saving}>
                {saving ? 'Saving…' : 'Save settings'}
              </Button>
            </CardContent>
          </Card>
        </form>
      )}
    </div>
  )
}
