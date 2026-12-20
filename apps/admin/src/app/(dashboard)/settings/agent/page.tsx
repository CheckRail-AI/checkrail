'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { Lock } from 'lucide-react'
import { SettingsHeader } from '@/components/section-nav'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { apiFetch, ApiError } from '@/lib/api'
import { useSession } from '@/lib/session'
import { useRbacGuard } from '@/lib/use-rbac-guard'

type ProxyMode = 'cloud_gateway' | 'local_proxy'

interface AgentSettings {
  proxyMode: ProxyMode
  pollIntervalMinutes: number
  mcpOfflineGraceHours: number
}

const PROXY_MODES: { value: ProxyMode; title: string; badge?: string; description: string }[] = [
  {
    value: 'cloud_gateway',
    title: 'Cloud proxy',
    badge: 'Recommended',
    description:
      'Routes laptop MCP traffic through CheckRail’s cloud proxy for centralized tool policy, credential brokering, and activity logs.',
  },
  {
    value: 'local_proxy',
    title: 'Local loopback proxy',
    description:
      'Keeps MCP traffic on the employee’s laptop via the local loopback server and syncs usage metadata periodically.',
  },
]

export default function AgentSettingsPage() {
  const { allowed, loading } = useRbacGuard('admin')
  const { me } = useSession()
  const [savedMode, setSavedMode] = useState<ProxyMode>('cloud_gateway')
  const [form, setForm] = useState<AgentSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!allowed) return
    apiFetch<{ settings: AgentSettings }>('/v1/organization-settings')
      .then((d) => {
        setSavedMode(d.settings.proxyMode)
        setForm({
          proxyMode: d.settings.proxyMode,
          pollIntervalMinutes: d.settings.pollIntervalMinutes,
          mcpOfflineGraceHours: d.settings.mcpOfflineGraceHours,
        })
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load CheckRail Agent settings'))
  }, [allowed])

  async function save(e: React.FormEvent) {
    e.preventDefault()
    if (!form) return
    setSaving(true)
    setError(null)
    setMessage(null)
    try {
      const { settings: updated } = await apiFetch<{ settings: AgentSettings }>('/v1/organization-settings', {
        method: 'PATCH',
        body: JSON.stringify(form),
      })
      setSavedMode(updated.proxyMode)
      setForm({
        proxyMode: updated.proxyMode,
        pollIntervalMinutes: updated.pollIntervalMinutes,
        mcpOfflineGraceHours: updated.mcpOfflineGraceHours,
      })
      setMessage('CheckRail Agent settings saved.')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  if (loading || !allowed) return null
  const licensed = me?.entitlements?.checkrailAgent ?? true

  return (
    <div className="space-y-6">
      <SettingsHeader description="How enrolled employee laptops route MCP calls, sync managed bundles, and handle offline access." />

      {!licensed ? (
        <Link
          href="/checkrail-agent"
          className="flex flex-wrap items-center gap-3.5 rounded-xl border border-dashed border-input px-[18px] py-3.5 text-foreground no-underline"
        >
          <Lock className="size-4 text-muted-foreground" aria-hidden />
          <span className="flex-[1_1_360px] text-sm">
            <b>CheckRail Agent is not enabled on this organization.</b>{' '}
            <span className="text-muted-foreground">
              Hosted AI tools still use your cloud connector URL; enable CheckRail Agent to manage laptop configs and local MCP servers.
            </span>
          </span>
          <span className="whitespace-nowrap text-sm text-allowed">Learn more →</span>
        </Link>
      ) : null}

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

      {!form ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <form className="space-y-6" onSubmit={(e) => void save(e)}>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">MCP routing (Proxy mode)</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-3 md:grid-cols-2" role="radiogroup" aria-label="Proxy mode">
                {PROXY_MODES.map((opt) => {
                  const selected = form.proxyMode === opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`${selected ? 'pick pick-on' : 'pick'} flex-col items-start gap-1.5`}
                      onClick={() => setForm({ ...form, proxyMode: opt.value })}
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <span className="font-semibold">{opt.title}</span>
                        {opt.badge ? <span className="badge b-allow">{opt.badge}</span> : null}
                      </div>
                      <span className="text-xs leading-relaxed text-muted-foreground">{opt.description}</span>
                      <span className="mono pt-0.5 text-[11px] text-muted-foreground">{opt.value}</span>
                    </button>
                  )
                })}
              </div>
              {form.proxyMode !== savedMode ? (
                <Alert>
                  <AlertDescription>
                    Switching to <code>{form.proxyMode}</code> takes effect on each device&apos;s next sync poll. Save settings to apply.
                  </AlertDescription>
                </Alert>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Laptop sync &amp; offline access</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="poll-interval">Sync poll interval (minutes)</Label>
                  <Input
                    id="poll-interval"
                    name="pollIntervalMinutes"
                    type="number"
                    min={5}
                    max={15}
                    value={form.pollIntervalMinutes}
                    onChange={(e) => setForm({ ...form, pollIntervalMinutes: Number(e.target.value) })}
                    required
                  />
                  <p className="m-0 text-xs text-muted-foreground">
                    How often enrolled laptops check for updated bundle assignments (5–15 minutes).
                  </p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="mcp-offline-grace">Offline grant grace period (hours)</Label>
                  <Input
                    id="mcp-offline-grace"
                    name="mcpOfflineGraceHours"
                    type="number"
                    min={0}
                    max={24}
                    value={form.mcpOfflineGraceHours}
                    onChange={(e) => setForm({ ...form, mcpOfflineGraceHours: Number(e.target.value) })}
                    required
                  />
                  <p className="m-0 text-xs text-muted-foreground">
                    Set to 0 to require online grant validation. Cached JWKS and grant status never exceed 24 hours.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <Button type="submit" disabled={saving}>
                  {saving ? 'Saving…' : 'Save settings'}
                </Button>
                <div className="flex flex-wrap gap-4 text-xs text-muted-foreground">
                  <Link href="/devices" className="underline">
                    View enrolled devices
                  </Link>
                  <Link href="/ai-tools" className="underline">
                    Manage AI tool connections
                  </Link>
                </div>
              </div>
            </CardContent>
          </Card>
        </form>
      )}
    </div>
  )
}
