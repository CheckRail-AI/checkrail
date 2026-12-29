'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { ago } from '@/components/ai-tool-requests'
import { CopyField } from '@/components/connectors/sign-in-setup'
import { SettingsHeader } from '@/components/section-nav'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { apiFetch, ApiError } from '@/lib/api'
import { useSession } from '@/lib/session'
import { saveUpdateCheck, useUpdates } from '@/lib/updates'
import { useRbacGuard } from '@/lib/use-rbac-guard'

interface OrgInfo {
  id: string
  name: string
  slug: string
  orgEndpoint: string | null
  mcpUrl: string
}

export default function OrgSettingsPage() {
  const { allowed, loading } = useRbacGuard('admin')
  const { refresh } = useSession()
  const updates = useUpdates()
  const [org, setOrg] = useState<OrgInfo | null>(null)
  const [name, setName] = useState('')
  const [skillsOverMcp, setSkillsOverMcp] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!allowed) return
    apiFetch<{ organization: OrgInfo; settings: { skillsOverMcpEnabled: boolean } }>('/v1/organization-settings')
      .then((d) => {
        setSkillsOverMcp(d.settings.skillsOverMcpEnabled)
        setOrg(d.organization)
        setName(d.organization.name)
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load organization details'))
  }, [allowed])

  async function saveName(e: React.FormEvent) {
    e.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) return
    setSaving(true)
    setError(null)
    setMessage(null)
    try {
      const { organization: updated } = await apiFetch<{ organization: { id: string; name: string; slug: string } }>(
        '/v1/organization',
        { method: 'PATCH', body: JSON.stringify({ name: trimmed }) },
      )
      setOrg((prev) => (prev ? { ...prev, name: updated.name } : prev))
      setName(updated.name)
      await refresh()
      setMessage('Organization name saved.')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to update organization name')
    } finally {
      setSaving(false)
    }
  }

  async function saveSkillsOverMcp(enabled: boolean) {
    setSaving(true)
    setError(null)
    setMessage(null)
    try {
      const { settings } = await apiFetch<{ settings: { skillsOverMcpEnabled: boolean } }>('/v1/organization-settings', {
        method: 'PATCH',
        body: JSON.stringify({ skillsOverMcpEnabled: enabled }),
      })
      setSkillsOverMcp(settings.skillsOverMcpEnabled)
      setMessage(enabled ? 'Connected AI tools can now read assigned SkillPacks.' : 'SkillPacks are no longer served to connected AI tools.')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to update the setting')
    } finally {
      setSaving(false)
    }
  }

  async function saveUpdates(enabled: boolean) {
    setSaving(true)
    setError(null)
    setMessage(null)
    try {
      await saveUpdateCheck(enabled)
      setMessage(enabled ? 'CheckRail checks for new versions once a day.' : 'CheckRail no longer checks for new versions.')
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 409
          ? 'Not saved: this server could not change config.yaml.'
          : 'Failed to update the setting',
      )
    } finally {
      setSaving(false)
    }
  }

  if (loading || !allowed) return null

  return (
    <div className="space-y-6">
      <SettingsHeader description="Organization identity and connection endpoints for your team and AI tools." />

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

      {!org ? (
        <Skeleton className="h-52 w-full" />
      ) : (
        <>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Organization details</CardTitle>
            </CardHeader>
            <CardContent className="space-y-5">
              <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => void saveName(e)}>
                <div className="min-w-[260px] flex-1 space-y-2">
                  <Label htmlFor="org-name">Organization name</Label>
                  <Input
                    id="org-name"
                    name="name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={128}
                    required
                  />
                </div>
                <Button type="submit" disabled={saving || name.trim() === '' || name.trim() === org.name}>
                  {saving ? 'Saving…' : 'Save name'}
                </Button>
              </form>

              <div className="space-y-1.5">
                <CopyField id="org-slug" label="Organization ID" value={org.slug} />
                <p className="m-0 text-xs text-muted-foreground">
                  Used for CheckRail Agent laptop enrollment and in your connector URL. Contact CheckRail support if you need to change it.
                </p>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Connection URLs</CardTitle>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="space-y-1.5">
                {org.orgEndpoint ? (
                  <CopyField id="org-endpoint-url" label="Your CheckRail connector URL" value={org.orgEndpoint} />
                ) : (
                  <div className="space-y-1">
                    <span className="label">Your CheckRail connector URL</span>
                    <p className="m-0 text-sm text-muted-foreground">
                      Not configured on this server (<code>GATEWAY_URL</code> is unset).
                    </p>
                  </div>
                )}
                <p className="m-0 text-xs text-muted-foreground">
                  The single MCP URL members paste into hosted AI tools like Claude and ChatGPT.{' '}
                  <Link href="/ai-tools" className="underline">
                    View AI tool setup steps →
                  </Link>
                </p>
              </div>

              <div className="space-y-1.5">
                <CopyField id="org-mcp-url" label="CheckRail MCP Server URL (admin & editor drafting)" value={org.mcpUrl} />
                <p className="m-0 text-xs text-muted-foreground">
                  Allows admins and editors to inspect catalogs and draft connectors or bundles from an approved AI tool; approvals still happen in this console.
                </p>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="flex items-start justify-between gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="skills-over-mcp">Serve SkillPacks to connected AI tools</Label>
                <p id="skills-over-mcp-help" className="m-0 text-sm text-muted-foreground">
                  Members can use the SkillPacks assigned to them from every AI tool connected with your CheckRail connector URL. The packs’
                  contents then reach hosted AI tools such as Claude. Turning this off stops new reads, but an AI tool may keep a copy it
                  already loaded. Laptops with the CheckRail Agent get SkillPacks either way.
                </p>
              </div>
              <Switch
                id="skills-over-mcp"
                aria-describedby="skills-over-mcp-help"
                checked={skillsOverMcp}
                disabled={saving}
                onCheckedChange={(checked) => void saveSkillsOverMcp(checked)}
              />
            </CardContent>
          </Card>

          {updates ? (
            <Card>
              <CardContent className="flex items-start justify-between gap-4">
                <div className="space-y-1.5">
                  <Label htmlFor="update-check">Check for new versions</Label>
                  <div id="update-check-help" className="flex flex-col gap-1.5 text-sm text-muted-foreground">
                    <p className="m-0">
                      Asks GitHub once a day whether a newer CheckRail is out, and tells admins here. Sends nothing about your organization;
                      GitHub sees this server’s IP address. When this is off, you won’t hear about security fixes here.
                    </p>
                    {updates.locked === 'read_only' ? (
                      <p className="m-0 text-credential">
                        This server can’t change its config file, so the switch is locked. Edit <code>config.yaml</code> where you manage it.
                      </p>
                    ) : updates.locked === 'invalid' ? (
                      <p className="m-0 text-credential">
                        This server can’t read its <code>config.yaml</code>, so the check stays off. Fix the file: it needs{' '}
                        <code>updateCheck: true</code> or <code>updateCheck: false</code>.
                      </p>
                    ) : (
                      <p className="m-0">
                        Saved in <code>config.yaml</code> on this server.{' '}
                        {!updates.enabled ? null : updates.checkedAt ? `Last checked ${ago(updates.checkedAt)}.` : 'GitHub has not answered yet.'}
                      </p>
                    )}
                  </div>
                </div>
                <Switch
                  id="update-check"
                  aria-describedby="update-check-help"
                  checked={updates.enabled}
                  disabled={saving || updates.locked !== null}
                  onCheckedChange={(checked) => void saveUpdates(checked)}
                />
              </CardContent>
            </Card>
          ) : null}
        </>
      )}
    </div>
  )
}
