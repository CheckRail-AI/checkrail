'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { CopyField } from '@/components/connectors/sign-in-setup'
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
  const [org, setOrg] = useState<OrgInfo | null>(null)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!allowed) return
    apiFetch<{ organization: OrgInfo }>('/v1/organization-settings')
      .then((d) => {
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
        </>
      )}
    </div>
  )
}
