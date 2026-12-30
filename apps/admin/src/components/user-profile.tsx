'use client'

import { useCallback, useEffect, useState } from 'react'
import { Laptop, Moon, Sun } from 'lucide-react'
import { useTheme } from '@/components/theme-provider'
import { MarketingText } from '@/components/consent'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { apiFetch, ApiError } from '@/lib/api'
import { authClient } from '@/lib/auth-client'
import type { ProductRole } from '@/lib/rbac'
import { useSession } from '@/lib/session'

interface ProfileData {
  user: {
    id: string
    name: string
    email: string
    emailVerified: boolean
    createdAt: string
  }
  isPlatformOperator: boolean
  signInMethods: {
    emailLink: boolean
    googleLinked: boolean
    googleAvailable: boolean
    sso: { providerId: string; domain: string; issuerHost: string } | null
  }
  sessions: {
    id: string
    current: boolean
    browser: string
    ipAddress: string | null
    createdAt: string
    lastActiveAt: string
    expiresAt: string
  }[]
  memberships: {
    memberId: string
    organizationId: string
    organizationName: string
    organizationSlug: string
    orgRole: string
    productRoles: ProductRole[]
    teams: string[]
    current: boolean
  }[]
}

function initials(name: string) {
  return name
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('')
}

function formatRoleBadges(orgRole: string, productRoles: ProductRole[]): string[] {
  const labels: string[] = []
  if (orgRole === 'owner') labels.push('Owner')
  if (productRoles.includes('admin')) labels.push('Admin')
  if (productRoles.includes('security')) labels.push('Security reviewer')
  if (productRoles.includes('editor')) labels.push('Editor')
  if (labels.length === 0) labels.push('Member')
  return labels
}

const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' })

const fmtDateTime = (iso: string) =>
  new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

export function UserProfile() {
  const { me, refresh } = useSession()
  const { theme, setTheme } = useTheme()
  const [data, setData] = useState<ProfileData | null>(null)
  const [nameDraft, setNameDraft] = useState('')
  const [savingName, setSavingName] = useState(false)
  const [busySessionId, setBusySessionId] = useState<string | null>(null)
  const [switchingOrgId, setSwitchingOrgId] = useState<string | null>(null)
  const [savingMarketing, setSavingMarketing] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    const res = await apiFetch<ProfileData>('/v1/me/profile')
    setData(res)
    setNameDraft(res.user.name)
  }, [])

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : 'Failed to load profile'))
  }, [load])

  async function saveName(e: React.FormEvent) {
    e.preventDefault()
    const trimmed = nameDraft.trim()
    if (!trimmed) return
    setSavingName(true)
    setError(null)
    setMessage(null)
    try {
      await apiFetch('/v1/me/profile', {
        method: 'PATCH',
        body: JSON.stringify({ name: trimmed }),
      })
      await Promise.all([load(), refresh()])
      setMessage('Display name updated.')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update display name')
    } finally {
      setSavingName(false)
    }
  }

  async function saveMarketing(marketing: boolean) {
    setSavingMarketing(true)
    setError(null)
    setMessage(null)
    try {
      await apiFetch('/v1/me/consent', { method: 'POST', body: JSON.stringify({ marketing }) })
      await refresh()
      setMessage(marketing ? 'You will get CheckRail news by email.' : 'You will no longer get CheckRail news by email.')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save your email choice')
    } finally {
      setSavingMarketing(false)
    }
  }

  async function revokeSession(id: string) {
    setBusySessionId(id)
    setError(null)
    setMessage(null)
    try {
      await apiFetch(`/v1/me/sessions/${encodeURIComponent(id)}/revoke`, {
        method: 'POST',
        body: '{}',
      })
      await load()
      setMessage('Session signed out.')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not revoke session')
    } finally {
      setBusySessionId(null)
    }
  }

  async function revokeOtherSessions() {
    setBusySessionId('others')
    setError(null)
    setMessage(null)
    try {
      const res = await apiFetch<{ revoked: number }>('/v1/me/sessions/revoke-others', {
        method: 'POST',
        body: '{}',
      })
      await load()
      setMessage(
        res.revoked === 0
          ? 'No other active sessions.'
          : `Signed out ${res.revoked} other session${res.revoked === 1 ? '' : 's'}.`,
      )
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not sign out other sessions')
    } finally {
      setBusySessionId(null)
    }
  }

  async function switchOrg(organizationId: string) {
    setSwitchingOrgId(organizationId)
    setError(null)
    const { error: err } = await authClient.organization.setActive({ organizationId })
    if (err) {
      setError(err.message ?? 'Could not switch organization')
      setSwitchingOrgId(null)
      return
    }
    window.location.reload()
  }

  const displayName = data?.user.name || data?.user.email || ''

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-1">
        <h1 className="m-0 text-[28px] leading-9 font-semibold">Profile</h1>
        <p className="m-0 text-muted-foreground">
          Your personal account, sign-in methods, active browser sessions, and preferences.
        </p>
      </div>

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

      {!data ? (
        <div className="space-y-4">
          <Skeleton className="h-44 w-full" />
          <Skeleton className="h-36 w-full" />
        </div>
      ) : (
        <>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Personal details</CardTitle>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="flex flex-wrap items-center gap-4 rounded-xl border border-border/70 bg-secondary/40 p-4">
                <span
                  aria-hidden
                  className="inline-flex size-12 shrink-0 items-center justify-center rounded-full border border-allowed-line bg-allowed-soft text-sm font-semibold text-foreground"
                >
                  {initials(displayName)}
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{data.user.email}</span>
                    <span className={data.user.emailVerified ? 'badge b-allow' : 'badge b-pend'}>
                      {data.user.emailVerified ? 'Verified' : 'Unverified'}
                    </span>
                    {data.isPlatformOperator ? <span className="badge b-key">Platform operator</span> : null}
                  </div>
                  <p className="m-0 text-xs text-muted-foreground">
                    Member account since {fmtDate(data.user.createdAt)}. Your email is tied to your sign-in identity.
                  </p>
                </div>
              </div>

              <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => void saveName(e)}>
                <div className="min-w-[260px] flex-1 space-y-2">
                  <Label htmlFor="profile-name">Display name</Label>
                  <Input
                    id="profile-name"
                    name="name"
                    autoComplete="name"
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    maxLength={120}
                    required
                  />
                </div>
                <Button type="submit" disabled={savingName || nameDraft.trim() === '' || nameDraft.trim() === data.user.name}>
                  {savingName ? 'Saving…' : 'Save'}
                </Button>
              </form>
            </CardContent>
          </Card>

          <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(340px,100%),1fr))]">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Sign-in methods</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                {data.signInMethods.sso ? (
                  <div className="flex items-start justify-between gap-3 rounded-lg border border-border p-3.5">
                    <div className="space-y-0.5">
                      <div className="font-medium">Company SSO</div>
                      <p className="m-0 text-xs text-muted-foreground">
                        <span className="mono">{data.signInMethods.sso.issuerHost}</span> · @{data.signInMethods.sso.domain}
                      </p>
                      <p className="m-0 pt-1 text-xs text-muted-foreground">
                        Email links and Google sign-in are disabled for SSO-managed domains.
                      </p>
                    </div>
                    <span className="badge b-allow">Managed by IdP</span>
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-3 rounded-lg border border-border p-3.5">
                      <div>
                        <div className="font-medium">Email sign-in link</div>
                        <div className="text-xs text-muted-foreground">Passwordless one-time link to {data.user.email}</div>
                      </div>
                      <span className="badge b-allow">Enabled</span>
                    </div>
                    {data.signInMethods.googleLinked || data.signInMethods.googleAvailable ? (
                      <div className="flex items-center justify-between gap-3 rounded-lg border border-border p-3.5">
                        <div>
                          <div className="font-medium">Google</div>
                          <div className="text-xs text-muted-foreground">
                            {data.signInMethods.googleLinked
                              ? 'Linked to your account for quick sign-in'
                              : 'Available on the sign-in page for your verified email'}
                          </div>
                        </div>
                        <span className={data.signInMethods.googleLinked ? 'badge b-allow' : 'badge'}>
                          {data.signInMethods.googleLinked ? 'Connected' : 'Available'}
                        </span>
                      </div>
                    ) : null}
                  </>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">Appearance</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                <p className="m-0 text-muted-foreground">Choose how CheckRail looks in this browser.</p>
                <div className="seg" role="group" aria-label="Theme preference">
                  {(
                    [
                      ['light', Sun, 'Light'],
                      ['dark', Moon, 'Dark'],
                      ['system', Laptop, 'System'],
                    ] as const
                  ).map(([value, Icon, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={theme === value ? 'on inline-flex items-center gap-1.5' : 'inline-flex items-center gap-1.5'}
                      aria-pressed={theme === value}
                      onClick={() => setTheme(value)}
                    >
                      <Icon className="size-3.5" aria-hidden />
                      {label}
                    </button>
                  ))}
                </div>
              </CardContent>
            </Card>
          </div>

          {me?.consent ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Email from CheckRail</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                <label className="flex cursor-pointer items-start gap-3 text-sm has-disabled:cursor-not-allowed">
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0 accent-[var(--primary)]"
                    checked={me.consent.marketing}
                    // Anyone may opt out; opting in needs a confirmed address.
                    disabled={savingMarketing || (!me.consent.marketing && !data.user.emailVerified)}
                    onChange={(e) => void saveMarketing(e.target.checked)}
                  />
                  <MarketingText />
                </label>
                {!me.consent.marketing && !data.user.emailVerified ? (
                  <p className="m-0 text-xs text-muted-foreground">To turn this on, first sign in once with a link we email you. That confirms your address.</p>
                ) : null}
                <p className="m-0 text-xs text-muted-foreground">Sign-in links, invitations and billing notices are not affected.</p>
              </CardContent>
            </Card>
          ) : null}

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Organizations &amp; roles</CardTitle>
            </CardHeader>
            <CardContent>
              {data.memberships.length === 0 ? (
                <p className="m-0 text-sm text-muted-foreground">You are not an active member of any organization yet.</p>
              ) : (
                <div className="flex flex-col">
                  {data.memberships.map((m) => (
                    <div key={m.memberId} className="ds-list-item flex-wrap justify-between">
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">{m.organizationName}</span>
                          <span className="mono text-xs text-muted-foreground">{m.organizationSlug}</span>
                          {m.current ? <span className="badge b-allow">Current</span> : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          {formatRoleBadges(m.orgRole, m.productRoles).map((r) => (
                            <span key={r} className="badge">
                              {r}
                            </span>
                          ))}
                          <span>· {m.teams.length ? m.teams.join(', ') : 'No team'}</span>
                        </div>
                      </div>
                      {!m.current ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={switchingOrgId !== null}
                          onClick={() => void switchOrg(m.organizationId)}
                        >
                          {switchingOrgId === m.organizationId ? 'Switching…' : 'Switch'}
                        </button>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base" id="active-sessions-heading">
                Active browser sessions ({data.sessions.length})
              </CardTitle>
              {data.sessions.length > 1 ? (
                <CardAction>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busySessionId !== null}
                    onClick={() => void revokeOtherSessions()}
                  >
                    {busySessionId === 'others' ? 'Signing out…' : 'Sign out other sessions'}
                  </Button>
                </CardAction>
              ) : null}
            </CardHeader>
            <CardContent>
              {data.sessions.length === 0 ? (
                <p className="m-0 text-sm text-muted-foreground">No active browser sessions.</p>
              ) : (
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby="active-sessions-heading"
                  className="overflow-x-auto rounded-lg border border-border"
                >
                  <table className="tbl min-w-[600px]">
                    <thead>
                      <tr>
                        <th>Browser</th>
                        <th>IP address</th>
                        <th>Last active</th>
                        <th>Signed in</th>
                        <th className="text-right">
                          <span className="sr-only">Actions</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.sessions.map((s) => (
                        <tr key={s.id}>
                          <td className="font-medium">{s.browser}</td>
                          <td className="mono text-xs text-muted-foreground">{s.ipAddress ?? '—'}</td>
                          <td className="text-sm text-muted-foreground">{fmtDateTime(s.lastActiveAt)}</td>
                          <td className="text-sm text-muted-foreground">{fmtDate(s.createdAt)}</td>
                          <td className="text-right">
                            {s.current ? (
                              <span className="badge b-allow">This browser</span>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={busySessionId !== null}
                                onClick={() => void revokeSession(s.id)}
                              >
                                {busySessionId === s.id ? 'Revoking…' : 'Revoke'}
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
